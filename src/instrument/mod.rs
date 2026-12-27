//! La vue instrument en LIVE : les mesures par flux et par chemin, l'horloge PTP et les captures,
//! telles que la machine les donne vraiment. Chaque mesure porte sa provenance (LIVE), son instant,
//! sa fenêtre ; une mesure absente vaut `null` (jamais 0) et ce qui n'est pas mesuré est déclaré.
//!
//! - Les compteurs et débits des flux ST 2110 viennent du Core (`/api/sources/status` : ce que
//!   MTL compte), lus chaque seconde par un suivi par source (arrêté 15 s après la dernière
//!   demande). Compteurs : l'intervalle (depuis la lecture précédente, `dtMs`) et le total ;
//!   jauges : dernière valeur, moyenne, minimum, maximum sur la fenêtre (`windowS`).
//! - Le délai RTP (avance de l'horodatage RTP sur l'arrivée) n'est valide qu'avec le PTP
//!   verrouillé.
//! - Le Core ne mesure ni l'écart entre paquets (IAT), ni TTL, DSCP, adresse et MAC de l'émetteur,
//!   SSRC : ils sont `null` ici ; une capture (capture.rs) les mesure sur ses paquets.
pub mod canvas;
pub mod capture;
pub mod counters;
pub mod packets;
pub mod pcap;
pub mod rate;
pub mod rtp;
pub mod widgets;

