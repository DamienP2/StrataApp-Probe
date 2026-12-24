//! La santé d'un flux, décidée ici et nulle part ailleurs : l'interface, la barre des sources, la
//! mosaïque, les widgets et les alarmes envoyées au Core lisent ce verdict.
//!
//! Un flux est OK si ses paquets arrivent sans perte et si son image et son son arrivent en
//! continu, quel que soit leur contenu (noir, figé, muet, hors gamut : des informations).
//!
//! - Erreur : paquets perdus pour de bon, images manquantes, image ou son interrompu, flux tombé.
//! - Avertissement : ce que le transport a rattrapé (un seul réseau 2022-7, SRT redemandé) ou une
//!   erreur TR 101 290 de priorité 1.
//! - Ce que Probe n'a pas eu le temps de lire n'est jamais un défaut du flux.
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    time::{Duration, Instant},
};

use super::history::{History, Level};

/// La gravité d'un événement ou d'une alarme, par son code.
pub fn level_of(code: &str) -> Level {
    match code {
        "lost" | "unrecovered" | "missing" | "noPicture" | "noSound" | "flowDown" => Level::Error,
        "legLoss" | "resent" | "tsErrors" | "ts" | "dataDown" => Level::Warn,
        _ => Level::Info,
    }
}

/// L'état d'une source.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Health {
    /// Rien à juger : en veille, coupée, débranchée, ou réception qui part.
    Idle,
    Ok,
    Warn,
    Error,
}

/// L'état d'une source, d'après la gravité de ses alarmes en cours.
pub fn verdict(idle: bool, alarms: impl IntoIterator<Item = Level>) -> Health {
    if idle {
        return Health::Idle;
    }
    alarms.into_iter().fold(Health::Ok, |h, l| match (h, l) {
        (Health::Error, _) | (_, Level::Error) => Health::Error,
        (Health::Warn, _) | (_, Level::Warn) => Health::Warn,
        _ => h,
    })
}

/// La santé d'une source analysée.
pub fn of(idle: bool, h: &History) -> Health {
    verdict(idle, h.levels())
}

// ---------- La continuité ----------

/// Un flux qui n'écrit plus rien pendant ce temps est interrompu.
pub const CUT_AFTER: Duration = Duration::from_millis(500);

/// L'écriture d'un flux, suivie sur sa tête (l'index du dernier grain ou échantillon) : son contenu
/// n'est pas regardé. La tête se lit en direct : un regard tardif de Probe la trouve plus loin, il
/// n'invente pas d'arrêt.
pub struct Flowing {
    head: Option<u64>,
    advanced: Instant,
    /// Interrompu depuis la dernière demande (`take_cut`).
    cut: bool,
    /// La tête a déjà avancé sous nos yeux : le flux a été reçu.
    pub ever: bool,
}

impl Flowing {
    pub fn new(at: Instant) -> Flowing {
        Flowing {
            head: None,
            advanced: at,
            cut: false,
            ever: false,
        }
    }

    /// La tête vue à `at` (None : pas de flux ouvert).
    pub fn look(&mut self, at: Instant, head: Option<u64>) {
        if let Some(h) = head.filter(|h| self.head != Some(*h)) {
            if !self.ever {
                // Le premier pas vu : ce qui précède était l'attente du flux.
                self.ever = self.head.is_some();
                self.cut = false;
            }
            self.head = Some(h);
            self.advanced = at;
        } else if self.still(at) >= CUT_AFTER {
            self.cut = true;
        }
    }

    /// Depuis quand la tête n'avance plus.
    pub fn still(&self, at: Instant) -> Duration {
        at.saturating_duration_since(self.advanced)
    }

    pub fn stopped(&self, at: Instant) -> bool {
        self.still(at) >= CUT_AFTER
    }

    /// Interrompu depuis la demande d'avant, même le temps d'un instant.
    pub fn take_cut(&mut self, at: Instant) -> bool {
        std::mem::take(&mut self.cut) || self.stopped(at)
    }
}

// ---------- Les compteurs ----------

/// La fenêtre des pertes affichées : au-delà, elles s'effacent d'elles-mêmes.
pub const RECENT: Duration = Duration::from_secs(300);
/// Après l'ouverture (ou la réouverture) d'un flux, ses pertes sont celles du branchement.
pub const JOIN: Duration = Duration::from_secs(5);
/// Sans lecture pendant ce temps, ce qui s'est passé entre-temps n'a pas été mesuré.
const UNREAD: Duration = Duration::from_secs(10);

