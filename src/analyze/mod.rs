//! La sonde : n'importe quelle source du serveur (entrée SDI, flux ST 2110 reçu avec ou sans
//! image, flux réseau, source NDI ou AES67, et ce qui part : sorties, destinations, mires) analysée
//! pendant qu'on la regarde — scopes, son, sonie R128, calage image/son, données — et écoutée
//! dans le navigateur (tous les canaux, ou ceux en solo).
//!
//! - La liste des sources et leur état réseau viennent du Core (`/api/sources`) ; les images et
//!   le son se lisent en MXL.
//! - Une session par source, lancée à la première demande, arrêtée 15 s après la dernière.
//! - L'écoute : le flux temps réel (live.rs), image et son ensemble dans une balise vidéo.
//! - Surveillée en continu (`watch`) : la session ne s'arrête plus, son historique et son journal
//!   continuent sans personne devant (jusqu'au redémarrage de Probe ou à l'arrêt).
pub mod audio;
pub mod history;
pub mod live;
pub mod ts;
pub mod video;

use history::{History, Level};

use axum::{
    extract::{Query, State},
    http::{header, StatusCode},
    response::IntoResponse,
    routing::{get, post, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use strata_mxl::Mxl;

pub use crate::core::{flow_of, Source};
use crate::{blocking, user::User, ApiResult, App};

// ---------- Les sessions ----------

struct Session {
    source: Source,
    stop: AtomicBool,
    seen: Mutex<Instant>,
    snap: Mutex<Value>,
    reset: AtomicBool,
    /// Les canaux de la sonie demandés (0 = le premier) ; None : 1-2 (ou 1).
    group: Mutex<Option<Vec<usize>>>,
    done: AtomicBool,
    history: Mutex<History>,
    /// Surveillée en continu : pas d'arrêt faute de regard.
    pinned: AtomicBool,
    /// Les niveaux des dernières secondes, par tranches de 20 ms datées (vumètres calés sur le son
    /// que joue le navigateur).
    frames: Mutex<VecDeque<audio::LevelFrame>>,
    /// Le dernier état donné par le Core (réception, PTP, flux réseau, timecode).
    status: Mutex<Arc<Value>>,
    /// Le transport d'un flux réseau (MPEG-TS lu sur le relais du Core), chaque seconde.
    ts: Mutex<Value>,
}

/// Les tranches de niveaux gardées (6 s).
const KEPT_FRAMES: usize = 300;

#[derive(Default)]
pub struct Analyzer {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// L'image et le son en temps réel (MP4 fragmenté pour le navigateur).
    pub monitors: live::Monitors,
    /// Les canaux en solo de chaque source (le reste : le mixage).
    pub solos: live::Solos,
}

/// Le texte d'une alarme pour le Core (et quand elle est finie).
fn alarm_text(code: &str, label: &str) -> (String, String) {
    let what = match code {
        "noPicture" => "pas d'image",
        "black" => "image noire",
        "frozen" => "image figée",
        "gamut" => "image hors gamut",
        "noSound" => "pas de son",
        "silence" => "silence",
        "clip" => "son saturé",
        "loudness" => "sonie hors cible",
        "lipsync" => "décalage son / image",
        "flowDown" => "flux ST 2110 absent",
        "ptpUnlocked" => "PTP non verrouillé",
        "legLoss" => "paquets manquants sur un réseau (2022-7)",
        "lost" => "paquets perdus",
        "tsErrors" => "erreurs TR 101 290",
        other => other,
    };
    (
        format!("{label} : {what}"),
        format!("{label} : fin de « {what} »"),
    )
}

/// Les alarmes des sources reliées à Probe (sauf celles réglées sans) déclarées au Core, et
/// retirées quand elles sont finies. Ces sources sont analysées en continu tant qu'elles en ont.
/// `sent` : les alarmes déclarées ; `ours` : les sources mises en analyse continue ici.
pub fn alert_round(app: &Arc<App>, sent: &mut HashMap<String, String>, ours: &mut Vec<String>) {
    let set = app.settings();
    let mut want: HashMap<String, (String, String)> = HashMap::new();
    let mut keep: Vec<String> = Vec::new();
    if set.core_alerts {
        if let (Some(mxl), Ok(list)) = (app.mxl(), app.core.sources()) {
            let t = now_ms();
            // Toutes les sources reliées à Probe (Core › Routage), sauf celles réglées sans.
            for src in list.sources.iter().filter(|s| !set.quiet.contains(&s.key)) {
                let key = &src.key;
                let session = app.analyzer.session(src.clone(), mxl.clone(), app.clone());
                session.pinned.store(true, Ordering::Relaxed);
                keep.push(key.clone());
                // La clé d'une alarme au Core : 64 caractères au plus.
                let short = strata_mxl::flow_id(key).simple().to_string();
                for a in session.history.lock().unwrap().active(t) {
                    if a["level"] == "info" {
                        continue;
                    }
                    let code = a["code"].as_str().unwrap_or("");
                    want.insert(
                        format!("{}:{code}", &short[..12]),
                        alarm_text(code, &src.label),
                    );
                }
            }
        }
    }
    // Les sources qui n'en ont plus : plus d'analyse continue pour elles.
    for k in ours.iter().filter(|k| !keep.contains(k)) {
        if let Some(s) = app.analyzer.sessions.lock().unwrap().get(k) {
            s.pinned.store(false, Ordering::Relaxed);
        }
    }
    *ours = keep;
    for (key, (text, over)) in &want {
        if sent.contains_key(key) {
            continue;
        }
        match app.core.send(
            "POST",
            "/api/health/alerts/app",
            Some(
                &json!({"app": app.app_id, "key": key, "text": text, "over": over, "active": true}),
            ),
        ) {
            Ok(_) => {
                sent.insert(key.clone(), over.clone());
            }
            Err(e) => tracing::debug!("alert {key}: {e}"),
        }
    }
    let gone: Vec<String> = sent
        .keys()
        .filter(|k| !want.contains_key(*k))
        .cloned()
        .collect();
    for key in gone {
        let over = sent.remove(&key).unwrap_or_default();
        let _ = app.core.send(
            "POST",
            "/api/health/alerts/app",
            Some(
                &json!({"app": app.app_id, "key": key, "text": "", "over": over, "active": false}),
            ),
        );
    }
}

impl Analyzer {
    fn session(&self, src: Source, mxl: Arc<Mxl>, app: Arc<App>) -> Arc<Session> {
        let mut map = self.sessions.lock().unwrap();
        map.retain(|_, s| !s.done.load(Ordering::Relaxed));
        if let Some(s) = map.get(&src.key).filter(|s| s.source == src) {
            *s.seen.lock().unwrap() = Instant::now();
            return s.clone();
        }
        if let Some(old) = map.remove(&src.key) {
            old.stop.store(true, Ordering::Relaxed);
        }
        let s = Arc::new(Session {
            source: src.clone(),
            stop: AtomicBool::new(false),
            seen: Mutex::new(Instant::now()),
            snap: Mutex::new(json!({ "starting": true })),
            reset: AtomicBool::new(false),
            group: Mutex::new(None),
            done: AtomicBool::new(false),
            history: Mutex::new(History::default()),
            pinned: AtomicBool::new(false),
            frames: Mutex::new(VecDeque::new()),
            status: Mutex::new(Arc::new(Value::Null)),
            ts: Mutex::new(Value::Null),
        });
        // Un flux réseau : son transport, tant que la session vit. Le flux d'origine (multicast,
        // octet pour octet) quand le Core le donne ; sinon son relais, un nouveau multiplex qui dit
        // ce que contient le flux mais pas dans quel état il arrive.
        let tap = match (&src.raw, &src.relay) {
            (Some(raw), _) => Some((raw.clone(), true)),
            (None, Some(relay)) => Some((relay.clone(), false)),
            _ => None,
        };
        if let Some((addr, original)) = tap.filter(|_| src.kind == "stream") {
            let s3 = s.clone();
            let _ = std::thread::Builder::new()
                .name(format!("ts-{}", src.key))
                .spawn(move || {
                    ts::watch(&addr, original, &s3.stop, &s3.ts, |check, n| {
                        s3.history.lock().unwrap().event(
                            now_ms(),
                            Level::Warn,
                            "ts",
                            json!({ "check": check, "n": n }),
                        );
                    });
                });
        }
        let s2 = s.clone();
        let _ = std::thread::Builder::new()
            .name(format!("analyze-{}", src.key))
            .spawn(move || {
                run(&s2, &mxl, &app);
                s2.done.store(true, Ordering::Relaxed);
            });
        map.insert(src.key, s.clone());
        s
    }

    /// Les sources surveillées en continu.
    pub fn watched(&self) -> Vec<String> {
        let map = self.sessions.lock().unwrap();
        let mut v: Vec<String> = map
            .iter()
            .filter(|(_, s)| s.pinned.load(Ordering::Relaxed) && !s.done.load(Ordering::Relaxed))
            .map(|(k, _)| k.clone())
            .collect();
        v.sort();
        v
    }

    pub fn stop_all(&self) {
        self.monitors.stop_all();
        for s in self.sessions.lock().unwrap().drain().map(|(_, s)| s) {
            s.stop.store(true, Ordering::Relaxed);
        }
    }
}

/// Une mesure du calage : l'éclair (l'index de son de son image) et le repère du son le plus
/// proche, jusqu'à ±400 ms.
const LIP_SPAN: u64 = 19_200;

/// Les repères du son d'un canal pour le calage : où le son se coupe (mire Calage : un son
/// continu coupé à l'éclair) et où il reprend après un silence (mire Synchro AV : un bip à
/// l'éclair). Le canal surtout sonore se mesure sur ses coupures, le canal surtout muet sur ses
/// bips.
#[derive(Default)]
struct Edges {
    zero_run: u64,
    zero_start: u64,
    sounding: bool,
    cuts: VecDeque<u64>,
    beeps: VecDeque<u64>,
    /// La part du temps où le canal sonne (lissée).
    tonal: f32,
    /// Un bip qui commence : son premier échantillon non nul et les 30 ms qui suivent. Son début
    /// est le premier échantillon qui atteint le quart de son niveau : un son codé (AAC, MPEG)
    /// étale un peu d'énergie avant le bip (pré-écho), qu'on ne prend pas pour son début.
    pending: Option<(u64, Vec<f32>)>,
}

/// Les échantillons regardés après le début d'un bip (30 ms).
const ONSET_SPAN: usize = 1_440;

impl Edges {
    fn push(&mut self, at: u64, x: f32) {
        if let Some((start, buf)) = self.pending.as_mut() {
            buf.push(x);
            if buf.len() >= ONSET_SPAN {
                let peak = buf.iter().fold(0f32, |m, v| m.max(v.abs()));
                let first = buf.iter().position(|v| v.abs() >= peak * 0.25).unwrap_or(0);
                self.beeps.push_back(*start + first as u64);
                self.pending = None;
            }
        }
        if x.abs() < 1e-5 {
            if self.zero_run == 0 {
                self.zero_start = at;
            }
            self.zero_run += 1;
            if self.zero_run == 24 && self.sounding {
                self.cuts.push_back(self.zero_start);
                self.sounding = false;
            }
            self.tonal *= 0.999_98;
        } else {
            if self.zero_run >= 240 && self.pending.is_none() {
                self.pending = Some((at, vec![x]));
            }
            self.zero_run = 0;
            self.sounding = true;
            self.tonal = self.tonal * 0.999_98 + 0.000_02;
        }
        while self.cuts.len() > 8 {
            self.cuts.pop_front();
        }
        while self.beeps.len() > 8 {
            self.beeps.pop_front();
        }
    }

    /// Le décalage (ms) du repère le plus proche de l'éclair `at`.
    fn offset(&self, at: u64) -> Option<f64> {
        let list = if self.tonal > 0.5 {
            &self.cuts
        } else {
            &self.beeps
        };
        list.iter()
            .copied()
            .filter(|o| o.abs_diff(at) <= LIP_SPAN)
            .min_by_key(|o| o.abs_diff(at))
            .map(|o| (o as f64 - at as f64) / 48.0)
    }
}

/// Le stéréo de l'écoute : tous les canaux (impairs à gauche, pairs à droite), ou ceux en solo
/// (un seul : aux deux oreilles).
pub fn listen_mix(frame: &[f32], solo: &[usize]) -> (f32, f32) {
    let pick: Vec<usize> = if solo.is_empty() {
        (0..frame.len()).collect()
    } else {
        solo.iter().copied().filter(|c| *c < frame.len()).collect()
    };
    match pick.len() {
        0 => (0.0, 0.0),
        1 => (frame[pick[0]], frame[pick[0]]),
        n => {
            let (mut l, mut r) = (0.0, 0.0);
            for (i, c) in pick.iter().enumerate() {
                if i % 2 == 0 {
                    l += frame[*c];
                } else {
                    r += frame[*c];
                }
            }
            let g = 1.0 / ((n as f32 / 2.0).max(1.0)).sqrt();
            ((l * g).clamp(-1.0, 1.0), (r * g).clamp(-1.0, 1.0))
        }
    }
}

/// Les mesures d'une seconde, accumulées entre deux échantillons de l'historique.
#[derive(Default)]
struct Second {
    peak: Option<f32>,
    clip: bool,
    silent: Vec<bool>,
}

/// Le temps sans son lu (ou sans un échantillon non nul) après lequel le flux audio d'une appli
/// est tenu pour vide.
const EMPTY_AFTER: Duration = Duration::from_secs(3);

/// La source n'a pas de son du tout (pas d'essence audio, ou une essence vide) : ni vumètres ni
/// alarme du son. Le silence reste celui d'un son présent mais muet.
/// - `open` : un flux audio MXL ouvert ;
/// - `read` : depuis quand un grain audio a été lu pour la dernière fois (None : jamais) ;
/// - `heard` : depuis quand un échantillon non nul a été lu pour la dernière fois.
///
/// Une source de son seul sans son est en panne, pas sans son : seules celles qui ont une image
/// peuvent n'en avoir aucun.
fn without_sound(
    src: &Source,
    status: &Value,
    open: bool,
    read: Option<Duration>,
    heard: Option<Duration>,
) -> bool {
    if src.audio.is_empty() {
        return src.video.is_some();
    }
    if src.video.is_none() {
        return false;
    }
    let fed = |x: &Value| x["frames"].as_u64().unwrap_or(0) > 0;
    match src.kind.as_str() {
        // Un flux réseau : le Core dit si le multiplex porte un son.
        "stream" => fed(&status["stream"]) && status["stream"]["audio"] == false,
        // Une source NDI : le Core compte ses canaux dès qu'il en reçoit.
        "ndi" => fed(&status["receiver"]) && status["receiver"]["channels"].as_u64() == Some(0),
        // Une appli (un plugin) : son flux audio absent, rien d'écrit, ou que des zéros.
        _ if src.way == "app" => {
            let old = |x: Option<Duration>| x.is_none_or(|d| d >= EMPTY_AFTER);
            !open || old(read) || old(heard)
        }
        // SDI, ST 2110, AES67, mires : leurs pistes audio sont là, muettes ou pas.
        _ => false,
    }
}

/// Le suivi IP d'un flux ST 2110 (les compteurs de la seconde d'avant).
struct IpTrack {
    id: String,
    name: String,
    lost: Option<u64>,
    unrecovered: Option<u64>,
    /// En 2022-7, par réseau (rouge, bleu) : paquets manquants, paquets reçus.
    legs_lost: [Option<u64>; 2],
    legs_in: [Option<u64>; 2],
    recent: Recent<6>,
}

/// Une perte reste en alarme ce temps après la dernière vue : des paquets perdus de loin en loin
/// font une alarme qui dure, pas une qui va et vient chaque seconde.
const HOLD: Duration = Duration::from_secs(10);

/// L'écart d'un compteur cumulé depuis la lecture précédente (0 s'il est reparti de zéro).
fn delta(prev: &mut Option<u64>, now: Option<u64>) -> u64 {
    let d = match (*prev, now) {
        (Some(p), Some(n)) => n.saturating_sub(p),
        _ => 0,
    };
    *prev = now;
    d
}

/// Les réseaux d'une seconde en 2022-7 : ceux à qui il a manqué des paquets, ou qui n'ont rien
/// reçu quand l'autre recevait.
fn faulty_legs(missing: [u64; 2], received: [u64; 2]) -> [bool; 2] {
    std::array::from_fn(|i| missing[i] > 0 || (received[i] == 0 && received[1 - i] > 0))
}

/// La fenêtre des pertes affichées : les compteurs du Core courent depuis l'ouverture du flux, et
/// les pertes du branchement y resteraient pour toujours.
const RECENT: Duration = Duration::from_secs(300);

/// Les pertes d'un flux sur les dernières minutes (`RECENT`), d'après ses compteurs cumulés :
/// manquants, perdus pour de bon, manquants du réseau rouge, du bleu, paquets reçus du rouge,
/// du bleu.
#[derive(Default)]
struct Recent<const N: usize> {
    samples: VecDeque<(Instant, [u64; N])>,
}

impl<const N: usize> Recent<N> {
    /// Les compteurs lus à `at` ; rend ce qui s'y est ajouté dans la fenêtre.
    fn push(&mut self, at: Instant, now: [u64; N]) -> [u64; N] {
        // Un compteur revenu en arrière : le flux a été rouvert, on repart de là.
        if self
            .samples
            .back()
            .is_some_and(|(_, last)| now.iter().zip(last).any(|(n, l)| n < l))
        {
            self.samples.clear();
        }
        self.samples.push_back((at, now));
        // La référence : la dernière lecture d'avant la fenêtre (ou la première tout court).
        while self.samples.len() > 1 && at.duration_since(self.samples[1].0) >= RECENT {
            self.samples.pop_front();
        }
        let base = self.samples[0].1;
        std::array::from_fn(|i| now[i] - base[i])
    }
}

/// Les paquets perdus d'une seconde, comme le Core les compte : en 2022-7, seulement ceux
/// qu'aucun des deux réseaux n'a apportés (`u`). Ceux qui manquent sur un réseau sont rattrapés
/// par l'autre ; sur un réseau qui ne reçoit rien, MTL les compte même tous un par un.
/// Sans 2022-7, les trous dans la suite des paquets (`d`) sont des pertes.
fn lost_in(io: &Value, d: u64, u: u64) -> u64 {
    if redundant(io) {
        u
    } else {
        d.max(u)
    }
}

/// Un flux reçu sur les deux réseaux (SMPTE 2022-7).
fn redundant(io: &Value) -> bool {
    io["legs"].as_array().is_some_and(|l| l.len() >= 2)
}

/// Ajoute à l'état d'une source les pertes récentes de chacun de ses flux (`io.recent`).
/// Rien pour une source qui n'est pas en IP : écrire `ip` lui en créerait un, et l'interface la
/// prendrait pour un flux ST 2110.
fn note_recent(st: &mut Value, ips: &mut [IpTrack], at: Instant) {
    let Some(ip) = st.get_mut("ip").filter(|ip| ip.is_object()) else {
        return;
    };
    ip["recentS"] = json!(RECENT.as_secs());
    let Some(flows) = ip["flows"].as_array_mut() else {
        return;
    };
    for f in flows {
        let Some(track) = ips.iter_mut().find(|t| f["id"] == t.id.as_str()) else {
            continue;
        };
        let io = &mut f["io"];
        if io.is_null() {
            continue;
        }
        let n = |v: &Value| v.as_u64().unwrap_or(0);
        let now = [
            n(&io["lost"]),
            n(&io["unrecovered"]),
            n(&io["legs"][0]["lost"]),
            n(&io["legs"][1]["lost"]),
            n(&io["legs"][0]["packets"]),
            n(&io["legs"][1]["packets"]),
        ];
        let [lost, unrecovered, red, blue, red_in, blue_in] = track.recent.push(at, now);
        io["recent"] = json!({
            "lost": lost,
            "unrecovered": unrecovered,
            "legs": [red, blue],
            "legPackets": [red_in, blue_in],
        });
    }
}

/// Les images du flux entre la dernière regardée (`seen`, son premier grain) et la tête `head` :
/// où on en est, combien l'écrivain en a laissé vides, combien étaient déjà sorties de l'anneau
/// (pas regardées).
fn empty_pictures(
    seen: Option<u64>,
    head: u64,
    r: &strata_mxl::VideoReader,
) -> (Option<u64>, u64, u64) {
    let step = 1 + r.video.interlaced as u64;
    let floor = r.oldest(head).map_or(0, |o| o.div_ceil(step) * step);
    let (range, missed) = pictures_to_check(seen, head, step, floor);
    let Some((from, top)) = range else {
        return (seen, 0, 0);
    };
    let empty = (from..=top)
        .step_by(step as usize)
        .filter(|i| r.avail(*i) == strata_mxl::sync::Avail::Missing)
        .count() as u64;
    (Some(top), empty, missed)
}

/// Les images à regarder (premier grain de la première et de la dernière) quand la tête est à
/// `head`, la dernière regardée étant `seen` et le plus vieux grain lisible `floor` ; et celles
/// qui ne sont plus lisibles. Un flux reparti plus bas, ou jamais regardé : on part de la tête.
fn pictures_to_check(
    seen: Option<u64>,
    head: u64,
    step: u64,
    floor: u64,
) -> (Option<(u64, u64)>, u64) {
    let step = step.max(1);
    // La dernière image entière écrite.
    let Some(top) = (head + 1).checked_sub(step).map(|i| i / step * step) else {
        return (None, 0);
    };
    match seen {
        Some(s) if top > s => {
            let next = s + step;
            let from = next.max(floor).min(top);
            (Some((from, top)), (from - next) / step)
        }
        Some(s) if s <= top + 4 * step => (None, 0),
        _ => (Some((top, top)), 0),
    }
}

fn now_ms() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

fn run(s: &Session, mxl: &Mxl, app: &App) {
    let src = &s.source;
    let mut sec = Second::default();
    let mut sampled = Instant::now();
    let mut last_format: Option<String> = None;
    let started = Instant::now();
    // Les flux ST 2110 de la source (leur état vient du Core, chaque seconde).
    let mut ips: Vec<IpTrack> = Vec::new();
    let video_flow = src
        .video
        .as_deref()
        .and_then(|n| n.strip_prefix("2110/"))
        .map(str::to_string);
    s.history.lock().unwrap().event(
        now_ms(),
        Level::Info,
        "started",
        json!({ "source": src.label }),
    );
    let vid = src.video.as_deref().map(flow_of);
    let aids: Vec<strata_mxl::Uuid> = src.audio.iter().map(|a| flow_of(a)).collect();
    let did = src.data.as_deref().map(flow_of);
    let mut vr: Option<strata_mxl::VideoReader> = None;
    let mut ars: Vec<Option<strata_mxl::AudioReader>> = aids.iter().map(|_| None).collect();
    let mut dr: Option<strata_mxl::DataReader> = None;
    let mut meter: Option<audio::Meter> = None;
    let mut pos: Option<u64> = None;
    let mut checked = Instant::now() - Duration::from_secs(5);
    let mut snapped = Instant::now();
    let mut scoped = Instant::now() - Duration::from_secs(1);
    let mut levels: Vec<audio::Level> = Vec::new();
    let mut scopes: Option<video::Scopes> = None;
    let mut frame = Vec::new();
    let (mut last_sig, mut still_since): (Option<video::Signature>, Option<Instant>) = (None, None);
    let (mut last_head, mut was_flash) = (None, false);
    // Les images que l'écrivain a laissées vides (un grain sauté : ce qu'une sortie du Core
    // répète), regardées une à une derrière la tête ; celles que la sonde n'a pas pu regarder
    // (elle a pris plus de retard que l'anneau du flux) ; les sauts de la lecture du son.
    let mut seen_to: Option<u64> = None;
    let (mut holes, mut unseen, mut jumps) = (0u64, 0u64, 0u64);
    let mut flashes: VecDeque<u64> = VecDeque::new();
    // Les éclairs vus (candidats) : un éclair ne compte que s'il revient une seconde après le
    // précédent, comme celui de la mire (une image réelle n'a pas ce rythme).
    let mut candidates: VecDeque<u64> = VecDeque::new();
    // La dernière mesure brute de chaque canal : une mesure ne compte que si elle confirme la
    // précédente (à 2 ms près) ; la mire donne deux fois la même valeur, un programme jamais.
    let mut raw: Vec<Option<f64>> = Vec::new();
    let mut edges: Vec<Edges> = Vec::new();
    let mut framer = audio::Framer::default();
    let mut per_channel: Vec<Option<f64>> = Vec::new();
    let mut lip: VecDeque<f64> = VecDeque::new();
    let mut lip_seen: Option<Instant> = None;
    // Depuis quand un défaut dure (une alarme quand il a duré le seuil des réglages).
    let mut black_from: Option<Instant> = None;
    let mut silent_from: Option<Instant> = None;
    let mut loud_from: Option<Instant> = None;
    // Les pertes vues pour la dernière fois : sur chaque réseau 2022-7 (manquants), pour de bon
    // (perdus), dans le transport (TR 101 290).
    let mut leg_seen: [Option<Instant>; 2] = [None; 2];
    let mut lost_seen: Option<Instant> = None;
    let mut ts_seen: Option<Instant> = None;
    // Les compteurs cumulés d'un flux réseau : SRT (manquants, jetés), TR 101 290 (priorité 1).
    let (mut srt_lost, mut srt_dropped, mut ts_errors): (Option<u64>, Option<u64>, Option<u64>) =
        (None, None, None);
    let (mut tc, mut captions, mut afd, mut scte): (
        Option<String>,
        Option<Instant>,
        Option<u8>,
        Option<String>,
    ) = (None, None, None, None);
    // Les sous-titres CEA-608 (CC1) décodés, comme à l'écran.
    let mut cc = crate::captions::Decoder::default();
    let mut buf = Vec::new();
    // Le dernier son lu, et le dernier qui n'était pas que des zéros : une source sans son du
    // tout ne lève pas l'alarme du silence.
    let (mut read_at, mut heard_at): (Option<Instant>, Option<Instant>) = (None, None);
    let mut soundless = false;
    while !s.stop.load(Ordering::Relaxed) {
        let idle = s.seen.lock().unwrap().elapsed() > Duration::from_secs(15);
        if idle && !s.pinned.load(Ordering::Relaxed) {
            break;
        }
        // Les flux, revus chaque seconde.
        if checked.elapsed() >= Duration::from_secs(1) {
            checked = Instant::now();
            // L'état de la source (réception IP, PTP, flux réseau, timecode) ; le demander garde
            // reçue une source à la demande (NDI, AES67).
            if let Ok(st) = app.core.status(&src.key) {
                let mut st = Arc::unwrap_or_clone(st);
                if ips.is_empty() {
                    ips = st["ip"]["flows"]
                        .as_array()
                        .map(|l| {
                            l.iter()
                                .map(|f| IpTrack {
                                    id: f["id"].as_str().unwrap_or("").to_string(),
                                    name: f["name"].as_str().unwrap_or("").to_string(),
                                    lost: None,
                                    unrecovered: None,
                                    legs_lost: [None; 2],
                                    legs_in: [None; 2],
                                    recent: Recent::default(),
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                }
                note_recent(&mut st, &mut ips, checked);
                *s.status.lock().unwrap() = Arc::new(st);
            }
            if let Some(id) = vid {
                if !mxl.is_active(id) {
                    vr = None;
                } else if vr.as_ref().is_none_or(|r| mxl.stale(id, r.stamp)) {
                    drop(vr.take());
                    vr = mxl.video_reader(id).ok();
                    seen_to = None;
                }
            }
            for (i, id) in aids.iter().enumerate() {
                if !mxl.is_active(*id) {
                    ars[i] = None;
                } else if ars[i].as_ref().is_none_or(|r| mxl.stale(*id, r.stamp)) {
                    drop(ars[i].take());
                    ars[i] = mxl.audio_reader(*id).ok();
                }
            }
            if let Some(id) = did {
                if !mxl.is_active(id) {
                    dr = None;
                } else if dr.as_ref().is_none_or(|r| mxl.stale(id, r.stamp)) {
                    drop(dr.take());
                    dr = mxl.data_reader(id).ok();
                }
            }
            let total: usize = ars.iter().flatten().map(|r| r.channels).sum();
            if total == 0 {
                meter = None;
                pos = None;
            } else if meter.as_ref().is_none_or(|m| m.channels != total) {
                meter = Some(audio::Meter::new(
                    total,
                    if total >= 2 { vec![0, 1] } else { vec![0] },
                ));
            }
        }
        if let (Some(m), Some(g)) = (meter.as_mut(), s.group.lock().unwrap().clone()) {
            let g: Vec<usize> = g.into_iter().filter(|c| *c < m.channels).collect();
            if !g.is_empty() && g != m.group() {
                m.set_group(g);
            }
        }
        if s.reset.swap(false, Ordering::Relaxed) {
            if let Some(m) = meter.as_mut() {
                m.reset();
            }
            lip.clear();
            per_channel.iter_mut().for_each(|o| *o = None);
        }
        // L'image : l'éclair de la mire de calage à chaque image, les scopes 5 fois par seconde.
        if let Some(r) = vr.as_ref() {
            let v = r.video;
            let period = Duration::from_secs_f64(v.rate.1.max(1) as f64 / v.rate.0.max(1) as f64);
            let head = r.head();
            if let Some(h) = head.filter(|_| head != last_head) {
                let (next, empty, missed) = empty_pictures(seen_to, h, r);
                seen_to = next;
                holes += empty;
                unseen += missed;
            }
            if head != last_head {
                last_head = head;
                let stride = strata_mxl::v210_stride(v.width);
                let lines = v.grain_lines() as usize;
                let (w, cx) = (v.width as usize, v.width as usize / 2);
                // L'éclair de la mire : une plage blanche au centre (le carré de la Synchro AV,
                // l'image blanche du Calage), pas un point clair : neuf points, tous au blanc.
                let white = r.with_latest(period * 3, |a, _| {
                    let at = |row: usize, x: usize| {
                        video::luma_at(&a[row * stride..(row + 1) * stride], x)
                    };
                    let (dy, dx) = (lines / 20, w / 24);
                    [lines / 2 - dy, lines / 2, lines / 2 + dy]
                        .iter()
                        .all(|&row| [cx - dx, cx, cx + dx].iter().all(|&x| at(row, x) > 800))
                });
                if let Some(flash) = white {
                    if flash && !was_flash {
                        if let Some(at) = r.last_frame_audio_index() {
                            if candidates
                                .iter()
                                .any(|c| (at.abs_diff(*c) as i64 - 48_000).abs() <= 1_200)
                            {
                                flashes.push_back(at);
                            }
                            candidates.push_back(at);
                            while candidates.len() > 4 {
                                candidates.pop_front();
                            }
                        }
                    }
                    was_flash = flash;
                }
            }
            if scoped.elapsed() >= Duration::from_millis(200) {
                scoped = Instant::now();
                if r.latest_into(period * 3, &mut frame) {
                    let (sc, sig) = video::scopes(
                        &frame,
                        strata_mxl::v210_stride(v.width),
                        v.width as usize,
                        v.height as usize,
                    );
                    let same = last_sig
                        .as_ref()
                        .is_some_and(|p| video::difference(p, &sig) < 0.5);
                    if same {
                        still_since.get_or_insert(Instant::now());
                    } else {
                        still_since = None;
                    }
                    last_sig = Some(sig);
                    scopes = Some(sc);
                } else {
                    scopes = None;
                }
            }
        } else {
            scopes = None;
        }
        // Le son : tous les flux lus ensemble, du même instant (calés par leurs horodatages).
        if let Some(m) = meter.as_mut() {
            let readers: Vec<&strata_mxl::AudioReader> = ars.iter().flatten().collect();
            let written = readers.iter().filter_map(|r| r.written()).min();
            if let Some(w) = written {
                let p = *pos.get_or_insert(w.saturating_sub(4_800));
                // Plus de 400 ms de retard (l'anneau en garde 500) : on repart 100 ms derrière
                // ce qui est écrit ; le son sauté n'est pas mesuré.
                let p = if w.saturating_sub(p) > 19_200 {
                    jumps += 1;
                    w.saturating_sub(4_800)
                } else {
                    p
                };
                let n = (w + 1).saturating_sub(p).min(2_400) as usize;
                if n >= 240 {
                    let total = m.channels;
                    let mut chunk = vec![0f32; n * total];
                    let mut ok = true;
                    let mut base = 0;
                    for r in &readers {
                        if !r.read_at(p, n, &mut buf) {
                            ok = false;
                            break;
                        }
                        for k in 0..n {
                            for c in 0..r.channels {
                                chunk[k * total + base + c] = buf[k * r.channels + c];
                            }
                        }
                        base += r.channels;
                    }
                    if ok {
                        read_at = Some(Instant::now());
                        if chunk.iter().any(|x| *x != 0.0) {
                            heard_at = Some(Instant::now());
                        }
                        m.push(&chunk);
                        framer.push(p, &chunk, total, &mut |f| {
                            let mut q = s.frames.lock().unwrap();
                            q.push_back(f);
                            while q.len() > KEPT_FRAMES {
                                q.pop_front();
                            }
                        });
                        // Les repères de chaque canal (calage canal par canal).
                        if edges.len() != total {
                            edges = (0..total)
                                .map(|_| Edges {
                                    tonal: 1.0,
                                    ..Edges::default()
                                })
                                .collect();
                            per_channel = vec![None; total];
                        }
                        for k in 0..n {
                            for (c, e) in edges.iter_mut().enumerate() {
                                e.push(p + k as u64, chunk[k * total + c]);
                            }
                        }
                    }
                    pos = Some(p + n as u64);
                }
            }
        }
        // Le calage : chaque éclair avec le repère le plus proche, canal par canal.
        while let Some(&at) = flashes.front() {
            if pos.is_some_and(|p| p < at + LIP_SPAN) {
                break;
            }
            flashes.pop_front();
            raw.resize(edges.len(), None);
            for (c, e) in edges.iter().enumerate() {
                let o = e.offset(at);
                let confirmed = match (o, raw[c]) {
                    (Some(o), Some(p)) => (o - p).abs() <= 2.0,
                    _ => false,
                };
                raw[c] = o;
                if let (Some(o), true) = (o, confirmed) {
                    per_channel[c] = Some(o);
                    if c == 0 {
                        lip.push_back(o);
                        lip_seen = Some(Instant::now());
                        while lip.len() > 30 {
                            lip.pop_front();
                        }
                    }
                }
            }
        }
        while flashes.len() > 8 {
            flashes.pop_front();
        }
        // Les données (2110-40) : timecode, sous-titres, AFD, SCTE-104.
        if let Some(d) = dr.as_mut() {
            for _ in 0..128 {
                let Some((packets, _)) = d.next_grain() else {
                    break;
                };
                for p in &packets {
                    match (p.did, p.sdid) {
                        (0x60, 0x60) => {
                            if let Some((h, mi, se, fr, df)) = strata_mxl::anc::atc_timecode(p) {
                                tc = Some(format!(
                                    "{h:02}:{mi:02}:{se:02}{}{fr:02}",
                                    if df { ';' } else { ':' }
                                ));
                            }
                        }
                        (0x61, 0x01) | (0x61, 0x02) => {
                            captions = Some(Instant::now());
                            for (a, b) in crate::captions::field1_pairs(p.sdid, &p.udw) {
                                cc.push(a, b);
                            }
                        }
                        (0x41, 0x05) => afd = p.udw.first().map(|b| (b >> 3) & 0x0f),
                        (0x41, 0x07) => {
                            scte = Some(jiff::Timestamp::now().strftime("%H:%M:%S").to_string())
                        }
                        _ => {}
                    }
                }
            }
        }
        if snapped.elapsed() >= Duration::from_millis(200) {
            snapped = Instant::now();
            if let Some(m) = meter.as_mut() {
                levels = m.take_levels();
            } else {
                levels.clear();
            }
            // Pour l'historique : la crête de la seconde, la saturation, les canaux muets.
            for l in &levels {
                sec.peak = Some(sec.peak.map_or(l.peak, |p| p.max(l.peak)));
                sec.clip |= l.peak > -0.1;
            }
            if sec.silent.len() != levels.len() {
                sec.silent = vec![true; levels.len()];
            }
            for (i, l) in levels.iter().enumerate() {
                sec.silent[i] &= l.peak < -60.0;
            }
            let format = vr.as_ref().map(|r| crate::media::format_name(&r.video));
            let frozen = still_since
                .map(|t| t.elapsed().as_secs_f32())
                .filter(|t| *t >= 2.0 && !scopes.as_ref().is_some_and(|s| s.black));
            let silent: Vec<bool> = levels.iter().map(|l| l.peak < -60.0).collect();
            let snap = json!({
                "format": format,
                "video": scopes,
                "frozen": frozen,
                "soundless": soundless,
                "fluidity": { "holes": holes, "skipped": unseen, "underruns": jumps },
                "audio": meter.as_ref().filter(|_| !soundless).map(|m| json!({
                    "levels": levels,
                    "loudness": m.loudness(),
                    "phase": m.phase,
                    "spectrum": m.spectrum(),
                    "gonio": m.gonio(),
                    "silent": silent,
                    "clipping": levels.iter().map(|l| l.peak > -0.1).collect::<Vec<_>>(),
                })),
                "lipsync": {
                    "offset": lip.back().filter(|_| lip_seen.is_some_and(|t| t.elapsed() < Duration::from_secs(5))),
                    "history": lip,
                    // Plus de mire depuis 5 s : plus de valeurs (elles ne disent plus rien).
                    "channels": if lip_seen.is_some_and(|t| t.elapsed() < Duration::from_secs(5)) { per_channel.clone() } else { vec![None; per_channel.len()] },
                    "detected": lip_seen.is_some_and(|t| t.elapsed() < Duration::from_secs(5)),
                },
                "data": {
                    "timecode": tc,
                    "captions": captions.is_some_and(|t| t.elapsed() < Duration::from_secs(5)),
                    "ccText": if captions.is_some_and(|t| t.elapsed() < Duration::from_secs(5)) { cc.text() } else { Vec::new() },
                    "afd": afd,
                    "scte104": scte,
                },
            });
            *s.snap.lock().unwrap() = snap;
        }
        // L'historique et le journal, chaque seconde.
        if sampled.elapsed() >= Duration::from_secs(1) {
            sampled = Instant::now();
            let t = now_ms();
            let mut h = s.history.lock().unwrap();
            let mut state = 0u32;
            let mut values: Vec<(&'static str, Option<f32>)> = Vec::new();
            // Laisse aux lecteurs le temps de s'ouvrir avant de crier à l'absence.
            let warm = started.elapsed() >= Duration::from_secs(3);
            let set = app.settings();
            let lasted = |from: &mut Option<Instant>, on: bool, secs: u32| -> bool {
                if !on {
                    *from = None;
                    return false;
                }
                from.get_or_insert_with(Instant::now).elapsed() >= Duration::from_secs(secs as u64)
            };
            let format = vr.as_ref().map(|r| crate::media::format_name(&r.video));
            if let Some(f) = &format {
                if last_format.as_ref().is_some_and(|l| l != f) {
                    h.event(
                        t,
                        Level::Info,
                        "format",
                        json!({ "from": last_format, "to": f }),
                    );
                }
                last_format = Some(f.clone());
            }
            if src.video.is_some() {
                let none = scopes.is_none();
                let black_now = scopes.as_ref().is_some_and(|v| v.black);
                let black = lasted(&mut black_from, black_now, set.black_s);
                let frozen = !black_now
                    && still_since
                        .is_some_and(|t| t.elapsed() >= Duration::from_secs(set.frozen_s as u64));
                let gamut = scopes.as_ref().map_or(0.0, |v| v.gamut);
                if warm {
                    h.watch(
                        t,
                        none,
                        Level::Error,
                        "noPicture",
                        "noPictureEnd",
                        json!({}),
                    );
                }
                h.watch(t, black, Level::Warn, "black", "blackEnd", json!({}));
                h.watch(t, frozen, Level::Warn, "frozen", "frozenEnd", json!({}));
                h.watch(
                    t,
                    gamut > 1.0,
                    Level::Warn,
                    "gamut",
                    "gamutEnd",
                    json!({ "pct": (gamut * 10.0).round() / 10.0 }),
                );
                state |= if none && warm { history::NO_PICTURE } else { 0 }
                    | if black { history::BLACK } else { 0 }
                    | if frozen { history::FROZEN } else { 0 };
                values.push(("luma", scopes.as_ref().map(|v| v.luma)));
            }
            if !src.audio.is_empty() {
                let status = s.status.lock().unwrap().clone();
                soundless = without_sound(
                    src,
                    &status,
                    meter.is_some(),
                    read_at.map(|t| t.elapsed()),
                    heard_at.map(|t| t.elapsed()),
                );
                // Pas de son du tout : rien à surveiller (les alarmes en cours se terminent).
                let none = meter.is_none() && !soundless;
                if warm {
                    h.watch(t, none, Level::Error, "noSound", "noSoundEnd", json!({}));
                }
                let silent: Vec<usize> = sec
                    .silent
                    .iter()
                    .enumerate()
                    .filter(|(_, x)| **x)
                    .map(|(i, _)| i + 1)
                    .collect();
                // Le silence du programme : tous les canaux muets. Un canal vide à côté d'autres
                // qui jouent (les canaux 3-4 inutilisés d'une source à 4 canaux) n'est pas une
                // alerte ; il se voit sur ses vumètres.
                let all_silent =
                    !soundless && !sec.silent.is_empty() && silent.len() == sec.silent.len();
                let silent_long = lasted(&mut silent_from, all_silent, set.silence_s);
                h.watch(
                    t,
                    silent_long,
                    Level::Warn,
                    "silence",
                    "silenceEnd",
                    json!({ "channels": silent }),
                );
                let clip = sec.clip && !soundless;
                h.watch(t, clip, Level::Warn, "clip", "clipEnd", json!({}));
                state |= if none && warm { history::NO_SOUND } else { 0 }
                    | if all_silent { history::SILENCE } else { 0 }
                    | if clip { history::CLIP } else { 0 };
                let l = meter.as_ref().filter(|_| !soundless).map(|m| m.loudness());
                // La sonie à court terme hors de la cible des réglages pendant 30 s (hors silence).
                let (target, tol) = set.loudness_target();
                let st = l.as_ref().and_then(|l| l.short_term);
                let off = st.is_some_and(|x| (x - target).abs() > tol) && !all_silent;
                let loud_out = lasted(&mut loud_from, off, 30);
                h.watch(
                    t,
                    loud_out,
                    Level::Warn,
                    "loudness",
                    "loudnessEnd",
                    json!({ "lufs": st.map(|x| (x * 10.0).round() / 10.0), "target": target }),
                );
                state |= if loud_out { history::LOUD } else { 0 };
                values.push((
                    "momentary",
                    l.as_ref().and_then(|l| l.momentary).map(|x| x as f32),
                ));
                values.push((
                    "shortTerm",
                    l.as_ref().and_then(|l| l.short_term).map(|x| x as f32),
                ));
                values.push(("peak", sec.peak.filter(|_| !soundless)));
            }
            if src.video.is_some() && !src.audio.is_empty() {
                let fresh = lip_seen.is_some_and(|t| t.elapsed() < Duration::from_secs(3));
                let off = lip.back().copied().filter(|_| fresh);
                // Deux mesures de suite hors tolérance (une seule : la mire qui se relance).
                let out = fresh
                    && lip.len() >= 2
                    && lip
                        .iter()
                        .rev()
                        .take(2)
                        .all(|o| o.abs() > set.lipsync_ms as f64);
                h.watch(
                    t,
                    out,
                    Level::Warn,
                    "lipsync",
                    "lipsyncEnd",
                    json!({ "ms": off.map(|o| (o * 10.0).round() / 10.0) }),
                );
                state |= if out { history::LIP } else { 0 };
                values.push(("lip", off.map(|o| o as f32)));
            }
            if !ips.is_empty() {
                let st = s.status.lock().unwrap().clone();
                let flows = st["ip"]["flows"].as_array().cloned().unwrap_or_default();
                let mut lost_s = 0u64;
                let mut down: Vec<String> = Vec::new();
                // En 2022-7, par réseau : manquants, reçus, débit (Mb/s) de la seconde.
                let (mut miss, mut got) = ([0u64; 2], [0u64; 2]);
                let mut leg_mbps: [Option<f64>; 2] = [None; 2];
                let mut mbps: Option<f64> = None;
                let mut dual = false;
                for f in ips.iter_mut() {
                    let Some(io) = flows
                        .iter()
                        .find(|x| x["id"] == f.id.as_str())
                        .map(|x| &x["io"])
                    else {
                        continue;
                    };
                    if io.is_null() {
                        continue;
                    }
                    if io["state"] != "running" {
                        down.push(f.name.clone());
                    }
                    let (lost, unrec) = (
                        io["lost"].as_u64().unwrap_or(0),
                        io["unrecovered"].as_u64().unwrap_or(0),
                    );
                    let d = f.lost.map_or(0, |p| lost.saturating_sub(p));
                    let u = f.unrecovered.map_or(0, |p| unrec.saturating_sub(p));
                    if u > 0 {
                        h.event(
                            t,
                            Level::Error,
                            "unrecovered",
                            json!({ "flow": f.name, "n": u }),
                        );
                    } else if d > 0 && !redundant(io) {
                        h.event(t, Level::Warn, "loss", json!({ "flow": f.name, "n": d }));
                    }
                    lost_s += lost_in(io, d, u);
                    f.lost = Some(lost);
                    f.unrecovered = Some(unrec);
                    if let Some(m) = io["mbps"].as_f64() {
                        *mbps.get_or_insert(0.0) += m;
                    }
                    if redundant(io) {
                        dual = true;
                        for i in 0..2 {
                            let leg = &io["legs"][i];
                            miss[i] += delta(&mut f.legs_lost[i], leg["lost"].as_u64());
                            got[i] += delta(&mut f.legs_in[i], leg["packets"].as_u64());
                            if let Some(m) = leg["mbps"].as_f64() {
                                *leg_mbps[i].get_or_insert(0.0) += m;
                            }
                        }
                    }
                    if Some(&f.id) == video_flow.as_ref()
                        || (video_flow.is_none() && values.iter().all(|(k, _)| *k != "late"))
                    {
                        values.push((
                            "late",
                            io["rtpLateUs"].as_f64().map(|x| (x / 1000.0) as f32),
                        ));
                    }
                }
                if warm {
                    h.watch(
                        t,
                        !down.is_empty(),
                        Level::Error,
                        "flowDown",
                        "flowDownEnd",
                        json!({ "flows": down }),
                    );
                }
                let ptp = &st["ptp"];
                let locked = ptp["locked"].as_bool().unwrap_or(false);
                h.watch(
                    t,
                    !locked,
                    Level::Error,
                    "ptpUnlocked",
                    "ptpUnlockedEnd",
                    json!({ "state": ptp["portState"] }),
                );
                let bad = faulty_legs(miss, got);
                for i in 0..2 {
                    if bad[i] {
                        leg_seen[i] = Some(Instant::now());
                    }
                }
                let legs: Vec<&str> = ["A", "B"]
                    .into_iter()
                    .zip(leg_seen)
                    .filter(|(_, at)| dual && at.is_some_and(|x| x.elapsed() < HOLD))
                    .map(|(l, _)| l)
                    .collect();
                h.watch(
                    t,
                    !legs.is_empty(),
                    Level::Warn,
                    "legLoss",
                    "legLossEnd",
                    json!({ "legs": legs }),
                );
                h.refresh("legLoss", json!({ "legs": legs }));
                if lost_s > 0 {
                    lost_seen = Some(Instant::now());
                }
                state |= if lost_s > 0 { history::LOST } else { 0 }
                    | if bad.contains(&true) && dual {
                        history::LOSS
                    } else {
                        0
                    }
                    | if !locked { history::PTP } else { 0 };
                values.push(("loss", Some(lost_s as f32)));
                values.push(("ptp", ptp["offsetNs"].as_f64().map(|x| x as f32)));
                // Le débit du flux : en 2022-7, celui du réseau qui en reçoit le plus (les deux
                // portent le même flux) ; sinon, ce que le Core reçoit.
                let one = leg_mbps.iter().flatten().copied().reduce(f64::max);
                values.push(("mbps", one.or(mbps).map(|x| x as f32)));
                if dual {
                    for (i, (m, l)) in [("mbpsA", "lossA"), ("mbpsB", "lossB")]
                        .into_iter()
                        .enumerate()
                    {
                        values.push((m, leg_mbps[i].map(|x| x as f32)));
                        values.push((l, Some(miss[i] as f32)));
                    }
                }
            }
            // Un flux réseau : le lien SRT (débit, aller-retour, paquets redemandés et jetés), le
            // transport (débit, erreurs TR 101 290 de priorité 1).
            if src.kind == "stream" {
                let st = s.status.lock().unwrap().clone();
                let ts = s.ts.lock().unwrap().clone();
                let srt = &st["stream"]["srt"];
                let f = |v: &Value| v.as_f64().map(|x| x as f32);
                if srt.is_object() {
                    let dropped = delta(&mut srt_dropped, srt["dropped"].as_u64());
                    values.push(("mbps", f(&srt["rateMbps"])));
                    values.push(("rtt", f(&srt["rttMs"])));
                    values.push((
                        "missing",
                        Some(delta(&mut srt_lost, srt["lost"].as_u64()) as f32),
                    ));
                    values.push(("loss", Some(dropped as f32)));
                    if dropped > 0 {
                        lost_seen = Some(Instant::now());
                        state |= history::LOST;
                    }
                } else if ts["connected"] == true {
                    values.push(("mbps", f(&ts["mbps"])));
                }
                if ts["connected"] == true {
                    let p1: u64 = ts["checks"]
                        .as_array()
                        .map(|l| {
                            l.iter()
                                .filter(|c| c["priority"] == 1)
                                .filter_map(|c| c["total"].as_u64())
                                .sum()
                        })
                        .unwrap_or(0);
                    let n = delta(&mut ts_errors, Some(p1));
                    values.push(("ts", Some(n as f32)));
                    if n > 0 {
                        ts_seen = Some(Instant::now());
                        state |= history::LOSS;
                    }
                }
                h.watch(
                    t,
                    ts_seen.is_some_and(|x| x.elapsed() < HOLD),
                    Level::Warn,
                    "tsErrors",
                    "tsErrorsEnd",
                    json!({}),
                );
            }
            if !ips.is_empty() || src.kind == "stream" {
                h.watch(
                    t,
                    lost_seen.is_some_and(|x| x.elapsed() < HOLD),
                    Level::Error,
                    "lost",
                    "lostEnd",
                    json!({}),
                );
            }
            h.sample(t / 1000, &values, state);
            sec = Second::default();
        }
        std::thread::sleep(Duration::from_millis(8));
    }
}

// ---------- L'API ----------

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/api/sources", get(list))
        .route("/api/analyze/state", get(state))
        .route("/api/analyze/reset", post(reset))
        .route("/api/analyze/preview.jpg", get(preview))
        .route("/api/analyze/history", get(history_of))
        .route("/api/analyze/live.mp4", get(live_mp4))
        .route("/api/analyze/solo", post(set_solo))
        .route("/api/analyze/overview", get(overview))
        .route("/api/analyze/watch", post(watch))
        .route("/api/pins", put(set_pins))
        .route("/api/analyze/events/clear", post(clear_events))
}

#[derive(Deserialize)]
struct Pick {
    source: String,
    #[serde(default)]
    solo: String,
    /// Les canaux de la sonie : `1-2`, `1-6`, `3`.
    #[serde(default)]
    loud: String,
    /// La surveillance continue : `1` la met, `0` l'enlève.
    #[serde(default)]
    on: String,
    /// L'image en temps réel : sa largeur (pixels).
    w: Option<u32>,
    /// `0` : l'image sans le son (la mosaïque).
    #[serde(default)]
    audio: String,
    /// L'historique : sa durée (s) ; sans elle, les dix dernières minutes.
    range: Option<i64>,
}

/// `1-2` → [0, 1] ; `3` → [2] ; `1,3` → [0, 2].
fn channels_of(s: &str) -> Vec<usize> {
    let mut v = Vec::new();
    for part in s.split(',') {
        let mut it = part
            .split('-')
            .filter_map(|x| x.trim().parse::<usize>().ok());
        match (it.next(), it.next()) {
            (Some(a), Some(b)) if a >= 1 && b >= a && b <= 64 => v.extend(a - 1..b),
            (Some(a), None) if (1..=64).contains(&a) => v.push(a - 1),
            _ => {}
        }
    }
    v
}

/// Le type d'un flux réseau : SRT (lien reçu par le Core), HLS (lu en segments), UDP (multicast
/// reçu tel quel), sinon TS.
pub(crate) fn stream_type(src: &Source, st: Option<&Value>) -> &'static str {
    let s = st.map(|v| &v["stream"]);
    if s.is_some_and(|s| !s["srt"].is_null()) {
        "SRT"
    } else if s.is_some_and(|s| !s["reserveMs"].is_null()) {
        "HLS"
    } else if src.raw.is_some() {
        "UDP"
    } else {
        "TS"
    }
}

pub(crate) fn find(s: &App, key: &str) -> Result<Source, (StatusCode, String)> {
    s.core.source(key).map_err(|e| (StatusCode::NOT_FOUND, e))
}

pub(crate) fn mxl(s: &App) -> Result<Arc<Mxl>, (StatusCode, String)> {
    s.mxl().ok_or((
        StatusCode::SERVICE_UNAVAILABLE,
        "MXL is not available".into(),
    ))
}

/// Les sources reliées à Probe (ses entrées, dans le Routage du Core), et celles qu'on surveille en
/// continu parmi elles.
async fn list(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        let list = s2.core.sources().map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
        let set = s2.settings();
        let mine = |l: &[String]| l.iter().filter(|k| s2.core.is_linked(k)).cloned().collect::<Vec<_>>();
        let watched: Vec<String> = s2.analyzer.watched().into_iter().filter(|k| s2.core.is_linked(k)).collect();
        // Le type d'un flux réseau (SRT, HLS, UDP…), lu dans son état au Core : la barre du bas
        // le dit à côté du nom.
        let types: serde_json::Map<String, Value> = list
            .sources
            .iter()
            .filter(|x| x.kind == "stream")
            .map(|x| {
                let st = s2.core.status(&x.key).ok();
                (x.key.clone(), json!(stream_type(x, st.as_deref())))
            })
            .collect();
        Ok::<_, (StatusCode, String)>(json!({ "sources": list.sources, "types": types, "mxl": s2.mxl().is_some(), "watched": watched, "pinned": mine(&set.pinned), "quiet": mine(&set.quiet) }))
    })
    .await??;
    Ok(Json(v))
}

async fn state(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        let src = find(&s2, &q.source)?;
        // Sans MXL, pas d'analyse de l'image ni du son : ce que le Core dit de la source
        // (réception, flux réseau et son EPG, réseau IP, timecode) reste montré.
        let Some(mxl) = s2.mxl() else {
            let st = s2.core.status(&src.key).map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
            return Ok(core_only(&src, &st));
        };
        let session = s2.analyzer.session(src.clone(), mxl, s2.clone());
        let g = channels_of(&q.loud);
        if !g.is_empty() {
            *session.group.lock().unwrap() = Some(g);
        }
        let mut v = session.snap.lock().unwrap().clone();
        {
            let h = session.history.lock().unwrap();
            v["alarms"] = json!(h.active(now_ms()));
            v["okSince"] = json!(h.ok_since());
        }
        let ts = session.ts.lock().unwrap().clone();
        if !ts.is_null() {
            v["ts"] = ts;
        }
        // Ce que dit le Core : la réception (NDI, AES67), le flux réseau, le réseau IP, le
        // timecode d'une entrée SDI.
        let st = session.status.lock().unwrap().clone();
        for k in ["receiver", "stream", "ip"] {
            if !st[k].is_null() {
                v[k] = st[k].clone();
            }
        }
        // Sa réception n'est pas encore stable (elle part, ou le Core vient de relancer sa
        // lecture) : montrée comme « réception en cours » plutôt qu'une image qui va et vient.
        if st["settling"] == true {
            v["settling"] = json!(true);
        }
        // Un récepteur 2110 que le contrôleur NMOS a débranché : « Non connecté ».
        if st["source"]["disconnected"] == true {
            v["disconnected"] = json!(true);
        }
        if !st["ip"].is_null() {
            v["ip"]["ptp"] = st["ptp"].clone();
        }
        if let Some(tc) = st["timecode"].as_str() {
            v["data"]["timecode"] = json!(tc);
        }
        // Les niveaux des 2 dernières secondes, datés, et l'horloge du flux joué par le navigateur
        // (temps du lecteur → index MXL) : les vumètres montrent le son qu'on entend.
        // Sans son du tout : pas de vumètres.
        if v["soundless"] == true {
            v["frames"] = json!([]);
        } else {
            let q = session.frames.lock().unwrap();
            let last = q.back().map_or(0, |f| f.end);
            let r = |x: f32| (x * 10.0).round() / 10.0;
            let frames: Vec<Value> = q
                .iter()
                .filter(|f| f.end + 96_000 > last)
                .map(|f| json!({ "e": f.end, "p": f.peak.iter().map(|x| r(*x)).collect::<Vec<_>>(), "m": f.ms.iter().map(|x| (x * 1e6).round() / 1e6).collect::<Vec<_>>() }))
                .collect();
            v["frames"] = json!(frames);
        }
        // L'image en direct (quand quelqu'un la regarde) : ce que son lecteur a répété, sauté,
        // ou envoyé sans son.
        if let Some(live) = s2.analyzer.monitors.fluidity_of(&src.key) {
            v["fluidity"]["live"] = live;
        }
        v["clock"] = json!(s2.analyzer.monitors.clock_of(&src.key));
        v["solo"] = json!(s2.analyzer.solos.lock().unwrap().get(&src.key).cloned().unwrap_or_default());
        v["source"] = json!(src);
        Ok::<_, (StatusCode, String)>(v)
    })
    .await??;
    Ok(Json(v))
}

/// L'état d'une source sans analyse (pas de MXL) : ce que le Core en dit.
fn core_only(src: &Source, st: &Value) -> Value {
    let mut v = json!({ "source": src, "alarms": [], "soundless": src.audio.is_empty(), "noAnalysis": true });
    for k in ["receiver", "stream", "ip"] {
        if !st[k].is_null() {
            v[k] = st[k].clone();
        }
    }
    if !st["ip"].is_null() {
        v["ip"]["ptp"] = st["ptp"].clone();
    }
    if st["settling"] == true {
        v["settling"] = json!(true);
    }
    if st["source"]["disconnected"] == true {
        v["disconnected"] = json!(true);
    }
    if let Some(tc) = st["timecode"].as_str() {
        v["data"] = json!({ "timecode": tc, "captions": false });
    }
    v
}

/// L'historique (10 min, une mesure par seconde ; jusqu'à 24 h par pas avec `range`) et le
/// journal d'une source.
async fn history_of(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        let src = find(&s2, &q.source)?;
        let session = s2.analyzer.session(src, mxl(&s2)?, s2.clone());
        let mut v = {
            let h = session.history.lock().unwrap();
            match q.range {
                Some(r) => h.view_range(r),
                None => h.view(500),
            }
        };
        v["watched"] = json!(session.pinned.load(Ordering::Relaxed));
        Ok::<_, (StatusCode, String)>(v)
    })
    .await??;
    Ok(Json(v))
}