use axum::{
    extract::{Query, State},
    http::{header, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use counters::{rate as per_s, Counter, CounterTrack, Gauge, Stats};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use crate::analyze::health::{Ledger, Reader};
use crate::{
    blocking,
    user::{self, User},
    ApiResult, App,
};

/// La fenêtre des jauges par défaut, et ce qu'on garde (s).
const WINDOW_S: i64 = 60;
const KEEP_S: i64 = 600;
/// Un suivi s'arrête après ce temps sans demande.
const IDLE: Duration = Duration::from_secs(15);

/// Ce que le Core ne mesure pas, par champ : la raison donnée à l'interface.
pub const NOT_MEASURED: [(&str, &str); 6] = [
    (
        "iat",
        "The Core does not time each packet: inter-arrival time is measured by a capture",
    ),
    ("ttl", "Not reported by the Core: measured by a capture"),
    ("dscp", "Not reported by the Core: measured by a capture"),
    ("srcIp", "Not reported by the Core: measured by a capture"),
    ("mac", "Not reported by the Core"),
    ("ssrc", "Not reported by the Core: measured by a capture"),
];

fn now_ms() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

#[derive(Default)]
struct LegTrack {
    packets: CounterTrack,
    /// Les lectures de suite sans paquet nouveau, et le temps qu'elles couvrent (ms).
    quiet: u32,
    held: i64,
    mbps: Gauge,
    pps: Gauge,
}

#[derive(Default)]
struct FlowTrack {
    legs: [LegTrack; 2],
    delay: Gauge,
    since: Option<i64>,
}

#[derive(Default)]
struct Track {
    flows: HashMap<String, FlowTrack>,
    offset: Gauge,
    path_delay: Gauge,
    /// La dernière lecture du Core réussie, et la précédente.
    ok_at: Option<i64>,
    prev_ok: Option<i64>,
    snap: Value,
    /// Les pertes déjà vues (les compteurs sont ceux de la source, `Ledger`).
    seen: Reader,
}

/// L'essence d'un flux du Core (`video`, `audio`, `anc`).
pub(crate) fn essence(f: &Value) -> &'static str {
    let e = f["essence"].as_str().unwrap_or("").to_ascii_lowercase();
    let std = f["standard"].as_str().unwrap_or("");
    if e.contains("audio") || std.ends_with("-30") || std.ends_with("-31") {
        "audio"
    } else if e.contains("data")
        || e.contains("anc")
        || std.ends_with("-40")
        || std.ends_with("-41")
    {
        "anc"
    } else {
        "video"
    }
}

/// Les valeurs des `SERIES_S` dernières secondes, [instant ms, valeur | null].
const SERIES_S: i64 = 120;
fn series(g: &Gauge, t: i64) -> Value {
    json!(g
        .series(t - SERIES_S * 1000)
        .into_iter()
        .map(|(at, v)| json!([at, v]))
        .collect::<Vec<_>>())
}

fn counter(c: &Counter) -> Value {
    json!(c)
}

fn stats(s: Stats) -> Value {
    json!(s)
}

impl Track {
    /// Le suivi reprend après un arrêt : les jauges gardent un trou, les compteurs repartent de la
    /// prochaine lecture.
    fn resume(&mut self) {
        self.ok_at = None;
        self.seen = Reader::default();
        for f in self.flows.values_mut() {
            f.since = None;
            f.legs
                .iter_mut()
                .for_each(|l| (l.packets, l.quiet, l.held) = (CounterTrack::default(), 0, 0));
        }
    }

    /// Une lecture du Core (`st` : son état de la source, None : pas de réponse), à `t` (ms).
    /// `window_ms` : la fenêtre des jauges ; `l` : les compteurs de la source, déjà à jour.
    fn read(
        &mut self,
        st: Option<&Value>,
        l: &Ledger,
        t: i64,
        window_ms: i64,
        video_rate: Option<Value>,
    ) -> Value {
        let keep = KEEP_S * 1000;
        let Some(st) = st else {
            // Pas de réponse : la dernière mesure reste, avec son instant (elle vieillit).
            return self.snap.clone();
        };
        let dt = self.ok_at.map(|p| t - p);
        self.prev_ok = self.ok_at;
        self.ok_at = Some(t);
        let ptp = &st["ptp"];
        let locked = ptp["locked"].as_bool().unwrap_or(false);
        let at = Instant::now();
        let seen = &mut self.seen;
        let mut lossy = |id: &str, name: &str, on: bool| -> Counter {
            if !on {
                return Counter::default();
            }
            let interval = seen.next(l, id, name);
            let (recent, total) = l.pair(at, id, name);
            Counter {
                interval,
                total,
                recent,
                reset: false,
            }
        };
        let f64of = |v: &Value| v.as_f64();
        self.offset.push(t, f64of(&ptp["offsetNs"]), keep);
        self.path_delay.push(t, f64of(&ptp["pathDelayNs"]), keep);
        let redundant_hw = st["ip"]["redundant"].as_bool();
        let list = st["ip"]["flows"].as_array().cloned().unwrap_or_default();
        let mut flows = Vec::new();
        for f in &list {
            let id = f["id"].as_str().unwrap_or("").to_string();
            let tr = self.flows.entry(id.clone()).or_default();
            let io = &f["io"];
            let has_io = io.is_object();
            let u = |k: &str| if has_io { io[k].as_u64() } else { None };
            let legs_io = io["legs"].as_array().cloned().unwrap_or_default();
            let dual = legs_io.len() >= 2 && f["blue"].is_string();
            let running = io["state"] == "running";
            let mut paths = Vec::new();
            let addrs = [f["red"].as_str(), f["blue"].as_str()];
            let roles = ["Primary", "Secondary"];
            let n_legs = if dual { 2 } else { 1 };
            let mut any_packets = false;
            // La sortie : ce qu'aucun chemin n'a apporté. Sur un seul réseau aussi : le Core compte
            // dans `lost` les paquets en désordre, qui ne manquent pas.
            let output = lossy(&id, "unrecovered", has_io);
            for i in 0..n_legs {
                let leg = legs_io.get(i);
                let lt = &mut tr.legs[i];
                // Sans patte (un seul réseau, ou un Core qui ne les donne pas) : le flux entier.
                let pk = lt
                    .packets
                    .read(leg.and_then(|l| l["packets"].as_u64()).or_else(|| {
                        if i == 0 {
                            u("packets")
                        } else {
                            None
                        }
                    }));
                let lo = if dual {
                    lossy(&id, ["redLost", "blueLost"][i], has_io)
                } else {
                    output
                };
                let mbps = leg.and_then(|l| l["mbps"].as_f64()).or_else(|| {
                    if !dual {
                        io["mbps"].as_f64()
                    } else {
                        None
                    }
                });
                // Le Core met ses compteurs à jour une fois par seconde, comme cette lecture : une
                // seule lecture inchangée, il ne l'a pas encore fait. Deux de suite : rien n'arrive.
                let held = lt.held;
                (lt.quiet, lt.held) = match pk.interval {
                    Some(0) => (lt.quiet + 1, held + dt.unwrap_or(0)),
                    _ => (0, 0),
                };
                let waiting = running && lt.quiet == 1;
                let pps = if waiting {
                    None
                } else {
                    per_s(
                        pk.interval,
                        dt.map(|d| if lt.quiet == 0 { d + held } else { d }),
                    )
                };
                lt.mbps.push(t, mbps.filter(|_| has_io), keep);
                lt.pps.push(t, pps, keep);
                any_packets |= waiting || pk.interval.is_some_and(|n| n > 0);
                let state = if !has_io || pk.interval.is_none() {
                    "unknown"
                } else if pk.interval == Some(0) && !waiting {
                    "down"
                } else if lo.interval.is_some_and(|n| n > 0) {
                    "loss"
                } else {
                    "ok"
                };
                paths.push(json!({
                    "role": roles[i],
                    "address": addrs[i],
                    "state": state,
                    "packets": counter(&pk),
                    "lost": counter(&lo),
                    "mbps": stats(lt.mbps.stats(t, window_ms)),
                    "pps": stats(lt.pps.stats(t, window_ms)),
                }));
            }
            let signal = has_io && running && any_packets;
            if signal {
                tr.since.get_or_insert(t);
            } else {
                tr.since = None;
            }
            let delay = io["rtpLateUs"].as_f64().filter(|_| signal && locked);
            tr.delay.push(t, delay, keep);
            let ess = essence(f);
            flows.push(json!({
                "id": id,
                "name": f["name"],
                "sender": f["sender"],
                "essence": ess,
                "standard": f["standard"].as_str().map(|s| format!("ST {s}")),
                "format": io["format"],
                "state": io["state"],
                "error": io["error"],
                "redundant": dual,
                "signal": signal,
                "signalSince": tr.since,
                "absent": l.absent(f),
                "paths": paths,
                "output": counter(&output),
                "wrongSsrc": counter(&lossy(&id, "wrongSsrc", has_io)),
                "wrongPt": counter(&lossy(&id, "wrongPt", has_io)),
                "duplicates": counter(&lossy(&id, "redundant", has_io && dual)),
                "delayUs": stats(tr.delay.stats(t, window_ms)),
                "delayValid": locked,
                "rate": if ess == "video" { json!(video_rate) } else { Value::Null },
                "delaySeries": series(&tr.delay, t),
            }));
        }
        let ids: Vec<String> = list
            .iter()
            .filter_map(|f| f["id"].as_str().map(String::from))
            .collect();
        self.flows.retain(|k, _| ids.contains(k));
        self.snap = json!({
            "provenance": "LIVE",
            "at": t,
            "dtMs": dt,
            "windowS": window_ms / 1000,
            "redundant": redundant_hw,
            "ptp": {
                "running": ptp["running"],
                "message": ptp["message"],
                "locked": locked,
                "portState": ptp["portState"],
                "grandmaster": ptp["grandmaster"],
                "domain": ptp["domain"],
                "by": ptp["by"],
                "offsetNs": ptp["offsetNs"],
                "pathDelayNs": ptp["pathDelayNs"],
                "jitterNs": ptp["jitterNs"],
                "offset": stats(self.offset.stats(t, window_ms)),
                "pathDelay": stats(self.path_delay.stats(t, window_ms)),
                "offsetSeries": series(&self.offset, t),
                "pathDelaySeries": series(&self.path_delay, t),
            },
            "flows": flows,
            "notMeasured": NOT_MEASURED.iter().map(|(k, v)| (k.to_string(), json!(v))).collect::<serde_json::Map<_, _>>(),
        });
        self.snap.clone()
    }
}

pub struct Tracker {
    seen: Mutex<Instant>,
    stop: AtomicBool,
    done: AtomicBool,
    track: Arc<Mutex<Track>>,
    /// La dernière tentative de lecture du Core, et son erreur.
    tried: Mutex<(i64, Option<String>)>,
    window_ms: std::sync::atomic::AtomicI64,
}

pub struct Instruments {
    trackers: Mutex<HashMap<String, Arc<Tracker>>>,
    pub captures: Arc<capture::Captures>,
    /// L'analyseur passif par source (heure d'arrivée de chaque paquet).
    monitors: Mutex<HashMap<String, Arc<packets::Monitor>>>,
    neighbors: Mutex<Option<Arc<packets::Neighbors>>>,
    pub canvas: canvas::Store,
}

impl Instruments {
    pub fn new(data_dir: &std::path::Path) -> Instruments {
        Instruments {
            trackers: Mutex::new(HashMap::new()),
            captures: Arc::new(capture::Captures::new(data_dir)),
            monitors: Mutex::new(HashMap::new()),
            neighbors: Mutex::new(None),
            canvas: canvas::Store::new(data_dir),
        }
    }

    fn tracker(&self, app: &Arc<App>, key: &str) -> Arc<Tracker> {
        let mut map = self.trackers.lock().unwrap();
        // Un suivi arrêté faute de regard garde ses courbes le temps qu'elles durent.
        map.retain(|_, t| {
            !t.done.load(Ordering::Relaxed)
                || t.seen.lock().unwrap().elapsed() < Duration::from_secs(KEEP_S as u64)
        });
        let old = map.get(key).cloned();
        if let Some(t) = old.as_ref().filter(|t| !t.done.load(Ordering::Relaxed)) {
            *t.seen.lock().unwrap() = Instant::now();
            return t.clone();
        }
        let track = old.map(|t| t.track.clone()).unwrap_or_default();
        track.lock().unwrap().resume();
        let memory = app.analyzer.memory(key);
        let t = Arc::new(Tracker {
            seen: Mutex::new(Instant::now()),
            stop: AtomicBool::new(false),
            done: AtomicBool::new(false),
            track,
            tried: Mutex::new((0, None)),
            window_ms: std::sync::atomic::AtomicI64::new(WINDOW_S * 1000),
        });
        let (t2, a2, k2) = (t.clone(), app.clone(), key.to_string());
        let _ = std::thread::Builder::new()
            .name(format!("inst-{key}"))
            .spawn(move || {
                while !t2.stop.load(Ordering::Relaxed) && t2.seen.lock().unwrap().elapsed() < IDLE {
                    let started = Instant::now();
                    let now = now_ms();
                    let st = a2.core.status(&k2);
                    let rate = video_rate(&a2, &k2);
                    if let Ok(v) = &st {
                        a2.instruments.feed_monitor(&a2, &k2, v);
                    }
                    *t2.tried.lock().unwrap() = (now, st.as_ref().err().cloned());
                    let w = t2.window_ms.load(Ordering::Relaxed);
                    let mut l = memory.ledger.lock().unwrap();
                    if let Ok(v) = &st {
                        l.read(started, v);
                    }
                    t2.track
                        .lock()
                        .unwrap()
                        .read(st.ok().as_deref(), &l, now, w, rate);
                    drop(l);
                    std::thread::sleep(Duration::from_secs(1).saturating_sub(started.elapsed()));
                }
                t2.done.store(true, Ordering::Relaxed);
            });
        map.insert(key.to_string(), t.clone());
        t
    }

    pub fn stop_all(&self) {
        for t in self.trackers.lock().unwrap().values() {
            t.stop.store(true, Ordering::Relaxed);
        }
        for m in self.monitors.lock().unwrap().values() {
            m.stop();
        }
        if let Some(n) = self.neighbors.lock().unwrap().as_ref() {
            n.stop();
        }
    }

    /// L'analyseur passif d'une source : démarré (si la machine le permet) et tenu à jour avec
    /// l'état du Core (adresses des flux, PTP, format).
    fn feed_monitor(&self, app: &App, key: &str, st: &Value) {
        if !packets::raw_ok() {
            return;
        }
        // Coupée dans le Core : plus rien n'est écouté sur le réseau pour elle.
        if app.core.closed(key) {
            if let Some(m) = self.monitors.lock().unwrap().remove(key) {
                m.stop();
            }
            return;
        }
        let shared = app.core.shared().ok();
        let cfg = packets::config_of(st, video_fmt(app, key), shared.as_deref());
        let m = {
            let mut map = self.monitors.lock().unwrap();
            // Arrêté faute de regard : ses courbes (2 min) sont retrouvées à la reprise.
            map.retain(|_, m| !m.done.load(Ordering::Relaxed) || m.worth_keeping());
            let m = map
                .entry(key.to_string())
                .or_insert_with(packets::Monitor::new)
                .clone();
            if m.done.swap(false, Ordering::Relaxed) {
                m.spawn(key);
            }
            m
        };
        m.configure(cfg);
        m.touch();
    }

    fn monitor(&self, key: &str) -> Option<Arc<packets::Monitor>> {
        let map = self.monitors.lock().unwrap();
        map.get(key)
            .filter(|m| !m.done.load(Ordering::Relaxed))
            .cloned()
    }

    /// Le PTP local est verrouillé selon le dernier état du Core lu (une source suivie).
    fn ptp_locked(&self) -> bool {
        self.trackers
            .lock()
            .unwrap()
            .values()
            .any(|t| t.track.lock().unwrap().snap["ptp"]["locked"] == true)
    }
}

/// La cadence exacte du flux vidéo de la source (MXL), s'il y en a un.
fn video_rate(app: &App, key: &str) -> Option<Value> {
    let src = app.core.source(key).ok()?;
    let v = app
        .mxl()?
        .video_of(crate::core::flow_of(src.video.as_deref()?))?;
    let r = rate::VideoRate::of(v.rate, v.interlaced)?;
    Some(
        json!({ "frames": r.frames, "fields": r.fields, "interlaced": r.interlaced, "fps": r.frames.as_f64(), "format": r.format(v.height), "width": v.width, "height": v.height }),
    )
}

/// Le format de la vidéo de la source (MXL) pour l'analyseur.
fn video_fmt(app: &App, key: &str) -> packets::VideoFmt {
    let Some(v) = app.core.source(key).ok().and_then(|src| {
        app.mxl()?
            .video_of(crate::core::flow_of(src.video.as_deref()?))
    }) else {
        return packets::VideoFmt::default();
    };
    packets::VideoFmt {
        height: Some(v.height),
        interlaced: v.interlaced,
        frames: rate::VideoRate::of(v.rate, v.interlaced).map(|r| (r.frames.num, r.frames.den)),
    }
}

// ---------- L'API ----------

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/api/instrument/flows", get(flows))
        .route("/api/instrument/runtime", get(runtime))
        .route(
            "/api/instrument/captures",
            get(list_captures)
                .post(start_capture)
                .delete(delete_capture),
        )
        .route("/api/instrument/captures/stop", post(stop_capture))
        .route("/api/instrument/captures/file", get(capture_file))
        .route("/api/instrument/packets", get(packets_of))
        .route("/api/instrument/essences", get(essences_of))
        .route("/api/instrument/ptp/neighbors", get(neighbors))
        .route(
            "/api/instrument/canvas",
            get(canvas::get_layouts).put(canvas::put_layouts),
        )
        .route("/api/instrument/widgets", get(widgets::services))
        .route("/api/instrument/widgets/data", get(widgets::data))
        .route("/jsapi/jsapi.mjs", get(widgets::module))
}