/// Un compteur : ce qui s'est ajouté depuis la remise à zéro, et dans les cinq dernières minutes.
#[derive(Default, Debug)]
pub struct Tally {
    last: Option<u64>,
    /// Tout ce qui a été compté, jamais remis à zéro (chaque lecteur y prend son écart).
    sum: u64,
    base: u64,
    recent: VecDeque<(Instant, u64)>,
}

impl Tally {
    /// Un compteur cumulé du Core lu à `at` ; `counts` : faux au branchement (la référence avance
    /// sans rien compter). Revenu en arrière : le flux a été rouvert, on repart de là.
    fn read(&mut self, at: Instant, now: Option<u64>, counts: bool) {
        let Some(now) = now else { return };
        let d = self.last.map_or(0, |p| now.saturating_sub(p));
        self.last = Some(now);
        if counts {
            self.add(at, d);
        }
    }

    fn add(&mut self, at: Instant, n: u64) {
        if n > 0 {
            self.sum += n;
            self.recent.push_back((at, n));
        }
        self.trim(at);
    }

    fn trim(&mut self, at: Instant) {
        while self
            .recent
            .front()
            .is_some_and(|(t, _)| at.saturating_duration_since(*t) >= RECENT)
        {
            self.recent.pop_front();
        }
    }

    pub fn recent(&self, at: Instant) -> u64 {
        self.recent
            .iter()
            .filter(|(t, _)| at.saturating_duration_since(*t) < RECENT)
            .map(|(_, n)| n)
            .sum()
    }

    /// Depuis l'ouverture, ou la remise à zéro.
    pub fn total(&self) -> u64 {
        self.sum - self.base
    }

    fn zero(&mut self) {
        self.base = self.sum;
        self.recent.clear();
    }
}

/// L'ouverture d'un flux, vue de ses compteurs : une première lecture, des paquets qui repartent de
/// zéro ou arrivent enfin.
#[derive(Default)]
struct Join {
    packets: Option<u64>,
    since: Option<Instant>,
}

impl Join {
    /// Vrai si le flux est établi : ce qui lui manque est une perte.
    fn settled(&mut self, at: Instant, packets: Option<u64>, running: bool) -> bool {
        let reopened = match (self.packets, packets) {
            (Some(p), Some(n)) => n < p || (p == 0 && n > 0),
            (None, _) => true,
            _ => false,
        };
        if packets.is_some() {
            self.packets = packets;
        }
        if reopened || !running {
            self.since = Some(at);
        }
        self.since
            .is_some_and(|s| at.saturating_duration_since(s) >= JOIN)
    }

    fn again(&mut self, at: Instant) {
        self.since = Some(at);
    }
}

/// Les compteurs d'un flux, par leur nom.
#[derive(Default)]
struct Counts {
    join: Join,
    tallies: BTreeMap<String, Tally>,
}

impl Counts {
    fn read(&mut self, at: Instant, name: &str, now: Option<u64>, counts: bool) {
        if now.is_some() {
            self.tallies
                .entry(name.to_string())
                .or_default()
                .read(at, now, counts);
        }
    }

    fn pair(&self, at: Instant, name: &str) -> (Value, Value) {
        match self.tallies.get(name) {
            Some(t) => (json!(t.recent(at)), json!(t.total())),
            None => (Value::Null, Value::Null),
        }
    }

    /// `recent` et `total` de ces compteurs, posés dans `v`.
    fn note(&self, at: Instant, v: &mut Value, names: &[&str]) {
        for n in names {
            let (r, t) = self.pair(at, n);
            v["recent"][n] = r;
            v["total"][n] = t;
        }
    }

    fn sum(&self, name: &str) -> u64 {
        self.tallies.get(name).map_or(0, |t| t.sum)
    }
}

/// Les compteurs d'un flux ST 2110, tels que le Core les nomme (MTL) :
/// - `lost` : les paquets manquants de chaque réseau, additionnés, avant 2022-7. En vidéo, un
///   paquet arrivé en désordre y compte aussi : ce n'est pas une perte.
/// - `unrecovered` : ce qui a vraiment manqué, une fois les deux réseaux réunis (sur un seul
///   réseau aussi) : la seule perte.
/// - `legs[].lost` : les manquants d'un réseau.
const IP: [&str; 8] = [
    "lost",
    "unrecovered",
    "incomplete",
    "wrongSsrc",
    "wrongPt",
    "wrongLen",
    "redundant",
    "skipped",
];
const LEGS: [[&str; 2]; 2] = [["redLost", "redIn"], ["blueLost", "blueIn"]];
const STREAM: [&str; 3] = ["repeated", "dropped", "restarts"];
const SRT: [&str; 5] = ["lost", "retransmitted", "dropped", "belated", "undecrypted"];

/// Un flux reçu sur les deux réseaux (SMPTE 2022-7).
pub fn redundant(io: &Value) -> bool {
    io["legs"].as_array().is_some_and(|l| l.len() >= 2)
}