/// Surveiller une source en continu (son journal continue sans personne devant), ou plus.
async fn watch(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<Pick>,
) -> ApiResult<StatusCode> {
    let s2 = s.clone();
    let user = me.name.clone();
    blocking(move || {
        let src = find(&s2, &q.source)?;
        let on = q.on == "1";
        let session = s2.analyzer.session(src.clone(), mxl(&s2)?, s2.clone());
        session.pinned.store(on, Ordering::Relaxed);
        session.history.lock().unwrap().event(
            now_ms(),
            Level::Info,
            if on { "watchOn" } else { "watchOff" },
            json!({ "user": user }),
        );
        tracing::info!(
            "{} {} by {user}",
            src.label,
            if on {
                "watched continuously"
            } else {
                "no longer watched"
            }
        );
        Ok::<_, (StatusCode, String)>(())
    })
    .await??;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct Pins {
    pinned: Option<Vec<String>>,
    quiet: Option<Vec<String>>,
}

/// Les sources suivies (la barre du bas, la mosaïque), dans l'ordre, et celles dont les alarmes
/// ne vont pas au Core : enregistrées aussitôt (réglages de Probe), relues par tous.
async fn set_pins(
    State(s): State<Arc<App>>,
    me: User,
    Json(p): Json<Pins>,
) -> ApiResult<Json<Value>> {
    if !s.can_edit(&me) {
        return Err((StatusCode::FORBIDDEN, "not allowed".into()));
    }
    let v = s
        .update_settings(|c| {
            if let Some(x) = p.pinned {
                c.pinned = x;
            }
            if let Some(x) = p.quiet {
                c.quiet = x;
            }
        })
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    tracing::info!("watched sources changed by {}", me.name);
    Ok(Json(json!({ "pinned": v.pinned, "quiet": v.quiet })))
}

async fn clear_events(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<StatusCode> {
    let s2 = s.clone();
    blocking(move || {
        let src = find(&s2, &q.source)?;
        s2.analyzer
            .session(src, mxl(&s2)?, s2.clone())
            .history
            .lock()
            .unwrap()
            .clear_events();
        Ok::<_, (StatusCode, String)>(())
    })
    .await??;
    Ok(StatusCode::NO_CONTENT)
}

/// L'image et le son de la source en temps réel : l'en-tête MP4 puis les fragments, à partir
/// de la prochaine image clé (un lecteur en retard saute jusqu'à la suivante).
async fn live_mp4(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<impl IntoResponse> {
    use tokio::sync::broadcast::error::RecvError;
    let s2 = s.clone();
    let width = q.w.unwrap_or(960).clamp(160, 1920);
    let audio = q.audio != "0";
    let viewer = blocking(move || {
        let src = find(&s2, &q.source)?;
        // L'analyse tourne aussi (niveaux, alarmes) tant qu'on regarde.
        let _ = s2.analyzer.session(src.clone(), mxl(&s2)?, s2.clone());
        Ok::<_, (StatusCode, String)>(s2.analyzer.monitors.watch(
            src,
            width,
            audio,
            mxl(&s2)?,
            s2.analyzer.solos.clone(),
        ))
    })
    .await??;
    // L'en-tête arrive quand ffmpeg a démarré (et que la source est là).
    let mut joined = None;
    for _ in 0..80 {
        if let Some(j) = viewer.0.channel.join() {
            joined = Some(j);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let Some((init, codecs, gen, rx)) = joined else {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "no picture yet".into()));
    };
    struct St {
        rx: tokio::sync::broadcast::Receiver<crate::media::fmp4::Frag>,
        init: Option<axum::body::Bytes>,
        gen: u64,
        synced: bool,
        _viewer: live::Viewer,
    }
    let start = St {
        rx,
        init: Some(init),
        gen,
        synced: false,
        _viewer: viewer,
    };
    let body = futures_util::stream::unfold(start, |mut st| async move {
        if let Some(i) = st.init.take() {
            return Some((Ok::<_, std::io::Error>(i), st));
        }
        loop {
            match tokio::time::timeout(Duration::from_secs(5), st.rx.recv()).await {
                Ok(Ok(f)) if f.gen != st.gen => return None,
                Ok(Ok(f)) => {
                    if !st.synced && !f.key {
                        continue;
                    }
                    st.synced = true;
                    return Some((Ok(f.data), st));
                }
                Ok(Err(RecvError::Lagged(_))) => st.synced = false,
                Ok(Err(RecvError::Closed)) | Err(_) => return None,
            }
        }
    });
    Ok((
        [
            (header::CONTENT_TYPE, "video/mp4".to_string()),
            (header::CACHE_CONTROL, "no-store".to_string()),
            (header::HeaderName::from_static("x-codecs"), codecs),
        ],
        axum::body::Body::from_stream(body),
    ))
}

/// Les canaux en solo d'une source (`solo=1,3`, vide : le mixage) : l'écoute change aussitôt.
async fn set_solo(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<StatusCode> {
    let solo: Vec<usize> = q
        .solo
        .split(',')
        .filter_map(|x| x.trim().parse().ok())
        .filter(|c| (1..=64).contains(c))
        .collect();
    s.analyzer
        .solos
        .lock()
        .unwrap()
        .insert(q.source.clone(), solo);
    Ok(StatusCode::NO_CONTENT)
}

/// Toutes les sources suivies d'un coup d'œil (la mosaïque) : format, niveaux, sonie, timecode,
/// calage, défauts en cours. Les sources sont analysées tant que la mosaïque les regarde.
async fn overview(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Keys>,
) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        let t = now_ms();
        let all = s2
            .core
            .sources()
            .map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
        let keys: Vec<&str> = q.keys.split(',').filter(|k| !k.is_empty()).collect();
        // Sans MXL, pas d'analyse : chaque tuile garde ce que le Core dit de sa source.
        let Some(mxl) = s2.mxl() else {
            let list: Vec<Value> = all
                .sources
                .iter()
                .filter(|src| keys.is_empty() || keys.contains(&src.key.as_str()))
                .take(64)
                .map(|src| {
                    let st = s2.core.status(&src.key).map(|v| (*v).clone()).unwrap_or(Value::Null);
                    let format = [&st["stream"]["format"], &st["receiver"]["format"]].into_iter().find(|f| f.is_string()).cloned().unwrap_or(Value::Null);
                    json!({ "source": src, "format": format, "picture": false, "levels": [], "timecode": st["timecode"], "alarms": [], "watched": false, "settling": st["settling"] == true, "disconnected": st["source"]["disconnected"] == true })
                })
                .collect();
            return Ok(json!({ "sources": list }));
        };
        let list: Vec<Value> = all
            .sources
            .iter()
            .filter(|src| keys.is_empty() || keys.contains(&src.key.as_str()))
            .take(64)
            .map(|src| {
                let session = s2.analyzer.session(src.clone(), mxl.clone(), s2.clone());
                let snap = session.snap.lock().unwrap().clone();
                let st = session.status.lock().unwrap().clone();
                let tc = st["timecode"]
                    .as_str()
                    .map(|t| json!(t))
                    .unwrap_or_else(|| snap["data"]["timecode"].clone());
                // Sans son du tout, « audio » est vide : pas de vumètres.
                let levels: Vec<Value> = snap["audio"]["levels"]
                    .as_array()
                    .map(|l| l.iter().map(|x| x["peak"].clone()).collect())
                    .unwrap_or_default();
                json!({
                    "source": src,
                    "format": snap["format"],
                    "picture": !snap["video"].is_null(),
                    "levels": levels,
                    "integrated": snap["audio"]["loudness"]["integrated"],
                    "timecode": tc,
                    "lipsync": snap["lipsync"]["offset"],
                    "alarms": session.history.lock().unwrap().active(t),
                    "watched": session.pinned.load(Ordering::Relaxed),
                    "settling": st["settling"] == true,
                    "disconnected": st["source"]["disconnected"] == true,
                })
            })
            .collect();
        Ok::<_, (StatusCode, String)>(json!({ "sources": list }))
    })
    .await??;
    Ok(Json(v))
}

/// Une source d'un coup d'œil, pour les widgets intégrables : format, niveaux (crête dBFS par
/// canal), sonie intégrée, timecode, image présente. Bloquant.
pub(crate) fn glance(s: &Arc<App>, key: &str) -> Result<Value, (StatusCode, String)> {
    let src = find(s, key)?;
    let session = s.analyzer.session(src.clone(), mxl(s)?, s.clone());
    let snap = session.snap.lock().unwrap().clone();
    let st = session.status.lock().unwrap().clone();
    let tc = st["timecode"]
        .as_str()
        .map(|t| json!(t))
        .unwrap_or_else(|| snap["data"]["timecode"].clone());
    let levels: Vec<Value> = snap["audio"]["levels"]
        .as_array()
        .map(|l| l.iter().map(|x| x["peak"].clone()).collect())
        .unwrap_or_default();
    Ok(json!({
        "source": src.key,
        "label": src.label,
        "format": snap["format"],
        "picture": !snap["video"].is_null(),
        "levels": levels,
        "integrated": snap["audio"]["loudness"]["integrated"],
        "timecode": tc,
        "alarms": session.history.lock().unwrap().active(now_ms()),
    }))
}

#[derive(Deserialize)]
struct Keys {
    /// Les sources de la mosaïque, séparées par des virgules ; vide : les 16 premières.
    #[serde(default)]
    keys: String,
}

async fn reset(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<StatusCode> {
    let s2 = s.clone();
    blocking(move || {
        let src = find(&s2, &q.source)?;
        s2.analyzer
            .session(src, mxl(&s2)?, s2.clone())
            .reset
            .store(true, Ordering::Relaxed);
        Ok::<_, (StatusCode, String)>(())
    })
    .await??;
    Ok(StatusCode::NO_CONTENT)
}

/// Une image de la source (JPEG) : la plus récente.
async fn preview(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<impl IntoResponse> {
    let s2 = s.clone();
    let jpeg = blocking(move || {
        let src = find(&s2, &q.source).map_err(|e| e.1)?;
        let flow = src.video.ok_or("no picture")?;
        let mxl = s2.mxl().ok_or("no MXL")?;
        let r = mxl.video_reader(flow_of(&flow))?;
        let v = r.video;
        let frame = r.latest(Duration::from_secs(1)).ok_or("no picture yet")?;
        crate::media::jpeg_v210(&frame, &v, q.w.unwrap_or(640).clamp(160, 1920))
    })
    .await?
    .map_err(|e: String| (StatusCode::NOT_FOUND, e))?;
    Ok((
        [
            (header::CONTENT_TYPE, "image/jpeg"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        jpeg,
    ))
}

#[cfg(test)]
mod tests {
    /// Le type d'un flux réseau, tiré de son état au Core.
    #[test]
    fn stream_types() {
        use super::{stream_type, Source};
        use serde_json::json;
        let plain = Source {
            kind: "stream".into(),
            ..Source::default()
        };
        let raw = Source {
            raw: Some("tcp://127.0.0.1:9".into()),
            ..plain.clone()
        };
        assert_eq!(stream_type(&plain, None), "TS");
        assert_eq!(stream_type(&raw, Some(&json!({ "stream": {} }))), "UDP");
        assert_eq!(
            stream_type(
                &plain,
                Some(&json!({ "stream": { "srt": { "rttMs": 2 } } }))
            ),
            "SRT"
        );
        assert_eq!(
            stream_type(&plain, Some(&json!({ "stream": { "reserveMs": 4000 } }))),
            "HLS"
        );
    }

    /// Une source sans son du tout (pas d'essence audio, ou vide) n'est pas une source muette :
    /// pas d'alarme du silence. Les pistes présentes mais muettes gardent la leur.
    #[test]
    fn a_source_without_sound_is_not_silent() {
        use super::{without_sound, Source, EMPTY_AFTER};
        use serde_json::{json, Value};
        use std::time::Duration;
        let src = |kind: &str, way: &str, video: bool, audio: bool| Source {
            key: "k".into(),
            kind: kind.into(),
            way: way.into(),
            video: video.then(|| "uuid:v".into()),
            audio: if audio {
                vec!["uuid:a".into()]
            } else {
                Vec::new()
            },
            ..Source::default()
        };
        let now = Some(Duration::from_millis(200));
        let long = Some(EMPTY_AFTER + Duration::from_secs(1));
        let none = Value::Null;
        // Un plugin en fill + key : pas de flux audio, rien d'écrit, ou que des zéros.
        let graphics = src("mxl", "app", true, true);
        assert!(without_sound(
            &src("mxl", "app", true, false),
            &none,
            false,
            None,
            None
        ));
        assert!(without_sound(&graphics, &none, false, None, None));
        assert!(without_sound(&graphics, &none, true, None, None));
        assert!(without_sound(&graphics, &none, true, long, None));
        assert!(without_sound(&graphics, &none, true, now, None));
        assert!(without_sound(&graphics, &none, true, now, long));
        // Un son, même faible : la source en a un (le silence se surveille).
        assert!(!without_sound(&graphics, &none, true, now, now));
        // Un son seul sans son est en panne.
        assert!(!without_sound(
            &src("audio", "app", false, true),
            &none,
            true,
            None,
            None
        ));
        assert!(!without_sound(
            &src("audio", "in", false, true),
            &none,
            false,
            None,
            None
        ));
        // Un flux réseau : ce que dit le Core.
        let ts = src("stream", "in", true, true);
        let stream = |audio: bool| json!({ "stream": { "frames": 250, "audio": audio } });
        assert!(without_sound(&ts, &stream(false), true, None, None));
        assert!(!without_sound(&ts, &stream(true), true, now, None));
        // Pas encore reçu : rien à dire.
        assert!(!without_sound(
            &ts,
            &json!({ "stream": { "frames": 0, "audio": false } }),
            false,
            None,
            None
        ));
        // Une source NDI sans canaux audio (l'image reçue).
        let ndi = src("ndi", "in", true, true);
        let rx = |ch: u64| json!({ "receiver": { "frames": 100, "channels": ch } });
        assert!(without_sound(&ndi, &rx(0), false, None, None));
        assert!(!without_sound(&ndi, &rx(2), true, now, None));
        // SDI, ST 2110 : les pistes sont là, muettes ou pas.
        for kind in ["sdi", "2110", "pattern"] {
            assert!(!without_sound(
                &src(kind, "in", true, true),
                &none,
                true,
                now,
                None
            ));
            assert!(!without_sound(
                &src(kind, "in", true, true),
                &none,
                true,
                long,
                long
            ));
        }
    }

    /// Les pertes du branchement sortent de l'affichage une fois la fenêtre passée ; un flux
    /// rouvert (compteurs revenus à zéro) repart sans compter à l'envers.
    #[test]
    fn losses_are_counted_over_the_last_minutes() {
        use super::{Recent, RECENT};
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let mut r = Recent::<4>::default();
        // Déjà 1805 paquets perdus au branchement quand on commence à regarder : pas comptés.
        assert_eq!(r.push(at(0), [1805, 0, 1805, 0]), [0; 4]);
        assert_eq!(r.push(at(1), [1805, 0, 1805, 0]), [0; 4]);
        // Une perte : là tant qu'elle est dans la fenêtre.
        assert_eq!(r.push(at(10), [1812, 2, 1810, 2]), [7, 2, 5, 2]);
        assert_eq!(
            r.push(at(10 + RECENT.as_secs() - 1), [1812, 2, 1810, 2]),
            [7, 2, 5, 2]
        );
        assert_eq!(
            r.push(at(10 + RECENT.as_secs() + 1), [1812, 2, 1810, 2]),
            [0; 4]
        );
        // Le flux rouvert : ses compteurs repartent de zéro.
        assert_eq!(r.push(at(400), [3, 0, 3, 0]), [0; 4]);
        assert_eq!(r.push(at(401), [4, 0, 4, 0]), [1, 0, 1, 0]);
        // La mémoire ne grossit pas : une lecture par seconde sur la fenêtre, pas plus.
        for s in 402..2000 {
            r.push(at(s), [4, 0, 4, 0]);
        }
        assert!(r.samples.len() <= RECENT.as_secs() as usize + 2);
    }

    use super::*;

    #[test]
    fn empty_pictures_are_looked_for_between_the_last_seen_and_the_head() {
        // Jamais regardé : la dernière image écrite.
        assert_eq!(pictures_to_check(None, 100, 1, 90), (Some((100, 100)), 0));
        // La tête n'a pas avancé : rien.
        assert_eq!(pictures_to_check(Some(100), 100, 1, 90), (None, 0));
        // Trois images de plus : regardées toutes les trois.
        assert_eq!(
            pictures_to_check(Some(100), 103, 1, 93),
            (Some((101, 103)), 0)
        );
        // La sonde arrêtée plus longtemps que l'anneau : ce qui en est sorti est compté à part.
        assert_eq!(
            pictures_to_check(Some(100), 130, 1, 120),
            (Some((120, 130)), 19)
        );
        // Entrelacé : par images (grains pairs), la dernière entière.
        assert_eq!(
            pictures_to_check(Some(100), 105, 2, 90),
            (Some((102, 104)), 0)
        );
        assert_eq!(pictures_to_check(Some(100), 102, 2, 90), (None, 0));
        // Le flux reparti plus bas (recréé) : on repart de sa tête.
        assert_eq!(
            pictures_to_check(Some(5_000), 40, 1, 30),
            (Some((40, 40)), 0)
        );
    }

    #[test]
    fn counters_give_the_losses_of_each_second() {
        let mut p = None;
        assert_eq!(delta(&mut p, Some(40)), 0);
        assert_eq!(delta(&mut p, Some(55)), 15);
        // Reparti de zéro (le flux rouvert) : rien de compté, on repart de là.
        assert_eq!(delta(&mut p, Some(3)), 0);
        assert_eq!(delta(&mut p, Some(5)), 2);
        assert_eq!(delta(&mut p, None), 0);
        assert_eq!(delta(&mut p, Some(9)), 0);
    }

    #[test]
    fn a_leg_is_faulty_when_it_misses_packets_or_gets_none() {
        assert_eq!(faulty_legs([0, 0], [900, 900]), [false, false]);
        assert_eq!(faulty_legs([0, 12], [900, 888]), [false, true]);
        // Rien sur le bleu quand le rouge reçoit : le bleu est en défaut.
        assert_eq!(faulty_legs([0, 0], [900, 0]), [false, true]);
        // Rien nulle part : pas un réseau plus que l'autre (le flux est coupé, une autre alarme).
        assert_eq!(faulty_legs([0, 0], [0, 0]), [false, false]);
    }

    /// Une source qui n'est pas en IP (mire, SDI, NDI…) n'a pas de bloc `ip` : les pertes récentes
    /// ne lui en créent pas (l'interface la prendrait pour un flux ST 2110 et planterait).
    #[test]
    fn recent_losses_leave_other_sources_alone() {
        let at = std::time::Instant::now();
        let mut st = json!({ "frames": [] });
        note_recent(&mut st, &mut [], at);
        assert!(st.get("ip").is_none(), "{st}");
        let mut st = json!({ "ip": null });
        note_recent(&mut st, &mut [], at);
        assert!(st["ip"].is_null(), "{st}");
        // Une source IP : la fenêtre et les pertes de chaque flux.
        let mut st = json!({ "ip": { "flows": [{ "id": "v", "io": { "lost": 3, "unrecovered": 0, "legs": [] } }] } });
        let mut ips = [IpTrack {
            id: "v".into(),
            name: "v".into(),
            lost: None,
            unrecovered: None,
            legs_lost: [None; 2],
            legs_in: [None; 2],
            recent: Recent::default(),
        }];
        note_recent(&mut st, &mut ips, at);
        assert_eq!(st["ip"]["recentS"], json!(RECENT.as_secs()));
        assert!(st["ip"]["flows"][0]["io"]["recent"].is_object(), "{st}");
    }

    /// En 2022-7, les paquets qui manquent sur un réseau et que l'autre apporte ne sont pas des
    /// pertes (le Core n'en signale pas) ; un réseau qui ne reçoit rien non plus.
    #[test]
    fn only_packets_lost_on_both_networks_count() {
        let both =
            json!({ "legs": [{ "packets": 9000, "lost": 0 }, { "packets": 0, "lost": 9000 }] });
        assert_eq!(lost_in(&both, 9000, 0), 0);
        assert_eq!(lost_in(&both, 9000, 3), 3);
        let one = json!({ "legs": [{ "packets": 9000, "lost": 4 }] });
        assert_eq!(lost_in(&one, 4, 0), 4);
        assert_eq!(lost_in(&one, 4, 6), 6);
    }

    #[test]
    fn channel_lists() {
        assert_eq!(channels_of("1-2"), [0, 1]);
        assert_eq!(channels_of("3"), [2]);
        assert_eq!(channels_of("1-6"), [0, 1, 2, 3, 4, 5]);
        assert_eq!(channels_of("1,4"), [0, 3]);
        assert!(channels_of("x").is_empty() && channels_of("0").is_empty());
    }

    #[test]
    fn the_mix_follows_the_solos() {
        let f = [0.1, 0.2, 0.3, 0.4];
        let (l, r) = listen_mix(&f, &[]);
        let g = 1.0 / 2f32.sqrt();
        assert!((l - 0.4 * g).abs() < 1e-6 && (r - 0.6 * g).abs() < 1e-6);
        assert_eq!(listen_mix(&f, &[2]), (0.3, 0.3));
        let (l, r) = listen_mix(&f, &[0, 3]);
        assert!((l - 0.1).abs() < 1e-6 && (r - 0.4).abs() < 1e-6);
        assert_eq!(listen_mix(&f, &[9]), (0.0, 0.0));
    }
}