#[derive(Deserialize)]
struct Pick {
    source: String,
    window: Option<i64>,
}

/// Les mesures LIVE d'une source : par flux et par chemin, et le PTP.
async fn flows(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        let t = s2.instruments.tracker(&s2, &q.source);
        if let Some(w) = q.window {
            t.window_ms
                .store(w.clamp(1, KEEP_S) * 1000, Ordering::Relaxed);
        }
        let mut v = t.track.lock().unwrap().snap.clone();
        let (tried, error) = t.tried.lock().unwrap().clone();
        if v.is_null() {
            // Pas encore de lecture réussie : rien à montrer, pas de zéros.
            v = json!({ "provenance": "LIVE", "at": null, "flows": [], "ptp": null });
        }
        v["source"] = json!(q.source);
        v["readAt"] = json!((tried > 0).then_some(tried));
        v["core"] = json!({ "ok": error.is_none() && tried > 0, "error": error });
        v["now"] = json!(now_ms());
        v
    })
    .await?;
    Ok(Json(v))
}

/// Ce que cette machine permet en LIVE : le Core répond, MXL est ouvert, la capture brute
/// (CAP_NET_RAW) est possible. Bloquant (appel au Core).
pub struct Machine {
    pub core: bool,
    pub mxl: bool,
    pub raw: bool,
    /// L'heure d'arrivée de chaque paquet : None si mesurable, sinon le motif.
    pub packets: Option<String>,
}