/// Les compteurs d'une source : ceux du Core (sa référence à lui ne change pas) et ceux de Probe.
#[derive(Default)]
pub struct Ledger {
    flows: BTreeMap<String, Counts>,
    read_at: Option<Instant>,
    /// Remis à zéro : quand (ms).
    pub zeroed: Option<i64>,
    /// Les paquets de chaque flux : a-t-il déjà reçu quelque chose ?
    heard: BTreeMap<String, Heard>,
}

/// Un compteur de paquets du Core : là d'où il est compté, sa dernière valeur, et s'il a avancé.
#[derive(Default)]
struct Heard {
    base: u64,
    last: u64,
    ever: bool,
}

impl Ledger {
    fn counts(&mut self, id: &str) -> &mut Counts {
        self.flows.entry(id.to_string()).or_default()
    }

    /// Une réponse du Core (`/api/sources/status`) lue à `at`.
    pub fn read(&mut self, at: Instant, st: &Value) {
        // Pas lue depuis longtemps (personne ne regardait) : ce trou n'est pas mesuré.
        if self
            .read_at
            .is_none_or(|t| at.saturating_duration_since(t) > UNREAD)
        {
            for c in self.flows.values_mut() {
                c.join = Join::default();
            }
        }
        self.read_at = Some(at);
        for f in st["ip"]["flows"].as_array().into_iter().flatten() {
            let (Some(id), io) = (f["id"].as_str(), &f["io"]) else {
                continue;
            };
            if !io.is_object() {
                continue;
            }
            if let Some(p) = io["packets"].as_u64() {
                let x = self.heard.entry(id.to_string()).or_default();
                if p < x.last {
                    x.base = 0;
                }
                x.last = p;
                x.ever |= p > x.base;
            }
            let c = self.counts(id);
            let mut ok = c
                .join
                .settled(at, io["packets"].as_u64(), io["state"] == "running");
            // Plus de paquets manquants d'un coup que le flux n'en porte : sa numérotation a sauté
            // (un autre émetteur, un autre SSRC), pas une perte.
            let missing = |k: &str, now: &Value| {
                c.tallies
                    .get(k)
                    .and_then(|t| t.last)
                    .zip(now.as_u64())
                    .map_or(0, |(p, n)| n.saturating_sub(p))
            };
            let jumped = io["pps"].as_f64().filter(|p| *p > 0.0).is_some_and(|pps| {
                missing("unrecovered", &io["unrecovered"]) as f64 > pps * 2.0 + 100.0
            });
            if jumped {
                c.join.again(at);
                ok = false;
            }
            for k in IP {
                c.read(at, k, io[k].as_u64(), ok);
            }
            for (i, [lost, received]) in LEGS.into_iter().enumerate() {
                let leg = &io["legs"][i];
                c.read(at, lost, leg["lost"].as_u64(), ok);
                c.read(at, received, leg["packets"].as_u64(), ok);
            }
        }
        // Un flux réseau : son décodage, son lien SRT.
        let stream = &st["stream"];
        if stream.is_object() {
            let quiet = st["settling"] == true;
            let c = self.counts("stream");
            let ok = c
                .join
                .settled(at, stream["frames"].as_u64(), stream["state"] == "running")
                && !quiet;
            c.read(at, "frames", stream["frames"].as_u64(), ok);
            for k in STREAM {
                // Une relance se compte toujours.
                c.read(at, k, stream[k].as_u64(), ok || k == "restarts");
            }
            let srt = &stream["srt"];
            if srt.is_object() {
                let c = self.counts("srt");
                let ok = c
                    .join
                    .settled(at, srt["received"].as_u64(), srt["state"] == "connected");
                for k in SRT {
                    c.read(at, k, srt[k].as_u64(), ok);
                }
            }
        }
        let rx = &st["receiver"];
        if rx.is_object() {
            let c = self.counts("receiver");
            let ok = c
                .join
                .settled(at, rx["frames"].as_u64(), rx["state"] == "running");
            c.read(at, "frames", rx["frames"].as_u64(), ok);
            c.read(at, "repeated", rx["repeated"].as_u64(), ok);
        }
    }

    /// Les contrôles TR 101 290 d'un flux réseau.
    pub fn read_ts(&mut self, at: Instant, ts: &Value) {
        if ts["connected"] != true {
            return;
        }
        let c = self.counts("ts");
        let ok = c.join.settled(at, ts["packets"].as_u64(), true);
        for x in ts["checks"].as_array().into_iter().flatten() {
            if let Some(id) = x["id"].as_str() {
                c.read(at, id, x["total"].as_u64(), ok);
            }
        }
    }

