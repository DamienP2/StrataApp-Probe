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
pub mod health;
pub mod history;
mod lip;
pub mod live;
mod origin;
pub(crate) mod path;
pub mod ts;
pub mod video;

use health::{Flowing, Ledger};
use history::History;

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
use crate::{
    blocking,
    user::{self, User},
    ApiResult, App,
};

// ---------- Les sessions ----------

struct Session {
    source: Source,
    stop: AtomicBool,
    seen: Mutex<Instant>,
    snap: Mutex<Value>,
    reset: AtomicBool,
    /// Les compteurs viennent d'être remis à zéro : leurs alarmes tenues tombent.
    zeroed: AtomicBool,
    /// Les canaux de la sonie demandés (0 = le premier) ; None : 1-2 (ou 1).
    group: Mutex<Option<Vec<usize>>>,
    /// Les sous-titres lus dans ses données.
    cc: Mutex<crate::cc::Captions>,
    done: AtomicBool,
    memory: Arc<Memory>,
    /// Rien à juger : en veille, coupée, débranchée, réception qui part.
    idle: AtomicBool,
    /// Surveillée en continu : pas d'arrêt faute de regard.
    pinned: AtomicBool,
    /// Les niveaux des dernières secondes, par tranches de 20 ms datées (vumètres calés sur le son
    /// que joue le navigateur).
    frames: Mutex<VecDeque<audio::LevelFrame>>,
    /// Le dernier état donné par le Core (réception, PTP, flux réseau, timecode).
    status: Mutex<Arc<Value>>,
    /// Le transport d'un flux réseau (MPEG-TS lu sur le relais du Core), chaque seconde.
    ts: Mutex<Value>,
    /// Le son tel quel, pour les instruments dessinés par la page.
    tap: Mutex<Tap>,
    /// La dernière mesure du calage (AV Sync) : l'éclair, les écarts, la forme du son.
    lip: Mutex<Option<(Instant, Value)>>,
}

/// Ce qui reste d'une source quand son analyse s'arrête faute de regard : ses courbes, son journal
/// et ses compteurs, retrouvés à la reprise.
#[derive(Default)]
pub struct Memory {
    pub history: Mutex<History>,
    pub ledger: Mutex<Ledger>,
}

/// Les sources gardées en mémoire (moins de 1 Mo chacune), et combien de temps.
const KEPT_SOURCES: usize = 64;
const KEPT_FOR: Duration = Duration::from_secs(86_400);

#[derive(Default)]
struct Memories(HashMap<String, (Instant, Arc<Memory>)>);

impl Memories {
    fn of(&mut self, key: &str, at: Instant) -> Arc<Memory> {
        // Une source encore analysée (ou lue) n'est jamais oubliée.
        let free = |m: &Arc<Memory>| Arc::strong_count(m) == 1;
        self.0.retain(|k, (t, m)| {
            k == key || !free(m) || at.saturating_duration_since(*t) < KEPT_FOR
        });
        while self.0.len() >= KEPT_SOURCES && !self.0.contains_key(key) {
            let oldest = self.0.iter().filter(|(_, (_, m))| free(m));
            let Some(k) = oldest.min_by_key(|(_, (t, _))| *t).map(|(k, _)| k.clone()) else {
                break;
            };
            self.0.remove(&k);
        }
        let e = self
            .0
            .entry(key.to_string())
            .or_insert_with(|| (at, Arc::default()));
        e.0 = at;
        e.1.clone()
    }
}

/// Les tranches de niveaux gardées (6 s).
const KEPT_FRAMES: usize = 300;

#[derive(Default)]
pub struct Analyzer {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    memories: Mutex<Memories>,
    /// L'image et le son en temps réel (MP4 fragmenté pour le navigateur).
    pub monitors: live::Monitors,
    /// Les canaux en solo de chaque source (le reste : le mixage).
    pub solos: live::Solos,
}