pub fn machine(s: &App) -> Machine {
    let core = s.core.sources().is_ok();
    let raw = unsafe {
        let fd = libc::socket(libc::AF_PACKET, libc::SOCK_RAW | libc::SOCK_CLOEXEC, 0);
        if fd >= 0 {
            libc::close(fd);
        }
        fd >= 0
    };
    let shared = s.core.shared().ok();
    let packets = if raw {
        packets::packets_reason(shared.as_deref())
    } else {
        Some(CAPTURE_REASON.to_string())
    };
    Machine {
        core,
        mxl: s.mxl().is_some(),
        raw,
        packets,
    }
}

/// Ce que cette machine permet en LIVE (au moment de la demande).
async fn runtime(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        let m = machine(&s2);
        json!({
            "now": now_ms(),
            "core": m.core,
            "mxl": m.mxl,
            "capture": { "ok": m.raw, "reason": if m.raw { Value::Null } else { json!(CAPTURE_REASON) } },
            "packets": { "ok": m.packets.is_none(), "reason": m.packets },
            "captureStore": capture::STORE_BYTES,
            "captureUsed": s2.instruments.captures.used(),
        })
    })
    .await?;
    Ok(Json(v))
}

pub const CAPTURE_REASON: &str = "Capture needs the CAP_NET_RAW capability (strata-probe)";