    /// Ce que Probe a compté lui-même : `pictures` (images manquantes), `unseen` et `jumps` (ce
    /// que la sonde n'a pas lu à temps).
    pub fn add(&mut self, at: Instant, name: &str, n: u64) {
        self.counts("probe")
            .tallies
            .entry(name.to_string())
            .or_default()
            .add(at, n);
    }

    /// Tous les compteurs à zéro. Ceux du Core continuent : Probe garde sa référence.
    pub fn zero(&mut self, now_ms: i64) {
        for c in self.flows.values_mut() {
            c.tallies.values_mut().for_each(Tally::zero);
        }
        for x in self.heard.values_mut() {
            (x.base, x.ever) = (x.last, false);
        }
        self.zeroed = Some(now_ms);
    }

    /// Le son ou les données de ce flux n'ont jamais rien reçu (depuis l'ouverture ou la remise à
    /// zéro) : l'émetteur ne les envoie pas, ce n'est pas une coupure. L'image, elle, est attendue.
    pub fn absent(&self, f: &Value) -> bool {
        let io = &f["io"];
        io.is_object()
            && crate::instrument::essence(f) != "video"
            && !matches!(io["state"].as_str(), Some("running" | "error"))
            && !f["id"]
                .as_str()
                .and_then(|id| self.heard.get(id))
                .is_some_and(|x| x.ever)
    }

    /// Pose dans l'état d'une source, à côté des compteurs du Core, ce qui est récent (`recent`) et
    /// ce qui s'est ajouté depuis l'ouverture ou la remise à zéro (`total`).
    pub fn note(&self, at: Instant, st: &mut Value) {
        if let Some(ip) = st.get_mut("ip").filter(|ip| ip.is_object()) {
            ip["recentS"] = json!(RECENT.as_secs());
            for f in ip["flows"].as_array_mut().into_iter().flatten() {
                if self.absent(f) {
                    f["io"]["absent"] = json!(true);
                }
                let c = f["id"].as_str().and_then(|id| self.flows.get(id));
                let io = &mut f["io"];
                let Some(c) = c.filter(|_| io.is_object()) else {
                    continue;
                };
                c.note(at, io, &IP);
                let leg = |k: usize, i: usize, now: bool| {
                    let (r, t) = c.pair(at, LEGS[i][k]);
                    if now {
                        r
                    } else {
                        t
                    }
                };
                io["recent"]["legs"] = json!([leg(0, 0, true), leg(0, 1, true)]);
                io["recent"]["legPackets"] = json!([leg(1, 0, true), leg(1, 1, true)]);
                io["total"]["legs"] = json!([leg(0, 0, false), leg(0, 1, false)]);
            }
        }
        let put = |id: &str, v: &mut Value, names: &[&str]| {
            if let Some(c) = self.flows.get(id).filter(|_| v.is_object()) {
                c.note(at, v, names);
            }
        };
        if st.is_object() {
            if st["stream"].is_object() {
                put("stream", &mut st["stream"], &STREAM);
                if st["stream"]["srt"].is_object() {
                    put("srt", &mut st["stream"]["srt"], &SRT);
                }
            }
            if st["receiver"].is_object() {
                put("receiver", &mut st["receiver"], &["repeated"]);
            }
        }
    }

    pub fn note_ts(&self, at: Instant, ts: &mut Value) {
        // Le relais du Core n'est pas compté (ni la première seconde) : pas de récent, le total lu.
        let c = self.flows.get("ts").filter(|_| ts["original"] == true);
        for x in ts["checks"].as_array_mut().into_iter().flatten() {
            let id = x["id"].as_str().unwrap_or("");
            let (r, t) = c.map_or((Value::Null, Value::Null), |c| c.pair(at, id));
            x["recent"] = r;
            if !t.is_null() {
                x["total"] = t;
            }
        }
    }

    /// Ce que Probe a compté : images manquantes, pas lues à temps, sauts du son.
    pub fn probe(&self, at: Instant) -> Value {
        let g = |k: &str, now: bool| {
            self.flows
                .get("probe")
                .and_then(|c| c.tallies.get(k))
                .map_or(0, |t| if now { t.recent(at) } else { t.total() })
        };
        let all = |now: bool| json!({ "holes": g("pictures", now), "skipped": g("unseen", now), "underruns": g("jumps", now) });
        let mut v = all(false);
        v["recent"] = all(true);
        v
    }

    /// Le récent et le total d'un compteur (`flow` : l'identifiant du flux).
    pub fn pair(&self, at: Instant, flow: &str, name: &str) -> (Option<u64>, Option<u64>) {
        match self.flows.get(flow).and_then(|c| c.tallies.get(name)) {
            Some(t) => (Some(t.recent(at)), Some(t.total())),
            None => (None, None),
        }
    }
}