/// Le texte d'une alarme pour le Core (et quand elle est finie).
fn alarm_text(code: &str, label: &str) -> (String, String) {
    let what = match code {
        "noPicture" => "pas d'image",
        "noSound" => "pas de son",
        "missing" => "images manquantes",
        "resent" => "paquets SRT redemandés",
        "dataDown" => "données ST 2110 absentes",
        "flowDown" => "flux ST 2110 absent",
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

/// Les alarmes des sources surveillées (réglage `alarms`) déclarées au Core, et retirées quand elles
/// sont finies. Ces sources, et elles seules, sont analysées en continu (réveillées au besoin).
/// `sent` : les alarmes déclarées ; `ours` : les sources mises en analyse continue ici.
pub fn alert_round(app: &Arc<App>, sent: &mut HashMap<String, String>, ours: &mut Vec<String>) {
    let set = app.settings();
    let mut want: HashMap<String, (String, String)> = HashMap::new();
    let mut keep: Vec<String> = Vec::new();
    if set.core_alerts {
        if let (Some(mxl), Ok(list)) = (app.mxl(), app.core.sources()) {
            let t = now_ms();
            // Une source coupée dans le Core, ou débranchée par NMOS, n'est pas en défaut.
            for src in list
                .sources
                .iter()
                .filter(|s| set.alarms.contains(&s.key) && !list.closed(&s.key))
            {
                let key = &src.key;
                let session = app.analyzer.session(src.clone(), mxl.clone(), app.clone());
                session.pinned.store(true, Ordering::Relaxed);
                keep.push(key.clone());
                // La clé d'une alarme au Core : 64 caractères au plus.
                let short = strata_mxl::flow_id(key).simple().to_string();
                // Rien à dire d'une source en veille ou qui démarre.
                if session.idle.load(Ordering::Relaxed) {
                    continue;
                }
                for a in session.memory.history.lock().unwrap().active(t) {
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
    /// Les courbes, le journal et les compteurs d'une source.
    pub fn memory(&self, key: &str) -> Arc<Memory> {
        self.memories.lock().unwrap().of(key, Instant::now())
    }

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
            zeroed: AtomicBool::new(false),
            group: Mutex::new(None),
            cc: Default::default(),
            tap: Default::default(),
            lip: Default::default(),
            done: AtomicBool::new(false),
            memory: self.memory(&src.key),
            idle: AtomicBool::new(true),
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
                        s3.memory.history.lock().unwrap().event(
                            now_ms(),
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
                // L'image d'un seul chemin : reçue ici, tant que la session vit.
                let _path = path::Reception::start(&s2.source, mxl.clone(), app.clone());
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

/// Une image ST 2110 dont aucun flux de son n'est envoyé (`absent` : ceux qui n'ont rien reçu).
fn no_audio_essence(src: &Source, status: &Value, absent: &[String]) -> bool {
    let mut sound = status["ip"]["flows"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|f| crate::instrument::essence(f) == "audio")
        .peekable();
    src.video.is_some()
        && sound.peek().is_some()
        && sound.all(|f| {
            f["id"]
                .as_str()
                .is_some_and(|id| absent.iter().any(|a| a == id))
        })
}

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

/// Une perte reste en alarme ce temps après la dernière vue : des paquets perdus de loin en loin
/// font une alarme qui dure, pas une qui va et vient chaque seconde.
const HOLD: Duration = Duration::from_secs(10);

/// Une réception qui part a ce temps pour donner sa première image ou son premier son.
const STARTING: Duration = Duration::from_secs(20);

/// Vu il y a moins de `HOLD`.
fn held(at: Option<Instant>) -> bool {
    at.is_some_and(|x| x.elapsed() < HOLD)
}

/// La source n'est pas à juger : coupée, débranchée, en veille, une appli qui n'écrit rien (un
/// player au noir), ou une réception qui part. `flowing` : quelque chose s'écrit en ce moment ;
/// `received` : quelque chose a déjà été reçu depuis le début de l'analyse.
fn inactive(
    src: &Source,
    now: Option<&crate::core::Now>,
    status: &Value,
    flowing: bool,
    received: bool,
    since: Duration,
) -> bool {
    if now.is_some_and(|n| n.closed())
        || status["source"]["disconnected"] == true
        || (src.way == "app" && !flowing)
    {
        return true;
    }
    let state = now.map_or("", |n| n.state.as_str());
    let starting = matches!(state, "warming" | "standby") || status["settling"] == true;
    !flowing
        && ((state == "standby" && !received)
            || (!received && since < if starting { STARTING } else { WARM }))
}

/// Laisse aux lecteurs le temps de s'ouvrir avant de crier à l'absence.
const WARM: Duration = Duration::from_secs(5);

/// Les images de l'écrivain regardées une à une derrière la tête.
#[derive(Default)]
struct Pictures {
    seen: Option<u64>,
    looked: Option<Instant>,
}

impl Pictures {
    /// Une nouvelle tête : (images manquantes, images que Probe n'a pas pu regarder à temps).
    /// `resumed` : le flux d'une appli reprend après un arrêt voulu, le vide n'est pas un trou.
    fn look(
        &mut self,
        at: Instant,
        head: u64,
        r: &strata_mxl::VideoReader,
        resumed: bool,
    ) -> (u64, u64) {
        if resumed {
            self.seen = None;
        }
        let before = self.looked.replace(at);
        let (next, empty, missed) = empty_pictures(self.seen, head, r);
        self.seen = next;
        // Sorties de l'anneau avant d'être regardées. Probe avait regardé il y a moins longtemps
        // que l'anneau ne dure : c'est l'écrivain qui a sauté, pas la sonde qui était en retard.
        let (num, den) = r.grain_rate();
        let ring = Duration::from_secs_f64(r.ring_grains() as f64 * den as f64 / num as f64);
        let probe_late = before.is_none_or(|b| at.duration_since(b) >= ring / 2);
        if probe_late {
            (empty, missed)
        } else {
            (empty + missed, 0)
        }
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
        .collect::<Vec<u64>>();
    // Un grain écrasé pendant qu'on le regardait se lit comme un vide : sorti de l'anneau depuis,
    // on ne sait pas ce qu'il portait.
    let floor = r.head().and_then(|h| r.oldest(h)).unwrap_or(0);
    let (gone, empty): (Vec<u64>, Vec<u64>) = empty.into_iter().partition(|i| *i < floor);
    (Some(top), empty.len() as u64, missed + gone.len() as u64)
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

/// Un flux réseau qui perd son son : qui l'a perdu, la source ou le Core (écouté à côté).
fn trace_sound(s: &Session, code: &'static str, t: i64) {
    let src = &s.source;
    let Some(addr) = src.raw.clone().or_else(|| src.relay.clone()) else {
        return;
    };
    if src.kind != "stream" {
        return;
    }
    let memory = s.memory.clone();
    let _ = std::thread::Builder::new()
        .name("sound-origin".into())
        .spawn(move || {
            if let Some(from) = origin::listen(&addr) {
                memory.history.lock().unwrap().origin(code, t, from);
            }
        });
}

fn run(s: &Session, mxl: &Mxl, app: &App) {
    let src = &s.source;
    let mut sec = Second::default();
    let mut sampled = Instant::now();
    let mut last_format: Option<String> = None;
    let started = Instant::now();
    let mut counters = health::Reader::default();
    let video_flow = src
        .video
        .as_deref()
        .and_then(|n| n.strip_prefix("2110/"))
        .map(str::to_string);
    {
        let mut h = s.memory.history.lock().unwrap();
        h.resume();
        if h.last.is_none() {
            h.event(now_ms(), "started", json!({ "source": src.label }));
        }
    }
    let vid = src.video.as_deref().map(flow_of);
    let aids: Vec<strata_mxl::Uuid> = src.audio.iter().map(|a| flow_of(a)).collect();
    let did = src.data.as_deref().map(flow_of);
    let mut vr: Option<strata_mxl::VideoReader> = None;
    let mut ars: Vec<Option<strata_mxl::AudioReader>> = aids.iter().map(|_| None).collect();
    let mut dr: Option<strata_mxl::DataReader> = None;
    // Les programmes multicanaux (5.1, 7.1), à côté de la mesure choisie.
    let mut programmes: Vec<audio::Programme> = Vec::new();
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
    let mut pictures = Pictures::default();
    // La continuité de l'image et du son (de chaque flux audio), jugée sur ce qui s'écrit.
    let mut image = Flowing::new(started);
    let mut sounds: Vec<Flowing> = aids.iter().map(|_| Flowing::new(started)).collect();
    let mut holes: VecDeque<(Instant, u64)> = VecDeque::new();
    let (mut starved_seen, mut starved): (Option<Instant>, u64) = (None, 0);
    // Depuis quand la source devrait donner quelque chose.
    let mut expected = started;
    let mut flashes: VecDeque<u64> = VecDeque::new();
    // Le son gardé tant qu'une mire éclaire, et la durée du dernier éclair.
    let mut around = lip::Around::default();
    let mut lit_at: Option<Instant> = None;
    let (mut lit_from, mut lit_ms): (Option<u64>, Option<f64>) = (None, None);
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
    let mut dark = false;
    let mut black_from: Option<Instant> = None;
    let mut silent_from: Option<Instant> = None;
    let mut loud_from: Option<Instant> = None;
    // Les pertes vues pour la dernière fois : sur chaque réseau 2022-7 (manquants), pour de bon
    // (perdus), dans le transport (TR 101 290).
    let mut leg_seen: [Option<Instant>; 2] = [None; 2];
    let mut lost_seen: Option<Instant> = None;
    let mut resent_seen: Option<Instant> = None;
    let mut ts_seen: Option<Instant> = None;
    // Les flux que le Core dit arrêtés, deux lectures de suite (il le dit au moindre à-coup).
    let mut down_before: Vec<String> = Vec::new();
    let mut opened = checked;
    let (mut tc, mut captions, mut afd, mut scte): (
        Option<String>,
        Option<Instant>,
        Option<u8>,
        Option<String>,
    ) = (None, None, None, None);
    // Le dernier timecode reçu : il s'efface quand la source n'en envoie plus.
    let mut tc_at = Instant::now();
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
                s.memory.ledger.lock().unwrap().read(checked, &st);
                *s.status.lock().unwrap() = st;
            }
        }
        // Les lecteurs, revus chaque seconde ; plus souvent quand un flux semble arrêté : recréé par
        // son écrivain, l'ancien lecteur n'en voit plus rien, ce n'est pas une coupure.
        let quiet = Duration::from_millis(150);
        let seek = image.ever && image.still(Instant::now()) >= quiet
            || sounds
                .iter()
                .any(|f| f.ever && f.still(Instant::now()) >= quiet);
        if opened.elapsed() >= Duration::from_millis(if seek { 100 } else { 1000 }) {
            opened = Instant::now();
            if let Some(id) = vid {
                if !mxl.is_active(id) {
                    vr = None;
                } else if vr.as_ref().is_none_or(|r| mxl.stale(id, r.stamp)) {
                    drop(vr.take());
                    vr = mxl.video_reader(id).ok();
                    pictures.seen = None;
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
                programmes.clear();
                pos = None;
            } else if meter.as_ref().is_none_or(|m| m.channels != total) {
                meter = Some(audio::Meter::new(
                    total,
                    // Six canaux : un 5.1, mesuré en entier.
                    match total {
                        6 => (0..6).collect(),
                        1 => vec![0],
                        _ => vec![0, 1],
                    },
                ));
                programmes = audio::Programme::list(total);
            }
        }
        if let (Some(m), Some(g)) = (meter.as_mut(), s.group.lock().unwrap().clone()) {
            let g: Vec<usize> = g.into_iter().filter(|c| *c < m.channels).collect();
            if !g.is_empty() && g != m.group() {
                m.set_group(g);
            }
        }
        if s.zeroed.swap(false, Ordering::Relaxed) {
            (lost_seen, resent_seen, ts_seen, starved_seen) = (None, None, None, None);
            leg_seen = [None; 2];
            holes.clear();
        }
        if s.reset.swap(false, Ordering::Relaxed) {
            if let Some(m) = meter.as_mut() {
                m.reset();
            }
            programmes.iter_mut().for_each(|p| p.meter.reset());
            lip.clear();
            per_channel.iter_mut().for_each(|o| *o = None);
        }
        image.look(Instant::now(), vr.as_ref().and_then(|r| r.head()));
        for (f, r) in sounds.iter_mut().zip(&ars) {
            f.look(Instant::now(), r.as_ref().and_then(|r| r.written()));
        }
        // L'image : l'éclair de la mire de calage à chaque image, les scopes 5 fois par seconde.
        if let Some(r) = vr.as_ref() {
            let v = r.video;
            let period = Duration::from_secs_f64(v.rate.1.max(1) as f64 / v.rate.0.max(1) as f64);
            let head = r.head();
            if let Some(h) = head.filter(|_| head != last_head) {
                let at = Instant::now();
                let resumed = src.way == "app" && s.idle.load(Ordering::Relaxed);
                let (empty, unseen) = pictures.look(at, h, r, resumed);
                if empty + unseen > 0 {
                    let mut l = s.memory.ledger.lock().unwrap();
                    l.add(at, "pictures", empty);
                    l.add(at, "unseen", unseen);
                }
                if empty > 0 {
                    holes.push_back((at, empty));
                }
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
                            lit_at = Some(Instant::now());
                            lit_from = Some(at);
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
                    if was_flash && !flash {
                        lit_ms = r
                            .last_frame_audio_index()
                            .zip(lit_from.take())
                            .map(|(end, from)| end.saturating_sub(from) as f64 / 48.0);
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
            // Le plus en retard des flux qui avancent : un flux arrêté n'arrête pas les autres (il se
            // lit comme du silence).
            let heads: Vec<u64> = readers.iter().filter_map(|r| r.written()).collect();
            let top = heads.iter().max().copied().unwrap_or(0);
            let written = heads.into_iter().filter(|h| top - h <= 19_200).min();
            if let Some(w) = written {
                let p = *pos.get_or_insert(w.saturating_sub(4_800));
                // Plus de 400 ms de retard (l'anneau en garde 500) : on repart 100 ms derrière
                // ce qui est écrit ; le son sauté n'est pas mesuré.
                let p = if w.saturating_sub(p) > 19_200 {
                    // Le retard de la lecture de Probe, pas un trou du flux.
                    s.memory
                        .ledger
                        .lock()
                        .unwrap()
                        .add(Instant::now(), "jumps", 1);
                    w.saturating_sub(4_800)
                } else {
                    p
                };
                let n = (w + 1).saturating_sub(p).min(2_400) as usize;
                if n >= 240 {
                    let total = m.channels;
                    let mut chunk = vec![0f32; n * total];
                    let mut ok = false;
                    let mut base = 0;
                    for r in &readers {
                        if !r.read_at(p, n, &mut buf) {
                            base += r.channels;
                            continue;
                        }
                        ok = true;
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
                        s.tap.lock().unwrap().push(&chunk, m.channels());
                        programmes.iter_mut().for_each(|p| p.push(&chunk));
                        framer.push(p, &chunk, total, &mut |f| {
                            let mut q = s.frames.lock().unwrap();
                            q.push_back(f);
                            while q.len() > KEPT_FRAMES {
                                q.pop_front();
                            }
                        });
                        if lit_at.is_some_and(|t| t.elapsed() < Duration::from_secs(5)) {
                            around.push(p, &chunk, total);
                        } else {
                            around.clear();
                        }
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
            if lip_seen.is_some() {
                *s.lip.lock().unwrap() = Some((
                    Instant::now(),
                    json!({
                        "id": at,
                        "channels": per_channel,
                        "flashMs": lit_ms,
                        "from": -(lip::BEFORE_MS as i64),
                        "to": lip::AFTER_MS,
                        "shape": around.shape(at),
                    }),
                ));
            }
        }
        while flashes.len() > 8 {
            flashes.pop_front();
        }
        // Les données (2110-40) : timecode, sous-titres, AFD, SCTE-104.
        if tc_at.elapsed() > Duration::from_secs(3) {
            tc = None;
        }
        if let Some(d) = dr.as_mut() {
            for _ in 0..128 {
                let Some((packets, _)) = d.next_grain() else {
                    break;
                };
                for p in &packets {
                    match (p.did, p.sdid) {
                        (0x60, 0x60) => {
                            if let Some((h, mi, se, fr, df)) = strata_mxl::anc::atc_timecode(p) {
                                tc_at = Instant::now();
                                tc = Some(format!(
                                    "{h:02}:{mi:02}:{se:02}{}{fr:02}",
                                    if df { ';' } else { ':' }
                                ));
                            }
                        }
                        (0x61, 0x01) | (0x61, 0x02) | (0x43, 0x02) => {
                            captions = Some(Instant::now());
                            s.cc.lock().unwrap().push(
                                p.did,
                                p.sdid,
                                &p.udw,
                                tc.as_deref().unwrap_or_default(),
                            );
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
                programmes.iter_mut().for_each(|p| p.take());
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
                "audio": meter.as_ref().filter(|_| !soundless).map(|m| json!({
                    "levels": levels,
                    "loudness": m.loudness(),
                    "phase": m.phase,
                    "programmes": programmes.iter().map(|p| json!({ "first": p.first, "loudness": p.meter.loudness(), "phases": p.phases })).collect::<Vec<_>>(),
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
                    "ccText": if captions.is_some_and(|t| t.elapsed() < Duration::from_secs(5)) { s.cc.lock().unwrap().text() } else { Vec::new() },
                    "cc": s.cc.lock().unwrap().screens(),
                    "afd": afd,
                    "scte104": scte,
                },
            });
            *s.snap.lock().unwrap() = snap;
        }
        // L'historique et le journal, chaque seconde.
        if sampled.elapsed() >= Duration::from_secs(1) {
            sampled = Instant::now();
            let at = sampled;
            let t = now_ms();
            let status = s.status.lock().unwrap().clone();
            let ts = s.ts.lock().unwrap().clone();
            // Le flux d'origine seul dit l'état du transport (le relais du Core le refait).
            let original = ts["original"] == true;
            let (step, absent) = {
                let mut l = s.memory.ledger.lock().unwrap();
                if original {
                    l.read_ts(at, &ts);
                }
                // Le son et les données que l'émetteur n'envoie pas.
                let absent: Vec<String> = status["ip"]["flows"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|f| l.absent(f))
                    .filter_map(|f| f["id"].as_str().map(String::from))
                    .collect();
                (counters.second(&l, &status), absent)
            };
            let list = app.core.sources().ok();
            let now = list.as_ref().and_then(|l| l.now.get(&src.key));
            let set = app.settings();
            // Ce qui s'écrit, quel qu'en soit le contenu.
            let (cut, sound_cuts) = (
                image.take_cut(at),
                sounds
                    .iter_mut()
                    .map(|f| f.take_cut(at))
                    .collect::<Vec<_>>(),
            );
            let going = |f: &Flowing, open: bool| open && f.ever && !f.stopped(at);
            let image_on = going(&image, vr.is_some());
            let flowing = image_on || sounds.iter().zip(&ars).any(|(f, r)| going(f, r.is_some()));
            let received = image.ever || sounds.iter().any(|f| f.ever);
            let since = at.saturating_duration_since(expected);
            let idle = inactive(src, now, &status, flowing, received, since);
            s.idle.store(idle, Ordering::Relaxed);
            if idle {
                holes.clear();
                starved_seen = None;
                if src.way != "app" && !flowing {
                    // Elle repartira de rien.
                    if received || now.is_some_and(|n| n.closed()) {
                        expected = at;
                    }
                    image.ever = false;
                    sounds.iter_mut().for_each(|f| f.ever = false);
                }
            }
            let warm = since >= WARM;
            // Un flux attendu : déjà reçu, ou qui aurait dû arriver.
            let due = |f: &Flowing| f.ever || (src.way != "app" && warm);
            // Une appli arrête son image et son son l'un après l'autre : un seul des deux qui reste
            // arrêté est une coupure, pas l'instant entre les deux.
            let broken = |f: &Flowing, cut: bool| {
                due(f)
                    && if src.way == "app" {
                        f.still(at) >= Duration::from_secs(2)
                    } else {
                        cut
                    }
            };
            let mut state = 0u32;
            let mut values: Vec<(&'static str, Option<f32>)> = Vec::new();
            let mut h = s.memory.history.lock().unwrap();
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
                    h.event(t, "format", json!({ "from": last_format, "to": f }));
                }
                last_format = Some(f.clone());
            }
            if src.video.is_some() {
                let none = !idle && broken(&image, cut);
                h.watch(t, none, "noPicture", "noPictureEnd", json!({}));
                // Les images que l'écrivain a sautées. L'horloge d'une source qui n'est pas celle du
                // serveur en fait sauter une de loin en loin : une seule n'est pas un trou.
                while holes.front().is_some_and(|(x, _)| x.elapsed() >= HOLD) {
                    holes.pop_front();
                }
                let n: u64 = holes.iter().map(|(_, n)| n).sum();
                let locked = matches!(src.kind.as_str(), "2110" | "mxl" | "pattern");
                if step.starved() && !idle {
                    starved_seen = Some(at);
                    starved = step.repeated;
                }
                let gap = n >= if locked { 1 } else { 2 };
                let missing = !idle && (gap || held(starved_seen));
                let args = json!({ "n": if gap { n } else { starved } });
                h.watch(t, missing, "missing", "missingEnd", args.clone());
                h.refresh("missing", args);
                // Ce que montre l'image : des informations.
                // Une seconde sans image lue ne change rien à ce que montrait la dernière.
                dark = scopes.as_ref().map_or(dark, |v| v.black) && !none;
                let black_now = dark;
                let black = lasted(&mut black_from, black_now, set.black_s);
                let frozen = !black_now
                    && !none
                    && still_since
                        .is_some_and(|t| t.elapsed() >= Duration::from_secs(set.frozen_s as u64));
                let gamut = scopes.as_ref().map_or(0.0, |v| v.gamut);
                h.watch(t, black, "black", "blackEnd", json!({}));
                h.watch(t, frozen, "frozen", "frozenEnd", json!({}));
                h.watch(
                    t,
                    gamut > 1.0,
                    "gamut",
                    "gamutEnd",
                    json!({ "pct": (gamut * 10.0).round() / 10.0 }),
                );
                state |= if none || missing {
                    history::NO_PICTURE
                } else {
                    0
                } | if black { history::BLACK } else { 0 }
                    | if frozen { history::FROZEN } else { 0 };
                values.push(("luma", scopes.as_ref().map(|v| v.luma)));
            }
            if !src.audio.is_empty() {
                // Une appli dont le son s'arrête alors que son image continue : une coupure, pas une
                // source sans son.
                let halved = src.way == "app"
                    && image_on
                    && heard_at.is_some()
                    && sounds
                        .iter()
                        .zip(&ars)
                        .any(|(f, r)| r.is_some() && f.ever && f.stopped(at));
                soundless = !halved
                    && (no_audio_essence(src, &status, &absent)
                        || without_sound(
                            src,
                            &status,
                            meter.is_some(),
                            read_at.map(|t| t.elapsed()),
                            heard_at.map(|t| t.elapsed()),
                        ));
                let none = !idle
                    && !soundless
                    && sounds
                        .iter()
                        .zip(&sound_cuts)
                        .any(|(f, cut)| broken(f, *cut));
                h.watch(t, none, "noSound", "noSoundEnd", json!({}));
                if h.since("noSound") == Some(t) {
                    trace_sound(s, "noSound", t);
                }
                // Ce qu'on entend : des informations.
                let silent: Vec<usize> = sec
                    .silent
                    .iter()
                    .enumerate()
                    .filter(|(_, x)| **x)
                    .map(|(i, _)| i + 1)
                    .collect();
                // Le silence du programme : tous les canaux muets.
                let all_silent =
                    !soundless && !sec.silent.is_empty() && silent.len() == sec.silent.len();
                let silent_long = lasted(&mut silent_from, all_silent, set.silence_s);
                h.watch(
                    t,
                    silent_long,
                    "silence",
                    "silenceEnd",
                    json!({ "channels": silent }),
                );
                if h.since("silence") == Some(t) {
                    trace_sound(s, "silence", t);
                }
                let clip = sec.clip && !soundless;
                h.watch(t, clip, "clip", "clipEnd", json!({}));
                state |= if none { history::NO_SOUND } else { 0 }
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
                    "lipsync",
                    "lipsyncEnd",
                    json!({ "ms": off.map(|o| (o * 10.0).round() / 10.0) }),
                );
                state |= if out { history::LIP } else { 0 };
                values.push(("lip", off.map(|o| o as f32)));
            }
            // Le transport : ce qui a manqué pour de bon, et ce qui a été rattrapé.
            let empty = Vec::new();
            let flows = status["ip"]["flows"].as_array().unwrap_or(&empty);
            let is_ip = !flows.is_empty();
            for (flow, n) in &step.unrecovered {
                h.event(t, "unrecovered", json!({ "flow": flow, "n": n }));
            }
            let mut down: Vec<String> = Vec::new();
            let mut data_down: Vec<String> = Vec::new();
            if is_ip {
                // En 2022-7, le débit de chaque réseau (Mb/s).
                let mut leg_mbps: [Option<f64>; 2] = [None; 2];
                let mut mbps: Option<f64> = None;
                let mut dual = false;
                for f in flows.iter().filter(|f| f["io"].is_object()) {
                    let io = &f["io"];
                    let missing = f["id"]
                        .as_str()
                        .is_some_and(|id| absent.iter().any(|a| a == id));
                    if io["state"] != "running" && !missing {
                        let name = f["name"].as_str().unwrap_or("").to_string();
                        if crate::instrument::essence(f) == "anc" {
                            data_down.push(name);
                        } else {
                            down.push(name);
                        }
                    }
                    if let Some(m) = io["mbps"].as_f64() {
                        *mbps.get_or_insert(0.0) += m;
                    }
                    if health::redundant(io) {
                        dual = true;
                        for (i, sum) in leg_mbps.iter_mut().enumerate() {
                            if let Some(m) = io["legs"][i]["mbps"].as_f64() {
                                *sum.get_or_insert(0.0) += m;
                            }
                        }
                    }
                    if f["id"].as_str() == video_flow.as_deref()
                        || (video_flow.is_none() && values.iter().all(|(k, _)| *k != "late"))
                    {
                        values.push((
                            "late",
                            io["rtpLateUs"].as_f64().map(|x| (x / 1000.0) as f32),
                        ));
                    }
                }
                // L'horloge : montrée à part, elle ne dit rien de l'arrivée du flux.
                let ptp = &status["ptp"];
                let locked = ptp["locked"].as_bool().unwrap_or(false);
                if warm {
                    h.watch(
                        t,
                        !locked,
                        "ptpUnlocked",
                        "ptpUnlockedEnd",
                        json!({ "state": ptp["portState"] }),
                    );
                }
                for (seen, bad) in leg_seen.iter_mut().zip(step.faulty) {
                    if bad {
                        *seen = Some(at);
                    }
                }
                state |= if step.faulty.contains(&true) {
                    history::LOSS
                } else {
                    0
                } | if !locked { history::PTP } else { 0 };
                values.push(("loss", Some(step.lost() as f32)));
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
                        values.push((l, Some(step.missing[i] as f32)));
                    }
                }
            }
            // Un flux réseau : le lien SRT (débit, aller-retour, paquets redemandés et jetés), le
            // transport (débit, erreurs TR 101 290 de priorité 1).
            if src.kind == "stream" {
                let srt = &status["stream"]["srt"];
                let f = |v: &Value| v.as_f64().map(|x| x as f32);
                if srt.is_object() {
                    values.push(("mbps", f(&srt["rateMbps"])));
                    values.push(("rtt", f(&srt["rttMs"])));
                    values.push(("missing", Some((step.resent + step.dropped) as f32)));
                    values.push(("loss", Some(step.dropped as f32)));
                } else if ts["connected"] == true {
                    values.push(("mbps", f(&ts["mbps"])));
                }
                if original && ts["connected"] == true {
                    values.push(("ts", Some(step.ts as f32)));
                }
                if step.resent > 0 {
                    resent_seen = Some(at);
                    state |= history::LOSS;
                }
                if step.ts > 0 {
                    ts_seen = Some(at);
                    state |= history::LOSS;
                }
            }
            // Une source que le Core reçoit lui-même (flux réseau, NDI) et qui ne lui donne plus rien.
            for x in [&status["stream"], &status["receiver"]] {
                if x.is_object() && src.way != "app" && x["state"] != "running" {
                    down.push(src.label.clone());
                }
            }
            if step.lost() > 0 {
                lost_seen = Some(at);
                state |= history::LOST;
            }
            // Deux lectures de suite : le Core dit un flux arrêté au moindre à-coup.
            let names = [&down[..], &data_down[..]].concat();
            let twice = |l: &[String]| -> Vec<String> {
                l.iter()
                    .filter(|n| down_before.contains(n))
                    .cloned()
                    .collect()
            };
            let (down, data_down) = (twice(&down), twice(&data_down));
            down_before = names;
            let on = !idle && (received || warm);
            let legs: Vec<&str> = ["A", "B"]
                .into_iter()
                .zip(leg_seen)
                .filter(|(_, x)| held(*x))
                .map(|(l, _)| l)
                .collect();
            for (code, end, now, args) in [
                (
                    "flowDown",
                    "flowDownEnd",
                    !down.is_empty(),
                    json!({ "flows": down }),
                ),
                (
                    "dataDown",
                    "dataDownEnd",
                    !data_down.is_empty(),
                    json!({ "flows": data_down }),
                ),
                (
                    "legLoss",
                    "legLossEnd",
                    !legs.is_empty(),
                    json!({ "legs": legs }),
                ),
                ("lost", "lostEnd", held(lost_seen), json!({})),
                ("resent", "resentEnd", held(resent_seen), json!({})),
                ("tsErrors", "tsErrorsEnd", held(ts_seen), json!({})),
            ] {
                h.watch(t, on && now, code, end, args.clone());
                h.refresh(code, args);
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
        .route("/api/analyze/live.ws", get(live_ws))
        .route("/api/analyze/sound.ws", get(sound_ws))
        .route("/api/analyze/audio.ws", get(audio_ws))
        .route("/api/analyze/lipsync", get(lipsync_of))
        .route("/api/analyze/captions", get(captions_of))
        .route("/api/analyze/solo", post(set_solo))
        .route("/api/analyze/overview", get(overview))
        .route("/api/analyze/watch", post(watch))
        .route("/api/pins", put(set_pins))
        .route("/api/analyze/zero", post(zero))
        // L'ancienne adresse, connue de l'API montrée par le Core.
        .route("/api/analyze/events/clear", post(zero))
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
    /// L'image en temps réel (WebSocket) : `1`, avec les niveaux du son.
    #[serde(default)]
    levels: String,
    /// Les sous-titres : le service (`608`, `708`, `op47`).
    #[serde(default)]
    cc: String,
    /// L'historique : sa durée (s) ; sans elle, les dix dernières minutes.
    range: Option<i64>,
}

impl Pick {
    /// Sans le droit d'écouter : l'image part sans son (les niveaux, eux, restent mesurés).
    fn heard_by(mut self, me: &User) -> Pick {
        if !me.can(user::LISTEN) {
            self.audio = "0".into();
        }
        self
    }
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

/// Le type d'un flux réseau, d'après son protocole : SRT, HLS, UDP (ou RTP), sinon TS.
fn stream_type(src: &Source, protocol: &str) -> &'static str {
    match protocol {
        "srt" => "SRT",
        "hls" => "HLS",
        "udp" | "rtp" => "UDP",
        _ if src.raw.is_some() => "UDP",
        _ => "TS",
    }
}

pub(crate) fn find(s: &App, key: &str) -> Result<Source, (StatusCode, String)> {
    let (base, leg) = path::split(key);
    let src = s
        .core
        .source(base)
        .map_err(|e| (StatusCode::NOT_FOUND, e))?;
    Ok(match leg {
        Some(n) => path::source(&src, n),
        None => src,
    })
}

pub(crate) fn mxl(s: &App) -> Result<Arc<Mxl>, (StatusCode, String)> {
    s.mxl().ok_or((
        StatusCode::SERVICE_UNAVAILABLE,
        "MXL is not available".into(),
    ))
}

/// Toutes les sources du Core, l'état de chacune (sans en réveiller aucune), et celles qu'on
/// surveille en continu.
async fn list(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        let list = s2.core.sources().map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
        let set = s2.settings();
        // Le type d'un flux réseau (SRT, HLS, UDP…) : la barre du bas le dit à côté du nom.
        let types: serde_json::Map<String, Value> = list
            .sources
            .iter()
            .filter(|x| x.kind == "stream")
            .map(|x| {
                let p = list.now.get(&x.key).map_or("", |n| &n.protocol);
                (x.key.clone(), json!(stream_type(x, p)))
            })
            .collect();
        let states: HashMap<&str, &str> = list.now.iter().map(|(k, n)| (k.as_str(), n.state.as_str())).collect();
        Ok::<_, (StatusCode, String)>(json!({ "sources": list.sources, "states": states, "types": types, "mxl": s2.mxl().is_some(), "watched": s2.analyzer.watched(), "pinned": set.pinned, "alarms": set.alarms }))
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
            let st = s2
                .core
                .status(&src.key)
                .map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
            let mut st = Value::clone(&st);
            let memory = s2.analyzer.memory(&src.key);
            let mut l = memory.ledger.lock().unwrap();
            l.read(Instant::now(), &st);
            l.note(Instant::now(), &mut st);
            let mut v = core_only(&src, &st);
            v["zeroed"] = json!(l.zeroed);
            return Ok(v);
        };
        let session = s2.analyzer.session(src.clone(), mxl, s2.clone());
        let g = channels_of(&q.loud);
        if !g.is_empty() {
            *session.group.lock().unwrap() = Some(g);
        }
        let mut v = session.snap.lock().unwrap().clone();
        {
            let h = session.memory.history.lock().unwrap();
            let idle = session.idle.load(Ordering::Relaxed);
            v["alarms"] = json!(h.active(now_ms()));
            v["okSince"] = json!(h.ok_since().filter(|_| !idle));
            v["health"] = json!(health::of(idle, &h));
        }
        let at = Instant::now();
        let mut ts = session.ts.lock().unwrap().clone();
        let mut st = Value::clone(&session.status.lock().unwrap());
        {
            let l = session.memory.ledger.lock().unwrap();
            l.note_ts(at, &mut ts);
            l.note(at, &mut st);
            v["fluidity"] = l.probe(at);
            v["zeroed"] = json!(l.zeroed);
        }
        if !ts.is_null() {
            v["ts"] = ts;
        }
        // Ce que dit le Core : la réception (NDI, AES67), le flux réseau, le réseau IP, le
        // timecode d'une entrée SDI.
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
            v["frames"] = levels_after(&q, last.saturating_sub(96_000));
        }
        // L'image en direct (quand quelqu'un la regarde) : ce que son lecteur a répété, sauté,
        // ou envoyé sans son.
        if let Some(live) = s2.analyzer.monitors.fluidity_of(&src.key) {
            v["fluidity"]["live"] = live;
        }
        v["clock"] = json!(s2.analyzer.monitors.clock_of(&src.key));
        v["solo"] = json!(s2
            .analyzer
            .solos
            .lock()
            .unwrap()
            .get(&src.key)
            .cloned()
            .unwrap_or_default());
        v["source"] = json!(src);
        Ok::<_, (StatusCode, String)>(v)
    })
    .await??;
    Ok(Json(v))
}

/// Les tranches de niveaux finies après `after` (index MXL).
fn levels_after(q: &VecDeque<audio::LevelFrame>, after: u64) -> Value {
    let r = |x: f32| (x * 10.0).round() / 10.0;
    q.iter()
        .filter(|f| f.end > after)
        .map(|f| json!({ "e": f.end, "p": f.peak.iter().map(|x| r(*x)).collect::<Vec<_>>(), "m": f.ms.iter().map(|x| (x * 1e6).round() / 1e6).collect::<Vec<_>>() }))
        .collect()
}

/// L'état d'une source sans analyse (pas de MXL) : ce que le Core en dit.
fn core_only(src: &Source, st: &Value) -> Value {
    let alarms = health::without_analysis(st);
    let idle = st["settling"] == true || st["source"]["disconnected"] == true;
    let level = alarms.iter().map(|c| health::level_of(c));
    let mut v = json!({
        "source": src,
        "health": health::verdict(idle, level),
        "alarms": alarms.iter().map(|c| json!({ "code": c, "level": health::level_of(c), "s": 0, "args": {} })).collect::<Vec<_>>(),
        "soundless": src.audio.is_empty(),
        "noAnalysis": true,
    });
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

/// Un service de sous-titres d'une source : l'écran et le journal de ce qui est arrivé.
async fn captions_of(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        let src = find(&s2, &q.source)?;
        let session = s2.analyzer.session(src, mxl(&s2)?, s2.clone());
        let v = session.cc.lock().unwrap().log(&q.cc);
        Ok::<_, (StatusCode, String)>(v)
    })
    .await??;
    Ok(Json(v))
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
            let h = session.memory.history.lock().unwrap();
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

/// La dernière mesure du calage de la source (`last` null : pas de mire depuis 5 s), et sa tolérance.
async fn lipsync_of(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        let src = find(&s2, &q.source)?;
        let session = s2.analyzer.session(src, mxl(&s2)?, s2.clone());
        let last = session.lip.lock().unwrap().clone();
        let last = last.filter(|(t, _)| t.elapsed() < Duration::from_secs(5));
        Ok::<_, (StatusCode, String)>(json!({
            "tolerance": s2.settings().lipsync_ms,
            "last": last.map(|(_, v)| v),
        }))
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
        session.memory.history.lock().unwrap().event(
            now_ms(),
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
    alarms: Option<Vec<String>>,
}

/// L'ordre des sources (la barre du bas, la mosaïque), et celles surveillées en continu, dont les
/// alarmes vont au Core : enregistrées aussitôt (réglages de Probe), relues par tous.
async fn set_pins(
    State(s): State<Arc<App>>,
    me: User,
    Json(p): Json<Pins>,
) -> ApiResult<Json<Value>> {
    me.need(user::PINS)?;
    let v = s
        .update_settings(|c| {
            if let Some(x) = p.pinned {
                c.pinned = x;
            }
            if let Some(x) = p.alarms {
                c.alarms = x;
            }
        })
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    tracing::info!("watched sources changed by {}", me.name);
    Ok(Json(json!({ "pinned": v.pinned, "alarms": v.alarms })))
}

/// Remet à zéro les compteurs d'une source et vide son journal ; ceux du Core continuent (Probe
/// garde sa référence).
async fn zero(State(s): State<Arc<App>>, me: User, Query(q): Query<Pick>) -> ApiResult<StatusCode> {
    me.need(user::RESET)?;
    let s2 = s.clone();
    blocking(move || {
        let src = find(&s2, &q.source)?;
        let memory = s2.analyzer.memory(&src.key);
        memory.ledger.lock().unwrap().zero(now_ms());
        memory.history.lock().unwrap().clear_events();
        if let Some(x) = s2.analyzer.sessions.lock().unwrap().get(&src.key) {
            x.zeroed.store(true, Ordering::Relaxed);
        }
        Ok::<_, (StatusCode, String)>(())
    })
    .await??;
    Ok(StatusCode::NO_CONTENT)
}

/// Ce que quelqu'un regarde en temps réel : l'en-tête MP4 puis les fragments, à partir de la
/// prochaine image clé (un lecteur en retard saute jusqu'à la suivante).
struct Live {
    rx: tokio::sync::broadcast::Receiver<crate::media::fmp4::Frag>,
    init: Option<axum::body::Bytes>,
    codecs: String,
    gen: u64,
    synced: bool,
    /// Le dernier morceau reçu de l'encodeur.
    heard: Instant,
    viewer: live::Viewer,
    session: Arc<Session>,
}

impl Live {
    async fn open(s: &Arc<App>, q: Pick) -> ApiResult<Live> {
        let s2 = s.clone();
        let width = q.w.unwrap_or(960).clamp(160, 1920);
        let audio = q.audio != "0";
        let (viewer, session) = blocking(move || {
            let src = find(&s2, &q.source)?;
            // L'analyse tourne aussi (niveaux, alarmes) tant qu'on regarde.
            let session = s2.analyzer.session(src.clone(), mxl(&s2)?, s2.clone());
            let viewer =
                s2.analyzer
                    .monitors
                    .watch(src, width, audio, mxl(&s2)?, s2.analyzer.solos.clone());
            Ok::<_, (StatusCode, String)>((viewer, session))
        })
        .await??;
        // L'en-tête arrive quand ffmpeg a démarré (et que la source est là).
        for _ in 0..80 {
            if let Some((init, codecs, gen, rx)) = viewer.0.channel.join() {
                return Ok(Live {
                    rx,
                    init: Some(init),
                    codecs,
                    gen,
                    synced: false,
                    heard: Instant::now(),
                    viewer,
                    session,
                });
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Err((StatusCode::SERVICE_UNAVAILABLE, "no picture yet".into()))
    }

    /// La suite du flux ; None : il s'est arrêté (rien depuis 5 s, ou un autre l'a remplacé).
    async fn next(&mut self) -> Option<axum::body::Bytes> {
        use tokio::sync::broadcast::error::RecvError;
        if let Some(i) = self.init.take() {
            return Some(i);
        }
        loop {
            let end = tokio::time::Instant::from_std(self.heard + Duration::from_secs(5));
            match tokio::time::timeout_at(end, self.rx.recv()).await {
                Ok(Ok(f)) if f.gen != self.gen => return None,
                Ok(Ok(f)) => {
                    self.heard = Instant::now();
                    if !self.synced && !f.key {
                        continue;
                    }
                    self.synced = true;
                    return Some(f.data);
                }
                Ok(Err(RecvError::Lagged(_))) => self.synced = false,
                Ok(Err(RecvError::Closed)) | Err(_) => return None,
            }
        }
    }
}

/// L'image et le son en temps réel, dans une réponse HTTP sans fin.
async fn live_mp4(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<Pick>,
) -> ApiResult<impl IntoResponse> {
    let q = q.heard_by(&me);
    let live = Live::open(&s, q).await?;
    let codecs = live.codecs.clone();
    let body = futures_util::stream::unfold(live, |mut l| async move {
        l.next().await.map(|b| (Ok::<_, std::io::Error>(b), l))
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

/// Combien de temps un navigateur peut ne plus rien prendre avant d'être lâché.
const STUCK: Duration = Duration::from_secs(10);

/// Le même flux dans un WebSocket : un navigateur n'ouvre que 6 connexions HTTP à la fois par
/// serveur, et chaque image en direct en garde une. Un texte `{"codecs"}`, puis les morceaux en
/// binaire ; `levels=1` : aussi les niveaux du son, `{"frames", "clock"}`.
async fn live_ws(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<Pick>,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> impl IntoResponse {
    let q = q.heard_by(&me);
    // Ouvert aussitôt : le navigateur n'en ouvre qu'un à la fois, une source sans image
    // retarderait les autres.
    ws.on_upgrade(move |socket| async move { serve_live(s, q, socket).await })
}

async fn serve_live(s: Arc<App>, q: Pick, mut ws: axum::extract::ws::WebSocket) {
    use axum::extract::ws::Message;
    let with_levels = q.levels == "1";
    let opened = {
        let open = Live::open(&s, q);
        tokio::pin!(open);
        loop {
            tokio::select! {
                l = &mut open => break l,
                // Parti avant la première image.
                m = ws.recv() => if !matches!(m, Some(Ok(_))) { return },
            }
        }
    };
    let Ok(mut live) = opened else { return };
    let hello = json!({ "codecs": live.codecs }).to_string();
    if ws.send(Message::Text(hello.into())).await.is_err() {
        return;
    }
    let mut every = tokio::time::interval(Duration::from_millis(250));
    let mut sent = 0u64;
    loop {
        let m = tokio::select! {
            b = live.next() => match b {
                Some(b) => Message::Binary(b),
                None => return,
            },
            _ = every.tick(), if with_levels => {
                let frames = {
                    let q = live.session.frames.lock().unwrap();
                    let last = q.back().map_or(0, |f| f.end);
                    // Une horloge repartie de plus bas : tout est à renvoyer.
                    if last < sent {
                        sent = 0;
                    }
                    let v = levels_after(&q, sent.max(last.saturating_sub(96_000)));
                    sent = last;
                    v
                };
                Message::Text(json!({ "frames": frames, "clock": live.viewer.0.clock() }).to_string().into())
            }
            m = ws.recv() => match m {
                Some(Ok(_)) => continue,
                _ => return,
            },
        };
        if !matches!(tokio::time::timeout(STUCK, ws.send(m)).await, Ok(Ok(()))) {
            return;
        }
    }
}

/// Les derniers échantillons d'une source, gardés seulement tant qu'une page les demande.
#[derive(Default)]
struct Tap {
    until: Option<Instant>,
    channels: usize,
    /// Une seconde au plus, canaux entrelacés.
    buf: std::collections::VecDeque<f32>,
    /// Les instants reçus depuis le début (le dernier de `buf`).
    end: u64,
}

impl Tap {
    fn push(&mut self, pcm: &[f32], channels: usize) {
        let ch = channels.max(1);
        if self.channels != ch || self.until.is_none_or(|t| t < Instant::now()) {
            self.buf.clear();
            self.channels = ch;
        }
        self.end += (pcm.len() / ch) as u64;
        if self.until.is_none_or(|t| t < Instant::now()) {
            return;
        }
        self.buf.extend(pcm.iter().take(pcm.len() / ch * ch));
        let extra = self.buf.len().saturating_sub(48_000 * ch);
        self.buf.drain(..extra);
    }

    /// Deux canaux (0 = le premier) depuis l'instant `from` : float32 LE entrelacés, et la fin.
    /// Un canal absent est muet.
    fn since(&mut self, from: u64, pair: [usize; 2]) -> (Vec<u8>, u64) {
        self.until = Some(Instant::now() + Duration::from_secs(2));
        let ch = self.channels.max(1);
        let have = (self.buf.len() / ch) as u64;
        let n = self.end.saturating_sub(from).min(have) as usize;
        let mut out = Vec::with_capacity(n * 8);
        for i in have as usize - n..have as usize {
            for c in pair {
                let x = if c < ch { self.buf[i * ch + c] } else { 0.0 };
                out.extend_from_slice(&x.to_le_bytes());
            }
        }
        (out, self.end)
    }
}

/// Le son mesuré d'une paire (`loud=1-2`), 25 fois par seconde : la page en dessine la phase.
async fn audio_ws(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> ApiResult<impl IntoResponse> {
    let c = channels_of(&q.loud);
    let pair = [
        c.first().copied().unwrap_or(0),
        c.get(1).copied().unwrap_or(1),
    ];
    let s2 = s.clone();
    let open = move || {
        let src = find(&s2, &q.source)?;
        Ok::<_, (StatusCode, String)>(s2.analyzer.session(src, mxl(&s2)?, s2.clone()))
    };
    // Vérifiée avant d'ouvrir ; redemandée ensuite (la source peut changer de format).
    blocking(open.clone()).await??;
    Ok(ws.on_upgrade(move |mut ws| async move {
        use axum::extract::ws::Message;
        let mut every = tokio::time::interval(Duration::from_millis(40));
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let (mut session, mut asked) = (None::<Arc<Session>>, Instant::now());
        let mut from = 0;
        loop {
            tokio::select! {
                _ = every.tick() => {}
                m = ws.recv() => match m {
                    Some(Ok(_)) => continue,
                    _ => return,
                },
            }
            if session.is_none() || asked.elapsed() > Duration::from_secs(1) {
                asked = Instant::now();
                let Ok(Ok(new)) = blocking(open.clone()).await else {
                    return;
                };
                if session.as_ref().is_none_or(|old| !Arc::ptr_eq(old, &new)) {
                    from = 0;
                }
                session = Some(new);
            }
            let Some(live) = &session else { return };
            let (pcm, end) = live.tap.lock().unwrap().since(from, pair);
            from = end;
            if pcm.is_empty() {
                continue;
            }
            let sent = ws.send(Message::Binary(pcm.into()));
            if !matches!(tokio::time::timeout(STUCK, sent).await, Ok(Ok(()))) {
                return;
            }
        }
    }))
}

/// Le son d'une source, brut, pour l'écoute d'une source sans image (`live::sound`), et ses
/// niveaux dix fois par seconde (`{"frames"}`).
async fn sound_ws(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<Pick>,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> ApiResult<impl IntoResponse> {
    me.need(user::LISTEN)?;
    let s2 = s.clone();
    let open = move || {
        let src = find(&s2, &q.source)?;
        // L'analyse tourne aussi (niveaux, alarmes) tant qu'on écoute.
        let session = s2.analyzer.session(src.clone(), mxl(&s2)?, s2.clone());
        Ok::<_, (StatusCode, String)>((src, session))
    };
    let (src, mut session) = blocking(open.clone()).await??;
    let mut rx = live::sound(src.clone(), mxl(&s)?, s.analyzer.solos.clone());
    Ok(ws.on_upgrade(move |mut ws| async move {
        use axum::extract::ws::Message;
        let mut every = tokio::time::interval(Duration::from_millis(100));
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut asked = Instant::now();
        let mut sent = 0u64;
        loop {
            let m = tokio::select! {
                b = rx.recv() => match b {
                    Some(b) => Message::Binary(b),
                    None => return,
                },
                _ = every.tick() => {
                    if asked.elapsed() > Duration::from_secs(1) {
                        asked = Instant::now();
                        match blocking(open.clone()).await {
                            // Une source qui change de flux : la page rouvre.
                            Ok(Ok((now, live))) if now == src => session = live,
                            _ => return,
                        }
                    }
                    let q = session.frames.lock().unwrap();
                    let last = q.back().map_or(0, |f| f.end);
                    if last < sent {
                        sent = 0;
                    }
                    let frames = levels_after(&q, sent.max(last.saturating_sub(96_000)));
                    sent = last;
                    drop(q);
                    Message::Text(json!({ "frames": frames }).to_string().into())
                }
                m = ws.recv() => match m {
                    Some(Ok(_)) => continue,
                    _ => return,
                },
            };
            if !matches!(tokio::time::timeout(STUCK, ws.send(m)).await, Ok(Ok(()))) {
                return;
            }
        }
    }))
}

/// Les canaux en solo d'une source (`solo=1,3`, vide : le mixage) : l'écoute change aussitôt.
async fn set_solo(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<Pick>,
) -> ApiResult<StatusCode> {
    me.need(user::LISTEN)?;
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

/// Des sources d'un coup d'œil (la mosaïque) : format, niveaux, sonie, timecode, calage, défauts en
/// cours. Celles de `keys` sont analysées (réveillées au besoin) tant qu'on les demande ; sans
/// `keys` : celles déjà analysées, sans en garder aucune (les voyants de la barre du bas).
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
                .filter(|src| keys.contains(&src.key.as_str()))
                .take(64)
                .map(|src| {
                    let st = s2.core.status(&src.key).map(|v| (*v).clone()).unwrap_or(Value::Null);
                    let format = [&st["stream"]["format"], &st["receiver"]["format"]].into_iter().find(|f| f.is_string()).cloned().unwrap_or(Value::Null);
                    json!({ "source": src, "format": format, "picture": false, "levels": [], "timecode": st["timecode"], "alarms": [], "health": "idle", "watched": false, "settling": st["settling"] == true, "disconnected": st["source"]["disconnected"] == true })
                })
                .collect();
            return Ok(json!({ "sources": list }));
        };
        let list: Vec<Value> = all
            .sources
            .iter()
            .filter_map(|src| {
                if keys.is_empty() {
                    let map = s2.analyzer.sessions.lock().unwrap();
                    let running = map.get(&src.key).filter(|s| !s.done.load(Ordering::Relaxed));
                    return running.map(|s| (src, s.clone()));
                }
                keys.contains(&src.key.as_str()).then(|| {
                    let s = s2.analyzer.session(src.clone(), mxl.clone(), s2.clone());
                    (src, s)
                })
            })
            .take(64)
            .map(|(src, session)| {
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
                let h = session.memory.history.lock().unwrap();
                json!({
                    "source": src,
                    "format": snap["format"],
                    "picture": !snap["video"].is_null(),
                    "levels": levels,
                    "integrated": snap["audio"]["loudness"]["integrated"],
                    "timecode": tc,
                    "lipsync": snap["lipsync"]["offset"],
                    "alarms": h.active(t),
                    "health": health::of(session.idle.load(Ordering::Relaxed), &h),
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
    let h = session.memory.history.lock().unwrap();
    Ok(json!({
        "source": src.key,
        "label": src.label,
        "format": snap["format"],
        "picture": !snap["video"].is_null(),
        "levels": levels,
        "integrated": snap["audio"]["loudness"]["integrated"],
        "timecode": tc,
        "alarms": h.active(now_ms()),
        "health": health::of(session.idle.load(Ordering::Relaxed), &h),
    }))
}

#[derive(Deserialize)]
struct Keys {
    /// Les sources à analyser, séparées par des virgules ; vide : celles qui le sont déjà.
    #[serde(default)]
    keys: String,
}

async fn reset(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<Pick>,
) -> ApiResult<StatusCode> {
    me.need(user::RESET)?;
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
    #[test]
    fn stream_types() {
        use super::{stream_type, Source};
        let plain = Source::default();
        let raw = Source {
            raw: Some("tcp://127.0.0.1:9".into()),
            ..Source::default()
        };
        assert_eq!(stream_type(&plain, "rtmp"), "TS");
        assert_eq!(stream_type(&raw, ""), "UDP");
        assert_eq!(stream_type(&plain, "rtp"), "UDP");
        assert_eq!(stream_type(&raw, "srt"), "SRT");
        assert_eq!(stream_type(&plain, "hls"), "HLS");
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

    use super::*;

    /// Ce qui n'est pas à juger, et ce qui l'est : une appli qui n'écrit plus (un player au noir)
    /// est inactive ; une entrée reçue puis perdue est en défaut, même si le Core la relance.
    #[test]
    fn idle_sources_are_not_faulty() {
        let src = |way: &str| Source {
            way: way.into(),
            ..Source::default()
        };
        let now = |state: &str| crate::core::Now {
            state: state.into(),
            ..Default::default()
        };
        let (none, s) = (Value::Null, Duration::from_secs);
        let (app, input) = (src("app"), src("in"));
        assert!(inactive(
            &app,
            Some(&now("active")),
            &none,
            false,
            true,
            s(60)
        ));
        assert!(!inactive(
            &app,
            Some(&now("active")),
            &none,
            true,
            true,
            s(60)
        ));
        assert!(inactive(
            &input,
            Some(&now("off")),
            &none,
            false,
            true,
            s(60)
        ));
        assert!(inactive(
            &input,
            Some(&now("standby")),
            &none,
            false,
            false,
            s(60)
        ));
        // Elle part : le temps de sa première image.
        assert!(inactive(
            &input,
            Some(&now("active")),
            &none,
            false,
            false,
            s(2)
        ));
        assert!(inactive(
            &input,
            Some(&now("warming")),
            &none,
            false,
            false,
            s(12)
        ));
        assert!(!inactive(
            &input,
            Some(&now("warming")),
            &none,
            false,
            false,
            s(30)
        ));
        assert!(!inactive(
            &input,
            Some(&now("active")),
            &none,
            false,
            false,
            s(6)
        ));
        let settling = json!({ "settling": true });
        assert!(inactive(&input, None, &settling, false, false, s(12)));
        assert!(!inactive(&input, None, &settling, false, true, s(12)));
        let unplugged = json!({ "source": { "disconnected": true } });
        assert!(inactive(&input, None, &unplugged, false, true, s(60)));
    }

    /// Une source quittée puis retrouvée garde ses courbes, son journal et ses compteurs ; la
    /// mémoire reste bornée, une source encore lue n'est pas oubliée.
    #[test]
    fn a_source_finds_its_memory_again() {
        let t0 = Instant::now();
        let mut m = Memories::default();
        let a = m.of("a", t0);
        a.history
            .lock()
            .unwrap()
            .sample(100, &[("mbps", Some(5.0))], 0);
        a.history
            .lock()
            .unwrap()
            .event(100_000, "started", json!({}));
        a.ledger.lock().unwrap().add(t0, "pictures", 3);
        drop(a);
        let a = m.of("a", t0 + Duration::from_secs(60));
        {
            let mut h = a.history.lock().unwrap();
            h.resume();
            h.sample(160, &[("mbps", Some(6.0))], 0);
            let v = h.view(10);
            assert_eq!((&v["length"], &v["total"]), (&json!(61), &json!(1)));
            assert_eq!(v["series"]["mbps"][0], 5.0);
            assert_eq!(v["series"]["mbps"][30], Value::Null);
            assert_eq!(a.ledger.lock().unwrap().probe(t0)["holes"], 3);
        }
        for i in 0..200u64 {
            m.of(&format!("s{i}"), t0 + Duration::from_secs(61 + i));
        }
        assert!(m.0.len() <= KEPT_SOURCES);
        assert!(m.0.contains_key("a"), "encore lue");
        drop(a);
        m.of("z", t0 + KEPT_FOR + Duration::from_secs(400));
        assert_eq!(m.0.len(), 1);
    }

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

    #[test]
    fn tap_gives_a_pair_once_and_only_when_asked() {
        let mut t = Tap::default();
        t.push(&[0.1, 0.2, 0.3], 3);
        assert_eq!(t.since(0, [0, 2]), (vec![], 1), "nobody asked yet");
        t.push(&[0.1, 0.2, 0.3, 0.4, 0.5, 0.6], 3);
        let bytes = |v: &[f32]| v.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>();
        assert_eq!(t.since(1, [0, 2]), (bytes(&[0.1, 0.3, 0.4, 0.6]), 3));
        assert_eq!(t.since(3, [0, 2]), (vec![], 3));
        assert_eq!(t.since(2, [1, 9]).0, bytes(&[0.5, 0.0]));
        t.push(&vec![0.0; 60_000], 1);
        assert_eq!(t.since(0, [0, 1]).0.len(), 48_000 * 8, "one second at most");
    }
}