/// Les captures.
async fn list_captures(State(s): State<Arc<App>>, me: User) -> Json<Value> {
    let c = &s.instruments.captures;
    // `mine` : il peut l'arrêter et la supprimer.
    let jobs: Vec<Value> = c
        .list()
        .iter()
        .map(|j| {
            let mut v = json!(j);
            v["mine"] = json!(may_end(&s, &me, j.id).is_ok());
            v
        })
        .collect();
    Json(json!({ "jobs": jobs, "used": c.used(), "store": capture::STORE_BYTES, "now": now_ms() }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewCapture {
    source: String,
    /// Les flux choisis : (id du flux, chemin).
    flows: Vec<(String, String)>,
    #[serde(flatten)]
    opts: capture::Opts,
}

/// Arrêter et supprimer une capture : la sienne avec le droit d'en lancer, celles des autres (et
/// celles d'avant un redémarrage) avec le leur.
fn may_end(s: &App, me: &User, id: u64) -> ApiResult<()> {
    let mine = s.instruments.captures.owned(id, &me.id);
    me.need(if mine && me.can(user::CAPTURE) {
        user::CAPTURE
    } else {
        user::CAPTURE_DELETE
    })
}

/// Une capture : les adresses des flux viennent du Core (pas du navigateur).
async fn start_capture(
    State(s): State<Arc<App>>,
    me: User,
    Json(n): Json<NewCapture>,
) -> ApiResult<Json<Value>> {
    me.need(user::CAPTURE)?;
    let s2 = s.clone();
    let job = blocking(move || {
        if s2.core.closed(&n.source) {
            return Err((
                StatusCode::CONFLICT,
                "this input is off or disconnected in the Core".into(),
            ));
        }
        let st = s2
            .core
            .status(&n.source)
            .map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
        let label = st["source"]["label"]
            .as_str()
            .unwrap_or(&n.source)
            .to_string();
        let flows = st["ip"]["flows"].as_array().cloned().unwrap_or_default();
        let mut targets = Vec::new();
        for (id, path) in &n.flows {
            let f = flows
                .iter()
                .find(|f| f["id"] == id.as_str())
                .ok_or((StatusCode::BAD_REQUEST, format!("no flow {id}")))?;
            let addr = match path.as_str() {
                "Primary" => f["red"].as_str(),
                "Secondary" => f["blue"].as_str(),
                _ => None,
            }
            .ok_or((StatusCode::BAD_REQUEST, format!("no {path} path for {id}")))?;
            targets.push(capture::Target {
                flow: id.clone(),
                name: f["name"].as_str().unwrap_or(id).to_string(),
                path: path.clone(),
                addr: addr.to_string(),
                video: essence(f) == "video",
            });
        }
        let job = s2
            .instruments
            .captures
            .start(&n.source, &label, targets, n.opts, &me.id)
            .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
        tracing::info!("capture {} started by {}", job.name, me.name);
        Ok::<_, (StatusCode, String)>(job)
    })
    .await??;
    Ok(Json(json!(job)))
}

#[derive(Deserialize)]
struct JobId {
    id: u64,
}

async fn stop_capture(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<JobId>,
) -> ApiResult<StatusCode> {
    may_end(&s, &me, q.id)?;
    if s.instruments.captures.stop(q.id) {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err((StatusCode::NOT_FOUND, "no running capture".into()))
    }
}

async fn delete_capture(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<JobId>,
) -> ApiResult<StatusCode> {
    may_end(&s, &me, q.id)?;
    s.instruments
        .captures
        .delete(q.id)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok(StatusCode::NO_CONTENT)
}

/// Le fichier pcap d'une capture terminée, en téléchargement.
async fn capture_file(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<JobId>,
) -> ApiResult<impl IntoResponse> {
    me.need(user::CAPTURE_FILE)?;
    let (path, name) = s
        .instruments
        .captures
        .file(q.id)
        .ok_or((StatusCode::NOT_FOUND, "no such capture".to_string()))?;
    let file = tokio::fs::File::open(&path)
        .await
        .map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))?;
    let len = file.metadata().await.map(|m| m.len()).unwrap_or(0);
    let body = futures_util::stream::unfold(file, |mut f| async move {
        use tokio::io::AsyncReadExt;
        let mut buf = vec![0u8; 256 * 1024];
        match f.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(buf)), f))
            }
            Err(e) => Some((Err(e), f)),
        }
    });
    Ok((
        [
            (
                header::CONTENT_TYPE,
                "application/vnd.tcpdump.pcap".to_string(),
            ),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{name}\""),
            ),
            (header::CONTENT_LENGTH, len.to_string()),
            (header::CACHE_CONTROL, "no-store".to_string()),
        ],
        axum::body::Body::from_stream(body),
    ))
}