/// Une seconde du transport, tirée des compteurs : ce qu'un lecteur n'avait pas encore vu.
#[derive(Default, Debug, Clone, PartialEq)]
pub struct Transport {
    /// Paquets perdus pour de bon, par flux.
    pub unrecovered: Vec<(String, u64)>,
    /// Par réseau 2022-7 : manquants ; en défaut (des manquants rattrapés, ou plus rien reçu).
    pub missing: [u64; 2],
    pub faulty: [bool; 2],
    /// SRT : redemandés puis rattrapés ; jetés (arrivés trop tard).
    pub resent: u64,
    pub dropped: u64,
    /// Les erreurs TR 101 290 de priorité 1.
    pub ts: u64,
    /// Images répétées faute d'arrivée, et écrites.
    pub repeated: u64,
    pub written: u64,
}

impl Transport {
    pub fn lost(&self) -> u64 {
        self.unrecovered.iter().map(|(_, n)| n).sum::<u64>() + self.dropped
    }

    /// Des images qui n'arrivent pas : un cinquième au moins de celles de la seconde sont des
    /// répétitions. En dessous, c'est l'horloge de la source qui dérive de celle du serveur (une
    /// image répétée de loin en loin), pas un trou.
    pub fn starved(&self) -> bool {
        self.repeated > 1 && self.repeated * 5 >= self.written.max(1)
    }
}

/// Un lecteur des compteurs (l'analyse, chaque seconde) : il ne prend que ce qui est nouveau.
#[derive(Default)]
pub struct Reader {
    seen: BTreeMap<(String, String), u64>,
}

impl Reader {
    /// Ce qui s'est ajouté depuis la demande d'avant (None : la première).
    pub fn next(&mut self, l: &Ledger, id: &str, name: &str) -> Option<u64> {
        let sum = l.flows.get(id).map_or(0, |c| c.sum(name));
        self.seen
            .insert((id.to_string(), name.to_string()), sum)
            .map(|p| sum - p)
    }

    fn take(&mut self, l: &Ledger, id: &str, name: &str) -> u64 {
        self.next(l, id, name).unwrap_or(0)
    }

    pub fn second(&mut self, l: &Ledger, st: &Value) -> Transport {
        let mut t = Transport::default();
        for f in st["ip"]["flows"].as_array().into_iter().flatten() {
            let id = f["id"].as_str().unwrap_or("");
            let n = self.take(l, id, "unrecovered");
            if n > 0 {
                let name = f["name"].as_str().unwrap_or(id).to_string();
                t.unrecovered.push((name, n));
            }
            let lost = LEGS.map(|[k, _]| self.take(l, id, k));
            let got = LEGS.map(|[_, k]| self.take(l, id, k));
            if redundant(&f["io"]) {
                let bad = faulty_legs(lost, got);
                for i in 0..2 {
                    t.missing[i] += lost[i];
                    t.faulty[i] |= bad[i];
                }
            }
        }
        t.dropped = self.take(l, "srt", "dropped");
        t.resent = self.take(l, "srt", "lost").saturating_sub(t.dropped);
        // Le relais du Core est un multiplex refait : ses erreurs ne disent rien de la source.
        for id in super::ts::first_priority_checks() {
            t.ts += self.take(l, "ts", id);
        }
        for id in ["stream", "receiver"] {
            // Le flux d'une appli : Probe lit lui-même les images qui manquent (`Pictures`).
            if id == "receiver" && st["source"]["way"] == "app" {
                continue;
            }
            t.repeated += self.take(l, id, "repeated");
            t.written += self.take(l, id, "frames");
        }
        t
    }
}

/// Les réseaux d'une seconde en 2022-7 : ceux à qui il a manqué des paquets, ou qui n'ont rien
/// reçu quand l'autre recevait.
fn faulty_legs(missing: [u64; 2], received: [u64; 2]) -> [bool; 2] {
    std::array::from_fn(|i| missing[i] > 0 || (received[i] == 0 && received[1 - i] > 0))
}

/// Les alarmes d'une source qui ne peut pas être analysée ici (pas de MXL) : ce que le Core dit de sa
/// réception, `io.recent` posé par `Ledger::note`.
pub fn without_analysis(st: &Value) -> Vec<&'static str> {
    let mut v = Vec::new();
    let flows = st["ip"]["flows"].as_array().cloned().unwrap_or_default();
    let ios = || flows.iter().map(|f| &f["io"]).filter(|io| io.is_object());
    if ios().any(|io| io["state"] != "running" && io["absent"] != true) {
        v.push("flowDown");
    }
    let some = |x: &Value| x.as_u64().unwrap_or(0) > 0;
    if ios().any(|io| some(&io["recent"]["unrecovered"])) {
        v.push("lost");
    } else if ios()
        .filter(|io| redundant(io))
        .any(|io| some(&io["recent"]["legs"][0]) || some(&io["recent"]["legs"][1]))
    {
        v.push("legLoss");
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(t0: Instant, s: f64) -> Instant {
        t0 + Duration::from_secs_f64(s)
    }

    /// Un flux 2110 vu du Core : paquets, pertes de chaque réseau, pertes pour de bon.
    fn ip(packets: u64, legs: &[(u64, u64)], unrecovered: u64) -> Value {
        let lost: u64 = legs.iter().map(|l| l.1).sum();
        json!({ "ip": { "flows": [{ "id": "v", "name": "CAM", "io": {
            "state": "running", "packets": packets, "pps": 1000.0, "lost": lost, "unrecovered": unrecovered,
            "legs": legs.iter().map(|(p, l)| json!({ "packets": p, "lost": l })).collect::<Vec<_>>(),
        } }] } })
    }

    #[test]
    fn what_a_flow_carries_never_makes_a_fault() {
        let mut h = History::default();
        h.sample(1, &[], 0);
        for code in [
            "black",
            "frozen",
            "silence",
            "gamut",
            "clip",
            "loudness",
            "lipsync",
            "ptpUnlocked",
        ] {
            h.watch(1000, true, code, "end", json!({}));
            assert_eq!(of(false, &h), Health::Ok, "{code}");
        }
        h.watch(1000, true, "legLoss", "legLossEnd", json!({}));
        assert_eq!(of(false, &h), Health::Warn);
        for code in ["lost", "missing", "noPicture", "noSound", "flowDown"] {
            h.watch(2000, true, code, "end", json!({}));
            assert_eq!(of(false, &h), Health::Error, "{code}");
            assert_eq!(of(true, &h), Health::Idle);
            h.watch(3000, false, code, "end", json!({}));
        }
        assert_eq!(of(false, &h), Health::Warn);
    }

    /// Une image figée, noire ou un son à zéro avancent comme les autres ; un flux qui s'arrête
    /// est interrompu, même un instant, et un regard tardif n'invente rien.
    #[test]
    fn a_flow_is_judged_on_what_is_written() {
        let t0 = Instant::now();
        let mut f = Flowing::new(t0);
        // L'attente du flux n'est pas une coupure.
        f.look(at(t0, 3.0), None);
        f.look(at(t0, 3.1), Some(100));
        f.look(at(t0, 3.15), Some(101));
        assert!(f.ever && !f.take_cut(at(t0, 3.2)));
        // La sonde absente deux secondes : la tête est plus loin, rien n'a manqué.
        f.look(at(t0, 5.2), Some(150));
        assert!(!f.take_cut(at(t0, 5.2)));
        // 300 ms sans rien : dans la tolérance.
        f.look(at(t0, 5.5), Some(150));
        assert!(!f.take_cut(at(t0, 5.5)));
        // 600 ms : coupé, même s'il reprend avant qu'on le demande.
        f.look(at(t0, 5.8), Some(150));
        f.look(at(t0, 5.9), Some(170));
        assert!(f.take_cut(at(t0, 6.0)));
        assert!(!f.take_cut(at(t0, 6.1)));
    }

    #[test]
    fn losses_fade_and_can_be_cleared() {
        let t0 = Instant::now();
        let mut l = Ledger::default();
        // Le branchement : 1805 paquets déjà perdus, puis d'autres dans les premières secondes.
        l.read(t0, &ip(10, &[(10, 0)], 1805));
        l.read(at(t0, 2.0), &ip(2000, &[(2000, 0)], 1900));
        assert_eq!(l.pair(at(t0, 2.0), "v", "unrecovered"), (Some(0), Some(0)));
        for s in 3..=9 {
            l.read(at(t0, s as f64), &ip(s * 1000, &[(s * 1000, 0)], 1900));
        }
        l.read(at(t0, 10.0), &ip(10_000, &[(10_000, 0)], 1907));
        assert_eq!(l.pair(at(t0, 10.0), "v", "unrecovered"), (Some(7), Some(7)));
        // Cinq minutes plus tard : plus rien de récent, le total reste.
        assert_eq!(
            l.pair(at(t0, 309.0), "v", "unrecovered"),
            (Some(7), Some(7))
        );
        assert_eq!(
            l.pair(at(t0, 310.0), "v", "unrecovered"),
            (Some(0), Some(7))
        );
        // Remis à zéro, sans que le Core change.
        l.zero(0);
        assert_eq!(l.pair(at(t0, 11.0), "v", "unrecovered"), (Some(0), Some(0)));
        let mut st = ip(11_000, &[(11_000, 0)], 1910);
        l.read(at(t0, 11.0), &st);
        l.note(at(t0, 11.0), &mut st);
        let io = &st["ip"]["flows"][0]["io"];
        assert_eq!(io["unrecovered"], 1910);
        assert_eq!(
            (&io["recent"]["unrecovered"], &io["total"]["unrecovered"]),
            (&json!(3), &json!(3))
        );
    }

    /// Lit chaque seconde ; rend ce que voit l'analyse à la dernière.
    fn seconds(
        l: &mut Ledger,
        r: &mut Reader,
        t0: Instant,
        from: u64,
        list: &[Value],
    ) -> Transport {
        let mut t = Transport::default();
        for (i, st) in list.iter().enumerate() {
            l.read(at(t0, (from + i as u64) as f64), st);
            t = r.second(l, st);
        }
        t
    }

    #[test]
    fn only_what_both_networks_missed_is_lost() {
        let t0 = Instant::now();
        let (mut l, mut r) = (Ledger::default(), Reader::default());
        let ok: Vec<Value> = (0..8)
            .map(|i| ip(1000 * i, &[(1000 * i, 0), (1000 * i, 0)], 0))
            .collect();
        assert_eq!(seconds(&mut l, &mut r, t0, 0, &ok), Transport::default());
        // Un seul réseau, rattrapé par l'autre : un avertissement.
        let t = seconds(
            &mut l,
            &mut r,
            t0,
            8,
            &[ip(8000, &[(8000, 0), (7988, 12)], 0)],
        );
        assert_eq!((t.lost(), t.faulty, t.missing), (0, [false, true], [0, 12]));
        // Les deux : une perte.
        let t = seconds(
            &mut l,
            &mut r,
            t0,
            9,
            &[ip(9000, &[(8995, 5), (8983, 17)], 5)],
        );
        assert_eq!(t.unrecovered, [("CAM".to_string(), 5)]);
        // Le bleu ne reçoit plus rien.
        let t = seconds(
            &mut l,
            &mut r,
            t0,
            10,
            &[ip(10_000, &[(9995, 5), (8983, 17)], 5)],
        );
        assert_eq!((t.lost(), t.faulty), (0, [false, true]));
    }

    /// Des paquets en désordre comptent dans `lost` du Core (vidéo), pas dans `unrecovered`.
    #[test]
    fn packets_out_of_order_are_not_lost() {
        let t0 = Instant::now();
        let (mut l, mut r) = (Ledger::default(), Reader::default());
        let ok: Vec<Value> = (0..8).map(|i| ip(1000 * i, &[(1000 * i, 0)], 0)).collect();
        seconds(&mut l, &mut r, t0, 0, &ok);
        let t = seconds(&mut l, &mut r, t0, 8, &[ip(8000, &[(8000, 40)], 0)]);
        assert_eq!((t.lost(), t.faulty), (0, [false; 2]));
    }

    #[test]
    fn joining_reopening_or_changing_sender_is_not_a_loss() {
        let t0 = Instant::now();
        let (mut l, mut r) = (Ledger::default(), Reader::default());
        let ok: Vec<Value> = (0..8)
            .map(|i| ip(1000 * i, &[(1000 * i, 0)], 900 * i.min(2)))
            .collect();
        assert_eq!(seconds(&mut l, &mut r, t0, 0, &ok).lost(), 0);
        // Rouvert : les compteurs repartent de zéro, et perdent au branchement.
        let again: Vec<Value> = (0..3)
            .map(|i| ip(1000 * i, &[(1000 * i, 0)], 50 * i))
            .collect();
        assert_eq!(seconds(&mut l, &mut r, t0, 8, &again).lost(), 0);
        assert_eq!(l.pair(at(t0, 10.0), "v", "unrecovered").1, Some(0));
        let on: Vec<Value> = (3..10)
            .map(|i| ip(1000 * i, &[(1000 * i, 0)], 100))
            .collect();
        seconds(&mut l, &mut r, t0, 11, &on);
        // Un autre SSRC : la numérotation saute de 40 000 paquets d'un coup.
        let t = seconds(
            &mut l,
            &mut r,
            t0,
            18,
            &[ip(10_000, &[(10_000, 0)], 40_100)],
        );
        assert_eq!(t.lost(), 0);
        // Pas regardé pendant une minute : ce trou n'est pas mesuré.
        let t = seconds(
            &mut l,
            &mut r,
            t0,
            80,
            &[ip(70_000, &[(70_000, 0)], 40_900)],
        );
        assert_eq!(t.lost(), 0);
    }

    #[test]
    fn srt_resent_packets_are_recovered_unless_dropped() {
        let t0 = Instant::now();
        let (mut l, mut r) = (Ledger::default(), Reader::default());
        let srt = |i: u64, lost: u64, dropped: u64, repeated: u64| {
            json!({ "settling": false, "stream": { "state": "running", "frames": i * 25, "repeated": repeated, "dropped": 0, "restarts": 0,
                "srt": { "state": "connected", "received": i * 900, "lost": lost, "retransmitted": lost, "dropped": dropped } } })
        };
        let ok: Vec<Value> = (0..8).map(|i| srt(i, 0, 0, 0)).collect();
        seconds(&mut l, &mut r, t0, 0, &ok);
        let t = seconds(&mut l, &mut r, t0, 8, &[srt(8, 6, 0, 1)]);
        assert_eq!((t.resent, t.lost(), t.starved()), (6, 0, false));
        let t = seconds(&mut l, &mut r, t0, 9, &[srt(9, 10, 3, 16)]);
        assert_eq!((t.resent, t.lost(), t.starved()), (1, 3, true));
    }

    /// Ce que Probe n'a pas lu à temps se compte à part, et ne lève rien.
    #[test]
    fn what_the_probe_missed_is_not_a_fault() {
        let t0 = Instant::now();
        let mut l = Ledger::default();
        l.add(t0, "unseen", 12);
        l.add(t0, "jumps", 1);
        let v = l.probe(t0);
        assert_eq!(
            (&v["holes"], &v["skipped"], &v["underruns"]),
            (&json!(0), &json!(12), &json!(1))
        );
        assert_eq!(
            Reader::default().second(&l, &Value::Null),
            Transport::default()
        );
        for code in ["unseen", "jumps", "restarts"] {
            assert_eq!(level_of(code), Level::Info);
        }
    }

    /// Une source qui n'est pas en IP n'a pas de bloc `ip` : on ne lui en crée pas.
    #[test]
    fn other_sources_are_left_alone() {
        let l = Ledger::default();
        for mut st in [json!({ "frames": [] }), json!({ "ip": null }), Value::Null] {
            let before = st.clone();
            l.note(Instant::now(), &mut st);
            assert_eq!(st, before);
        }
    }

    #[test]
    fn a_leg_is_faulty_when_it_misses_packets_or_gets_none() {
        assert_eq!(faulty_legs([0, 0], [900, 900]), [false, false]);
        assert_eq!(faulty_legs([0, 12], [900, 888]), [false, true]);
        assert_eq!(faulty_legs([0, 0], [900, 0]), [false, true]);
        // Rien nulle part : le flux est coupé, une autre alarme.
        assert_eq!(faulty_legs([0, 0], [0, 0]), [false, false]);
    }

    #[test]
    fn a_sound_never_sent_is_absent_and_a_lost_one_is_not() {
        let io = |state: &str, packets: u64, std: &str| json!({ "ip": { "flows": [{ "id": "a", "standard": std, "io": { "state": state, "packets": packets } }] } });
        let mut l = Ledger::default();
        let t = Instant::now();
        let see = |l: &mut Ledger, st: &Value| {
            l.read(t, st);
            l.absent(&st["ip"]["flows"][0])
        };
        // Jamais rien reçu : pas envoyé. L'image, elle, manque ; une erreur reste une erreur.
        assert!(see(&mut l, &io("idle", 0, "2110-30")));
        assert!(!see(&mut l, &io("idle", 0, "2110-20")));
        assert!(!see(&mut l, &io("error", 0, "2110-30")));
        let mut st = io("idle", 0, "2110-30");
        l.note(t, &mut st);
        assert!(without_analysis(&st).is_empty());
        // Reçu puis arrêté, même après une relance du Core : une coupure.
        assert!(!see(&mut l, &io("running", 500, "2110-30")));
        assert!(!see(&mut l, &io("idle", 500, "2110-30")));
        assert!(!see(&mut l, &io("idle", 0, "2110-30")));
        // Remis à zéro : seulement s'il n'arrive toujours rien.
        l.zero(0);
        assert!(see(&mut l, &io("idle", 0, "2110-30")));
        assert!(!see(&mut l, &io("idle", 20, "2110-30")));
    }

    #[test]
    fn relay_checks_always_carry_their_fields() {
        let l = Ledger::default();
        let mut ts = json!({ "connected": true, "original": false, "checks": [{ "id": "sync", "priority": 1, "total": 3 }] });
        l.note_ts(Instant::now(), &mut ts);
        assert_eq!(
            ts["checks"][0],
            json!({ "id": "sync", "priority": 1, "total": 3, "recent": null })
        );
    }
}