#[derive(Deserialize)]
struct PacketsQuery {
    source: String,
    window: Option<i64>,
    /// Le flux dont on veut le nuage Packet Flow.
    cloud: Option<String>,
    /// L'instant (`at`) de la réponse d'avant : les courbes ne donnent que la suite.
    since: Option<i64>,
}

/// Ce que l'analyseur passif mesure d'une source (par flux et par chemin).
async fn packets_of(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<PacketsQuery>,
) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        // Le suivi de la source fait tourner l'analyseur.
        s2.instruments.tracker(&s2, &q.source);
        let w = q.window.unwrap_or(WINDOW_S).clamp(1, KEEP_S);
        let mut v = match s2.instruments.monitor(&q.source) {
            Some(m) => {
                m.touch();
                m.snapshot(w, q.cloud.as_deref(), q.since)
            }
            None => json!({ "provenance": "LIVE", "at": null, "legs": [], "pairs": [] }),
        };
        let shared = s2.core.shared().ok();
        let reason = if packets::raw_ok() {
            packets::packets_reason(shared.as_deref())
        } else {
            Some(CAPTURE_REASON.to_string())
        };
        v["source"] = json!(q.source);
        v["available"] = json!(reason.is_none());
        v["reason"] = json!(reason);
        v["now"] = json!(now_ms());
        v
    })
    .await?;
    Ok(Json(v))
}

/// Les données lues dans les paquets : ANC (ST 2110-40), audio (ST 337, Dolby E, S-ADM ST 2116),
/// ST 2110-41 (S-ADM ST 2127), JPEG XS (TR-08, TR-07).
async fn essences_of(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        s2.instruments.tracker(&s2, &q.source);
        let profile = s2.settings().caps.document;
        let mut v = match s2.instruments.monitor(&q.source) {
            Some(m) => {
                m.touch();
                m.essences(&profile)
            }
            None => json!({ "provenance": "LIVE", "at": null, "anc": [], "audio": [], "fast": [], "jxs": [] }),
        };
        v["source"] = json!(q.source);
        v["now"] = json!(now_ms());
        v["dolbyAudio"] = json!({ "decoded": false, "reason": "Dolby E / ED2 audio decoding needs a Dolby licence (not installed)" });
        v
    })
    .await?;
    Ok(Json(v))
}

/// Les horloges PTP voisines vues sur les interfaces média et PTP.
async fn neighbors(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let s2 = s.clone();
    let v = blocking(move || {
        if !packets::raw_ok() {
            return json!({ "provenance": "LIVE", "at": null, "clocks": [], "available": false, "reason": CAPTURE_REASON });
        }
        let shared = s2.core.shared().ok();
        let ([m1, m2], p) = packets::media_ifaces(shared.as_deref());
        let mut ifaces: Vec<(String, i32)> = [m1, m2, p]
            .into_iter()
            .flatten()
            .filter_map(|n| packets::ring::ifindex(&n).map(|i| (n, i)))
            .collect();
        ifaces.sort();
        ifaces.dedup();
        if ifaces.is_empty() {
            ifaces.push(("any".into(), 0));
        }
        let n = {
            let mut slot = s2.instruments.neighbors.lock().unwrap();
            match slot.as_ref() {
                Some(n) if !n.done.load(Ordering::Relaxed) => n.clone(),
                _ => {
                    let n = packets::Neighbors::start(ifaces);
                    *slot = Some(n.clone());
                    n
                }
            }
        };
        n.touch(s2.instruments.ptp_locked());
        let mut v = n.snapshot();
        v["available"] = json!(true);
        v
    })
    .await?;
    Ok(Json(v))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Des compteurs établis : le branchement est passé depuis longtemps.
    struct Rig {
        l: Ledger,
        at: Instant,
        t: Track,
    }

    impl Rig {
        fn new(first: &Value) -> Rig {
            let at = Instant::now() - Duration::from_secs(20);
            let mut l = Ledger::default();
            l.read(at, first);
            Rig {
                l,
                at: at + Duration::from_secs(6),
                t: Track::default(),
            }
        }

        fn read(&mut self, st: Option<&Value>, t: i64) -> Value {
            if let Some(st) = st {
                self.l.read(self.at + Duration::from_millis(t as u64), st);
            }
            self.t.read(st, &self.l, t, 60_000, None)
        }
    }

    fn status(
        packets: [u64; 2],
        lost: [u64; 2],
        unrec: u64,
        locked: bool,
        late: Option<f64>,
    ) -> Value {
        json!({
            "ptp": { "locked": locked, "offsetNs": 12.0, "pathDelayNs": 800.0, "portState": "SLAVE" },
            "ip": { "redundant": true, "flows": [{
                "id": "cam1", "name": "CAM 1", "standard": "2110-20", "essence": "video",
                "red": "239.0.0.1:5004", "blue": "239.1.0.1:5004",
                "io": { "state": "running", "packets": packets[0], "lost": lost[0] + lost[1], "unrecovered": unrec,
                    "legs": [{ "packets": packets[0], "lost": lost[0], "mbps": 2600.0 }, { "packets": packets[1], "lost": lost[1], "mbps": 2600.0 }],
                    "rtpLateUs": late, "wrongSsrc": 0, "wrongPt": 0, "redundant": 5, "format": "1080p50" }
            }]}
        })
    }

    #[test]
    fn per_path_counters_are_interval_and_total() {
        let mut t = Rig::new(&status([5, 5], [0, 0], 0, true, None));
        let a = t.read(Some(&status([1000, 1000], [0, 0], 0, true, Some(900.0))), 0);
        let f = &a["flows"][0];
        // La première lecture : des totaux, pas d'intervalle (ni débit de paquets).
        assert_eq!(f["paths"][0]["packets"]["total"], 1000);
        assert!(f["paths"][0]["packets"]["interval"].is_null());
        assert!(f["paths"][0]["pps"]["last"].is_null());
        assert_eq!(f["standard"], "ST 2110-20");
        // Une perte sur Secondary, rattrapée par Primary : la sortie reste propre.
        let b = t.read(
            Some(&status([2000, 1997], [0, 3], 0, true, Some(910.0))),
            1000,
        );
        assert_eq!(b["ptp"]["offsetSeries"].as_array().map(Vec::len), Some(2));
        let f = &b["flows"][0];
        assert_eq!(f["paths"][1]["lost"]["interval"], 3);
        assert_eq!(f["paths"][1]["state"], "loss");
        assert_eq!(f["paths"][0]["state"], "ok");
        assert_eq!(f["output"]["interval"], 0);
        assert_eq!(f["paths"][0]["pps"]["last"], 1000.0);
        assert_eq!(b["dtMs"], 1000);
        // Une perte commune : la sortie est atteinte.
        let c = t.read(
            Some(&status([2999, 2996], [1, 4], 1, true, Some(905.0))),
            2000,
        );
        assert_eq!(c["flows"][0]["output"]["interval"], 1);
        assert_eq!(c["flows"][0]["output"]["total"], 1);
        // Le délai : moyenne des valeurs de la fenêtre (la première lecture n'a pas de signal établi).
        assert_eq!(c["flows"][0]["delayUs"]["last"], 905.0);
        assert_eq!(c["flows"][0]["delayUs"]["avg"], 907.5);
        assert_eq!(c["flows"][0]["delayUs"]["n"], 2);
    }

    #[test]
    fn no_core_answer_keeps_the_last_measure_with_its_time() {
        let mut t = Rig::new(&status([5, 5], [0, 0], 0, true, None));
        let a = t.read(Some(&status([10, 10], [0, 0], 0, true, None)), 5_000);
        let b = t.read(None, 9_000);
        // Le même instant : l'interface voit une mesure qui vieillit, pas une mesure fraîche.
        assert_eq!(a["at"], 5_000);
        assert_eq!(b["at"], 5_000);
    }

    #[test]
    fn delay_is_invalid_without_ptp_and_no_signal_is_not_zero() {
        let mut t = Rig::new(&status([5, 5], [0, 0], 0, true, None));
        t.read(Some(&status([10, 10], [0, 0], 0, false, Some(900.0))), 0);
        let b = t.read(Some(&status([20, 20], [0, 0], 0, false, Some(900.0))), 1000);
        assert_eq!(b["flows"][0]["delayValid"], false);
        assert!(b["flows"][0]["delayUs"]["avg"].is_null());
        // Une lecture inchangée : le Core n'a pas encore mis ses compteurs à jour, pas une coupure.
        let c = t.read(Some(&status([20, 20], [0, 0], 0, true, Some(900.0))), 2000);
        assert_eq!(c["flows"][0]["signal"], true);
        assert_eq!(c["flows"][0]["paths"][0]["state"], "ok");
        // Deux de suite, plus rien n'arrive : pas de signal, débit de paquets à 0, délai absent.
        let c = t.read(Some(&status([20, 20], [0, 0], 0, true, Some(900.0))), 3000);
        let f = &c["flows"][0];
        assert_eq!(f["signal"], false);
        assert!(f["signalSince"].is_null());
        assert_eq!(f["paths"][0]["state"], "down");
        assert_eq!(f["paths"][0]["pps"]["last"], 0.0);
        assert!(f["delayUs"]["last"].is_null());
    }

    #[test]
    fn a_late_counter_does_not_double_the_rate() {
        let mut t = Rig::new(&status([5, 5], [0, 0], 0, true, None));
        t.read(Some(&status([1000, 1000], [0, 0], 0, true, None)), 0);
        t.read(Some(&status([1000, 1000], [0, 0], 0, true, None)), 1000);
        let c = t.read(Some(&status([3000, 3000], [0, 0], 0, true, None)), 2000);
        assert_eq!(c["flows"][0]["paths"][0]["pps"]["last"], 1000.0);
        // Le Core dit le flux arrêté : tout de suite une coupure.
        let mut st = status([3000, 3000], [0, 0], 0, true, None);
        st["ip"]["flows"][0]["io"]["state"] = json!("idle");
        let d = t.read(Some(&st), 3000);
        assert_eq!(d["flows"][0]["signal"], false);
        assert_eq!(d["flows"][0]["paths"][0]["state"], "down");
    }

    #[test]
    fn a_reopened_flow_resets_its_interval() {
        let mut t = Rig::new(&status([5, 5], [0, 0], 0, true, None));
        t.read(Some(&status([5000, 5000], [0, 0], 0, true, None)), 0);
        let b = t.read(Some(&status([40, 40], [0, 0], 0, true, None)), 1000);
        let p = &b["flows"][0]["paths"][0]["packets"];
        assert!(p["interval"].is_null());
        assert_eq!(p["reset"], true);
    }

    #[test]
    fn essences_by_standard() {
        assert_eq!(essence(&json!({ "standard": "2110-30" })), "audio");
        assert_eq!(essence(&json!({ "essence": "data" })), "anc");
        assert_eq!(essence(&json!({ "standard": "2110-22" })), "video");
    }
}
