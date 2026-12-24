//! L'analyseur passif de Probe : les paquets des flux de la source suivie, lus en continu sur les
//! interfaces de la machine (anneau AF_PACKET / PACKET_MMAP, horodatage du noyau ou de la carte,
//! groupes multicast rejoints sur l'interface média de chaque chemin, filtre BPF par groupe).
//! Il tourne tant que la vue demande la source (arrêté 15 s après), avec un budget de CPU : au-delà,
//! la vidéo est échantillonnée (une image sur 2, 4, 8, 16 analysée ; les autres comptées) et la
//! réponse le dit. Il donne par flux et par chemin l'IAT, TTL, DSCP, IP et MAC source, SSRC, PT,
//! ST 2110-21 (CMax, VRX, TRO, conformité N / NL / W), le nuage Packet Flow, l'écart entre chemins
//! ST 2022-7 ; l'ANC décodé (RFC 8331 + registre), les données audio (ST 337, Dolby E, S-ADM
//! ST 2116), ST 2110-41 (S-ADM ST 2127), JPEG XS (TR-08, TR-07). Et à part : les horloges PTP
//! voisines (ports 319 / 320).
//!
//! Quand le Core reçoit en DPDK ou AF_XDP, le noyau ne voit pas les paquets : l'analyseur le dit
//! (matériel absent, motif précis par interface) et ne mesure rien.
pub mod aes3;
pub mod anc;
pub mod jxs;
pub mod leg;
pub mod model21;
pub mod ptp;
pub mod ring;
pub mod sadm;

use crate::instrument::capture::{parse_addr, parse_udp};
use leg::{Ctx, Kind, Leg, PathDiff};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::Ipv4Addr,
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

/// Le budget de CPU de l'analyseur (part d'un cœur), `STRATA_PROBE_PACKET_CPU` (0,05 à 4).
pub fn cpu_budget() -> f64 {
    std::env::var("STRATA_PROBE_PACKET_CPU")
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.5)
        .clamp(0.05, 4.0)
}
/// Au plus ce nombre de chemins suivis par source.
pub const MAX_LEGS: usize = 64;
const IDLE: Duration = Duration::from_secs(15);

fn now_ms() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

/// Un chemin d'un flux à suivre (adresse du Core).
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub flow: String,
    pub name: String,
    pub path: usize,
    pub addr: String,
    pub essence: String,
    pub standard: Option<String>,
    pub ifindex: i32,
}

/// Le format vidéo de la source (MXL ou Core).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct VideoFmt {
    pub height: Option<u32>,
    pub interlaced: bool,
    /// Images par seconde (num, den).
    pub frames: Option<(u64, u64)>,
}

/// `1080p50`, `1080i59.94` : hauteur, entrelacé, images par seconde exactes.
pub fn parse_format(s: &str) -> Option<VideoFmt> {
    let k = s.find(['p', 'i'])?;
    let height: u32 = s[..k].parse().ok()?;
    let interlaced = &s[k..k + 1] == "i";
    let r = &s[k + 1..];
    let rate = match r {
        "23.98" | "23.976" => (24000, 1001),
        "29.97" => (30000, 1001),
        "47.95" => (48000, 1001),
        "59.94" => (60000, 1001),
        "119.88" => (120000, 1001),
        x => (x.parse::<u64>().ok()?, 1),
    };
    // Entrelacé : le libellé donne les trames.
    let frames = if interlaced {
        (rate.0, rate.1 * 2)
    } else {
        rate
    };
    Some(VideoFmt {
        height: Some(height),
        interlaced,
        frames: Some(frames),
    })
}

/// Ce que le suivi de la source (tracker) donne à l'analyseur chaque seconde.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Config {
    pub targets: Vec<Target>,
    pub locked: bool,
    pub video: VideoFmt,
    /// Le Core compte des paquets sur ces chemins (flux, chemin) dans la dernière seconde.
    pub core_active: Vec<(String, usize)>,
    pub blind: Vec<(usize, String)>,
}

struct State {
    legs: Vec<Leg>,
    index: HashMap<(Ipv4Addr, u16, i32), usize>,
    by_addr: HashMap<(Ipv4Addr, u16), Vec<usize>>,
    pairs: HashMap<String, PathDiff>,
    last21: HashMap<usize, Value>,
    hw: Option<bool>,
    drops: u64,
    error: Option<String>,
    cpu: f64,
    sample: u64,
    tick: i64,
}

pub struct Monitor {
    cfg: Mutex<Config>,
    changed: AtomicBool,
    /// Combien attendent l'état pour le lire.
    readers: AtomicU32,
    stop: AtomicBool,
    pub done: AtomicBool,
    seen: Mutex<Instant>,
    state: Mutex<State>,
    started: i64,
}

impl Monitor {
    pub fn new() -> Arc<Monitor> {
        Arc::new(Monitor {
            cfg: Mutex::new(Config::default()),
            changed: AtomicBool::new(true),
            readers: AtomicU32::new(0),
            stop: AtomicBool::new(false),
            done: AtomicBool::new(true),
            seen: Mutex::new(Instant::now()),
            state: Mutex::new(State {
                legs: Vec::new(),
                index: HashMap::new(),
                by_addr: HashMap::new(),
                pairs: HashMap::new(),
                last21: HashMap::new(),
                hw: None,
                drops: 0,
                error: None,
                cpu: 0.0,
                sample: 1,
                tick: 0,
            }),
            started: now_ms(),
        })
    }

    /// Ses courbes (deux minutes) disent encore quelque chose.
    pub fn worth_keeping(&self) -> bool {
        !self.stop.load(Ordering::Relaxed)
            && self.seen.lock().unwrap().elapsed() < Duration::from_secs(120)
    }

    pub fn touch(&self) {
        *self.seen.lock().unwrap() = Instant::now();
    }

    pub fn configure(&self, c: Config) {
        let mut cur = self.cfg.lock().unwrap();
        if cur.targets != c.targets {
            self.changed.store(true, Ordering::Relaxed);
        }
        *cur = c;
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }

    /// Le fil de lecture (démarré, ou repris après un arrêt : les courbes gardent un trou).
    pub fn spawn(self: &Arc<Self>, key: &str) {
        self.touch();
        {
            let mut st = self.state.lock().unwrap();
            st.legs.iter_mut().for_each(Leg::resume);
            st.pairs.clear();
        }
        self.changed.store(true, Ordering::Relaxed);
        let me = self.clone();
        let _ = std::thread::Builder::new()
            .name(format!("pkt-{key}"))
            .spawn(move || {
                me.run();
                me.done.store(true, Ordering::Relaxed);
            });
    }

    fn ctx(&self, cfg: &Config, sample: u64) -> Ctx {
        let v = cfg.video;
        let rate = v
            .frames
            .map(|f| if v.interlaced { (f.0 * 2, f.1) } else { f });
        Ctx {
            locked: cfg.locked,
            raster: v.height.and_then(|h| model21::raster(h, v.interlaced)),
            rate,
            sample,
        }
    }

    fn rebuild(&self, cfg: &Config) -> Result<Option<ring::Ring>, String> {
        let mut st = self.state.lock().unwrap();
        let old: HashMap<(String, usize), Leg> = std::mem::take(&mut st.legs)
            .into_iter()
            .map(|l| ((l.flow.clone(), l.path), l))
            .collect();
        let mut old = old;
        st.index.clear();
        st.by_addr.clear();
        let mut dsts: HashMap<Ipv4Addr, u32> = HashMap::new();
        let mut groups = Vec::new();
        for t in cfg.targets.iter().take(MAX_LEGS) {
            let Some((ip, port)) = parse_addr(&t.addr) else {
                continue;
            };
            let leg = old.remove(&(t.flow.clone(), t.path)).unwrap_or_else(|| {
                Leg::new(
                    &t.flow,
                    &t.name,
                    t.path,
                    &t.addr,
                    &t.essence,
                    t.standard.clone(),
                )
            });
            let k = st.legs.len();
            st.index.insert((ip, port, t.ifindex), k);
            st.by_addr.entry((ip, port)).or_default().push(k);
            let l = leg::snaplen(leg.kind);
            let e = dsts.entry(ip).or_insert(l);
            *e = (*e).max(l);
            groups.push((ip, t.ifindex));
            st.legs.push(leg);
        }
        st.pairs
            .retain(|f, _| cfg.targets.iter().any(|t| &t.flow == f && t.path == 1));
        if dsts.is_empty() {
            return Ok(None);
        }
        let dsts: Vec<(Ipv4Addr, u32)> = dsts.into_iter().collect();
        ring::Ring::open(&ring::filter(&dsts, false), &groups).map(Some)
    }

    fn run(&self) {
        let tai = ring::tai_offset_s() * 1_000_000_000;
        let budget = cpu_budget();
        let mut sock: Option<ring::Ring> = None;
        let (mut cpu0, mut wall0) = (ring::thread_cpu_ns(), Instant::now());
        let mut over = 0u32;
        let mut under = 0u32;
        while !self.stop.load(Ordering::Relaxed) && self.seen.lock().unwrap().elapsed() < IDLE {
            if self.changed.swap(false, Ordering::Relaxed) {
                let cfg = self.cfg.lock().unwrap().clone();
                sock = None;
                match self.rebuild(&cfg) {
                    Ok(s) => {
                        sock = s;
                        self.state.lock().unwrap().error = None;
                    }
                    Err(e) => {
                        self.state.lock().unwrap().error = Some(e);
                    }
                }
            }
            let Some(r) = sock.as_mut() else {
                std::thread::sleep(Duration::from_millis(200));
                continue;
            };
            // L'attente se fait sans tenir l'état : ceux qui le lisent (les courbes) passent aussitôt.
            r.wait(50);
            let t0 = Instant::now();
            while self.readers.load(Ordering::Relaxed) > 0 && t0.elapsed().as_millis() < 5 {
                std::thread::sleep(Duration::from_micros(100));
            }
            let cfg = self.cfg.lock().unwrap().clone();
            let sample = self.state.lock().unwrap().sample;
            let ctx = self.ctx(&cfg, sample);
            let mut st = self.state.lock().unwrap();
            let res = r.poll(0, |p| st.packet(&p, tai, &ctx));
            if let Err(e) = res {
                st.error = Some(e);
                drop(st);
                sock = None;
                std::thread::sleep(Duration::from_millis(500));
                self.changed.store(true, Ordering::Relaxed);
                continue;
            }
            let now = now_ms();
            if now - st.tick >= 1000 {
                st.tick = now;
                // Des paquets que Probe n'a pas pu lire à temps (sa file pleine) : les trous de cette
                // seconde sont les siens, pas ceux du flux.
                let missed = r.drops().unwrap_or(0);
                st.drops += missed;
                if missed > 0 {
                    st.legs.iter_mut().for_each(|l| l.forgive(now - 1_500));
                }
                for i in 0..st.legs.len() {
                    if let Some(v) = st.legs[i].tick21(now, &ctx) {
                        st.last21.insert(i, v);
                    }
                }
                // Le budget : la part de CPU de ce fil sur la dernière seconde.
                let cpu = ring::thread_cpu_ns();
                let used = (cpu - cpu0) as f64 / wall0.elapsed().as_nanos().max(1) as f64;
                cpu0 = cpu;
                wall0 = Instant::now();
                st.cpu = used;
                if used > budget {
                    over += 1;
                    under = 0;
                    if over >= 2 && st.sample < 16 {
                        st.sample *= 2;
                        over = 0;
                    }
                } else {
                    over = 0;
                    if used < budget * 0.4 {
                        under += 1;
                        if under >= 10 && st.sample > 1 {
                            st.sample /= 2;
                            under = 0;
                        }
                    }
                }
            }
        }
    }

    /// L'état, pour le lire : le fil de lecture laisse la place.
    fn look(&self) -> std::sync::MutexGuard<'_, State> {
        self.readers.fetch_add(1, Ordering::Relaxed);
        let g = self.state.lock().unwrap();
        self.readers.fetch_sub(1, Ordering::Relaxed);
        g
    }

    /// Ce que l'analyseur mesure (`cloud` : le flux dont on veut le nuage Packet Flow ; `since` :
    /// seulement la suite des courbes).
    pub fn snapshot(&self, window_s: i64, cloud: Option<&str>, since: Option<i64>) -> Value {
        let cfg = self.cfg.lock().unwrap().clone();
        let st = self.look();
        let ctx = self.ctx(&cfg, st.sample);
        let now = now_ms();
        let legs: Vec<Value> = st
            .legs
            .iter()
            .enumerate()
            .map(|(i, l)| {
                let mut v = l.snapshot(now, window_s, &ctx, st.last21.get(&i), cloud == Some(l.flow.as_str()), since);
                let core = cfg.core_active.contains(&(l.flow.clone(), l.path));
                let blind = cfg.blind.iter().find(|(p, _)| *p == l.path).map(|b| b.1.clone());
                v["state"] = json!(if v["seen"] == true {
                    "ok"
                } else if blind.is_some() {
                    "blind"
                } else if core && now - self.started > 3000 {
                    "notVisible"
                } else {
                    "noPackets"
                });
                v["reason"] = json!(blind.or_else(|| (v["state"] == "notVisible").then(|| {
                    "The Core counts packets that the kernel does not see (DPDK or AF_XDP on this path)".to_string()
                })));
                v
            })
            .collect();
        let pairs: Vec<Value> = st
            .pairs
            .iter()
            .map(|(f, d)| {
                let mut v = d.snapshot(now, window_s);
                v["flow"] = json!(f);
                v
            })
            .collect();
        json!({
            "provenance": "LIVE",
            "at": now,
            "since": self.started,
            "windowS": window_s,
            "partial": since.is_some(),
            "ptpLocked": cfg.locked,
            "timestamps": st.hw.map(|h| if h { "hardware" } else { "kernel" }),
            "localDrops": st.drops,
            "error": st.error,
            "budget": { "cpuLimit": cpu_budget(), "cpu": st.cpu, "sampling": st.sample, "maxLegs": MAX_LEGS, "legs": st.legs.len() },
            "legs": legs,
            "pairs": pairs,
        })
    }

    /// Les données (ANC, audio, ST 2110-41, JPEG XS) par flux et chemin.
    pub fn essences(&self, profile: &str) -> Value {
        let cfg = self.cfg.lock().unwrap().clone();
        let st = self.look();
        let now = now_ms();
        let rate = cfg.video.frames;
        let lines = cfg
            .video
            .height
            .and_then(|h| model21::raster(h, cfg.video.interlaced))
            .map(|r| r.total);
        let (mut anc, mut audio, mut fast, mut jxs) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for l in &st.legs {
            let id = json!({ "flow": l.flow, "name": l.name, "path": if l.path == 0 { "Primary" } else { "Secondary" }, "address": l.addr, "lastAt": l.last_ms });
            let with = |mut v: Value| {
                for (k, x) in id.as_object().into_iter().flatten() {
                    v[k] = x.clone();
                }
                v
            };
            if let Some(a) = &l.anc {
                let (rows, unknown) = a.snapshot(now, profile);
                anc.push(with(json!({ "packets": a.packets, "malformed": a.malformed, "lost": l.seq.lost, "types": rows, "unpublished": unknown })));
            }
            if let Some(a) = &l.audio {
                audio.push(with(a.snapshot(rate, lines, profile)));
            }
            if let Some(f) = &l.fast {
                fast.push(with(json!({ "items": f.items, "dataItemType": f.data_type, "errors": f.errors, "sadm": f.sadm, "sadmContainer": f.container })));
            }
            if let Some(t) = &l.tr08 {
                jxs.push(with(t.snapshot()));
            }
            if let Some(t) = &l.tr07 {
                jxs.push(with(t.snapshot()));
            }
        }
        json!({ "provenance": "LIVE", "at": now, "anc": anc, "audio": audio, "fast": fast, "jxs": jxs })
    }
}

impl State {
    fn packet(&mut self, p: &ring::Pkt, tai_off: i64, ctx: &Ctx) {
        let Some(u) = parse_udp(p.data) else { return };
        self.hw = Some(self.hw.unwrap_or(false) || p.hw);
        // Les horloges : la carte donne le temps PTP (TAI), le noyau le temps UTC.
        let (tai, utc) = if p.hw {
            (p.ns, p.ns as i64 - tai_off)
        } else {
            ((p.ns as i64 + tai_off) as u64, p.ns as i64)
        };
        let ms = utc.div_euclid(1_000_000);
        let k = match self.index.get(&(u.dst, u.dport, p.ifindex)) {
            Some(k) => *k,
            None => match self.by_addr.get(&(u.dst, u.dport)) {
                // Un seul chemin à cette adresse : quelle que soit l'interface.
                Some(v) if v.len() == 1 => v[0],
                // Deux chemins à la même adresse, sur une interface inconnue : on ne choisit pas.
                _ => return,
            },
        };
        let leg = &mut self.legs[k];
        let payload = &p.data[u.payload.min(p.data.len())..];
        // MPEG-TS (TR-07) : en UDP direct ou après un en-tête RTP.
        if payload.first() == Some(&0x47) && payload.len().is_multiple_of(188) {
            leg.push_ts(payload, tai);
            leg.packets += 1;
            leg.bytes += p.len as u64;
            leg.last_ms = Some(ms);
            leg.hdr = Some(u);
            return;
        }
        if let Some(o) = leg::rtp_payload(payload) {
            let b = &payload[o..];
            if b.first() == Some(&0x47)
                && b.len() >= 188
                && b.len().is_multiple_of(188)
                && leg.kind != Kind::Video20
            {
                leg.push_ts(b, tai);
            }
        }
        leg.push(p.data, p.len, &u, tai, ms, ctx);
        let (flow, path) = (leg.flow.clone(), leg.path);
        if let Some(h) = crate::instrument::rtp::header(payload) {
            let redundant = self.legs.iter().any(|l| l.flow == flow && l.path == 1);
            if redundant {
                self.pairs
                    .entry(flow)
                    .or_default()
                    .push(path, h.seq, tai, ms);
            }
        }
    }
}

// ---------- Les horloges PTP voisines ----------

pub struct Neighbors {
    stop: AtomicBool,
    pub done: AtomicBool,
    seen: Mutex<Instant>,
    table: Mutex<ptp::Table>,
    locked: AtomicBool,
    pub error: Mutex<Option<String>>,
    /// Les interfaces écoutées (nom, index).
    ifaces: Vec<(String, i32)>,
}

impl Neighbors {
    pub fn start(ifaces: Vec<(String, i32)>) -> Arc<Neighbors> {
        let n = Arc::new(Neighbors {
            stop: AtomicBool::new(false),
            done: AtomicBool::new(false),
            seen: Mutex::new(Instant::now()),
            table: Mutex::new(ptp::Table::default()),
            locked: AtomicBool::new(false),
            error: Mutex::new(None),
            ifaces,
        });
        let me = n.clone();
        let _ = std::thread::Builder::new()
            .name("ptp-neighbors".into())
            .spawn(move || {
                me.run();
                me.done.store(true, Ordering::Relaxed);
            });
        n
    }

    pub fn touch(&self, locked: bool) {
        *self.seen.lock().unwrap() = Instant::now();
        self.locked.store(locked, Ordering::Relaxed);
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }

    fn run(&self) {
        // ST 2059-2 : 224.0.1.129 (Announce, Sync, Follow_Up, Delay_Req), 224.0.0.107 (pair à pair).
        let groups: Vec<(Ipv4Addr, i32)> = self
            .ifaces
            .iter()
            .flat_map(|(_, i)| {
                [
                    (Ipv4Addr::new(224, 0, 1, 129), *i),
                    (Ipv4Addr::new(224, 0, 0, 107), *i),
                ]
            })
            .collect();
        let mut r = match ring::Ring::open(&ring::filter(&[], true), &groups) {
            Ok(r) => r,
            Err(e) => {
                *self.error.lock().unwrap() = Some(e);
                return;
            }
        };
        let tai = ring::tai_offset_s() * 1_000_000_000;
        let names: HashMap<i32, String> =
            self.ifaces.iter().map(|(n, i)| (*i, n.clone())).collect();
        while !self.stop.load(Ordering::Relaxed) && self.seen.lock().unwrap().elapsed() < IDLE {
            let locked = self.locked.load(Ordering::Relaxed);
            // La table n'est prise que le temps d'un paquet : tenue pendant l'attente, elle serait
            // reprise aussitôt et la page attendrait sa réponse des secondes durant.
            let res = r.poll(200, |p| {
                let Some(u) = parse_udp(p.data) else { return };
                if !matches!(u.dport, 319 | 320) {
                    return;
                }
                let at = if p.hw {
                    p.ns
                } else {
                    (p.ns as i64 + tai) as u64
                };
                let iface = names
                    .get(&p.ifindex)
                    .cloned()
                    .unwrap_or_else(|| ifname(p.ifindex));
                self.table.lock().unwrap().push(ptp::Rx {
                    payload: &p.data[u.payload.min(p.data.len())..],
                    iface: &iface,
                    src_ip: u.src.to_string(),
                    at,
                    locked,
                });
            });
            if let Err(e) = res {
                *self.error.lock().unwrap() = Some(e);
                std::thread::sleep(Duration::from_millis(500));
            }
        }
    }

    pub fn snapshot(&self) -> Value {
        let now = {
            let mut t = libc::timespec {
                tv_sec: 0,
                tv_nsec: 0,
            };
            unsafe { libc::clock_gettime(libc::CLOCK_REALTIME, &mut t) };
            (t.tv_sec * 1_000_000_000 + t.tv_nsec + ring::tai_offset_s() * 1_000_000_000) as u64
        };
        let rows = self.table.lock().unwrap().snapshot(now);
        json!({
            "provenance": "LIVE",
            "at": now_ms(),
            "interfaces": self.ifaces.iter().map(|(n, _)| n).collect::<Vec<_>>(),
            "locked": self.locked.load(Ordering::Relaxed),
            "error": self.error.lock().unwrap().clone(),
            "clocks": rows,
        })
    }
}

fn ifname(i: i32) -> String {
    let mut buf = [0 as libc::c_char; libc::IF_NAMESIZE];
    let p = unsafe { libc::if_indextoname(i as u32, buf.as_mut_ptr()) };
    if p.is_null() {
        return format!("if{i}");
    }
    unsafe { std::ffi::CStr::from_ptr(p) }
        .to_string_lossy()
        .into_owned()
}

/// La capture brute est possible ici (CAP_NET_RAW) : vérifié une fois.
pub fn raw_ok() -> bool {
    static R: OnceLock<bool> = OnceLock::new();
    *R.get_or_init(|| unsafe {
        let fd = libc::socket(libc::AF_PACKET, libc::SOCK_RAW | libc::SOCK_CLOEXEC, 0);
        if fd >= 0 {
            libc::close(fd);
        }
        fd >= 0
    })
}

/// Les interfaces média (Primary, Secondary) et PTP du Core (`/api/hardware/shared`).
pub fn media_ifaces(shared: Option<&Value>) -> ([Option<String>; 2], Option<String>) {
    let n = |k: &str| {
        shared
            .and_then(|s| s["network"][k]["interface"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    ([n("media1"), n("media2")], n("ptp"))
}

/// Ce que le noyau voit des interfaces média : par chemin, le motif s'il ne voit rien.
/// Gardé 30 s (une commande `ip` par interface).
pub fn blind_paths(ifaces: &[Option<String>; 2]) -> Vec<(usize, String)> {
    type Blind = (Instant, [Option<String>; 2], Vec<(usize, String)>);
    static CACHE: Mutex<Option<Blind>> = Mutex::new(None);
    let mut c = CACHE.lock().unwrap();
    if let Some((t, k, v)) = c.as_ref() {
        if t.elapsed() < Duration::from_secs(30) && k == ifaces {
            return v.clone();
        }
    }
    let v: Vec<(usize, String)> = ifaces
        .iter()
        .enumerate()
        .filter_map(|(i, f)| f.as_deref().and_then(ring::kernel_blind).map(|r| (i, r)))
        .collect();
    *c = Some((Instant::now(), ifaces.clone(), v.clone()));
    v
}

/// Ce que la machine permet pour l'heure d'arrivée par paquet : None si possible, sinon le motif.
pub fn packets_reason(shared: Option<&Value>) -> Option<String> {
    if !raw_ok() {
        return Some(crate::instrument::CAPTURE_REASON.into());
    }
    let (ifaces, _) = media_ifaces(shared);
    let blind = blind_paths(&ifaces);
    // Tous les chemins configurés aveugles : rien à mesurer.
    let configured = ifaces.iter().filter(|f| f.is_some()).count();
    (configured > 0 && blind.len() == configured).then(|| {
        blind
            .into_iter()
            .map(|b| b.1)
            .collect::<Vec<_>>()
            .join("; ")
    })
}

/// La configuration de l'analyseur depuis l'état du Core d'une source.
pub fn config_of(st: &Value, video: VideoFmt, shared: Option<&Value>) -> Config {
    let (ifaces, _) = media_ifaces(shared);
    let idx = |i: usize| ifaces[i].as_deref().and_then(ring::ifindex).unwrap_or(0);
    let mut targets = Vec::new();
    let mut active = Vec::new();
    let mut fmt = video;
    for f in st["ip"]["flows"].as_array().into_iter().flatten() {
        let id = f["id"].as_str().unwrap_or("").to_string();
        let name = f["name"].as_str().unwrap_or(&id).to_string();
        let essence = crate::instrument::essence(f).to_string();
        let standard = f["standard"].as_str().map(str::to_string);
        if fmt.frames.is_none() && essence == "video" {
            if let Some(v) = f["io"]["format"].as_str().and_then(parse_format) {
                fmt = v;
            }
        }
        for (i, k) in ["red", "blue"].iter().enumerate() {
            if let Some(a) = f[*k].as_str() {
                targets.push(Target {
                    flow: id.clone(),
                    name: name.clone(),
                    path: i,
                    addr: a.to_string(),
                    essence: essence.clone(),
                    standard: standard.clone(),
                    ifindex: idx(i),
                });
            }
            if f["io"]["legs"][i]["packets"].as_u64().unwrap_or(0) > 0
                || (i == 0 && f["io"]["packets"].as_u64().unwrap_or(0) > 0)
            {
                active.push((id.clone(), i));
            }
        }
    }
    Config {
        targets,
        locked: st["ptp"]["locked"].as_bool().unwrap_or(false),
        video: fmt,
        core_active: active,
        blind: blind_paths(&ifaces),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_give_exact_rates() {
        let f = parse_format("1080i59.94").unwrap();
        assert_eq!(
            (f.height, f.interlaced, f.frames),
            (Some(1080), true, Some((60000, 2002)))
        );
        assert_eq!(parse_format("2160p50").unwrap().frames, Some((50, 1)));
        assert_eq!(
            parse_format("720p59.94").unwrap().frames,
            Some((60000, 1001))
        );
        assert!(parse_format("audio").is_none());
    }

    #[test]
    fn filter_keeps_groups_with_their_length_and_ptp() {
        let f = ring::filter(
            &[
                (Ipv4Addr::new(239, 0, 0, 1), 128),
                (Ipv4Addr::new(239, 0, 0, 2), ring::FULL),
            ],
            true,
        );
        // ret 0, puis une sortie par longueur.
        let rets: Vec<u32> = f.iter().filter(|i| i.code == 0x06).map(|i| i.k).collect();
        assert_eq!(rets, vec![0, 128, ring::FULL]);
        // Chaque saut tombe dans le programme.
        for (k, i) in f.iter().enumerate() {
            if i.code == 0x15 {
                assert!(k + 1 + (i.jt as usize) < f.len() && k + 1 + (i.jf as usize) < f.len());
            }
        }
    }

    /// Sur la boucle locale (si CAP_NET_RAW) : un train RTP régulier, son IAT et ses en-têtes.
    #[test]
    fn monitor_measures_iat_on_loopback() {
        if !raw_ok() {
            eprintln!("skipped: no CAP_NET_RAW");
            return;
        }
        let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = rx.local_addr().unwrap().port();
        let m = Monitor::new();
        m.configure(Config {
            targets: vec![Target {
                flow: "a1".into(),
                name: "A1".into(),
                path: 0,
                addr: format!("127.0.0.1:{port}"),
                essence: "audio".into(),
                standard: Some("2110-30".into()),
                ifindex: 0,
            }],
            ..Config::default()
        });
        m.spawn("test");
        std::thread::sleep(Duration::from_millis(300));
        let s = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        // 300 paquets toutes les 2 ms : 600 ms.
        let t0 = Instant::now();
        for k in 0..300u16 {
            let mut p = vec![0x80, 0x61, (k >> 8) as u8, k as u8];
            p.extend(((k as u32) * 96).to_be_bytes());
            p.extend([0, 0, 0, 9]);
            p.extend(vec![0u8; 96 * 3 * 2]);
            if k == 150 {
                continue; // une perte
            }
            s.send_to(&p, ("127.0.0.1", port)).unwrap();
            let next = Duration::from_millis(2 * (k as u64 + 1));
            if let Some(d) = next.checked_sub(t0.elapsed()) {
                std::thread::sleep(d);
            }
        }
        std::thread::sleep(Duration::from_millis(1200));
        let v = m.snapshot(60, Some("a1"), None);
        m.stop();
        let l = &v["legs"][0];
        assert_eq!(l["packets"], 299, "{v}");
        assert_eq!(l["seq"]["lost"], 1);
        assert_eq!(l["ttl"], 64);
        assert_eq!(l["srcIp"], "127.0.0.1");
        assert_eq!(l["pt"], 97);
        let avg = l["iat"]["avg"].as_f64().unwrap();
        assert!((1500.0..3000.0).contains(&avg), "avg IAT {avg} µs");
        assert!(l["iatCandles"].as_array().unwrap().len() >= 3);
        assert_eq!(v["timestamps"], "kernel");
        // L'audio : 2 canaux PCM 24 bits (96 échantillons par paquet).
        let e = m.essences("TECH_SPECS");
        assert_eq!(e["audio"][0]["channels"], 2);
        assert!(l["cloud"]["rows"].as_array().unwrap().len() >= 3);
    }

    /// Sur la boucle locale en multicast (groupes rejoints sur `lo`) : un flux vidéo ST 2022-7,
    /// Secondary envoyé avant Primary : écart entre chemins positif, ST 2110-21 mesuré.
    #[test]
    fn monitor_on_loopback_multicast_2022_7() {
        if !raw_ok() {
            eprintln!("skipped: no CAP_NET_RAW");
            return;
        }
        let lo = ring::ifindex("lo").unwrap_or(1);
        let m = Monitor::new();
        let t = |path: usize, g: &str| Target {
            flow: "v1".into(),
            name: "V1".into(),
            path,
            addr: format!("{g}:5004"),
            essence: "video".into(),
            standard: Some("2110-20".into()),
            ifindex: lo,
        };
        m.configure(Config {
            targets: vec![t(0, "239.10.0.1"), t(1, "239.11.0.1")],
            video: VideoFmt {
                height: Some(1080),
                interlaced: false,
                frames: Some((25, 1)),
            },
            ..Config::default()
        });
        m.spawn("test-mc");
        std::thread::sleep(Duration::from_millis(300));
        let s = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let fd = std::os::fd::AsRawFd::as_raw_fd(&s);
        let lo_addr = libc::in_addr {
            s_addr: u32::from(Ipv4Addr::LOCALHOST).to_be(),
        };
        unsafe {
            libc::setsockopt(
                fd,
                libc::IPPROTO_IP,
                libc::IP_MULTICAST_IF,
                &lo_addr as *const _ as *const _,
                4,
            );
        }
        let t0 = Instant::now();
        let (frames, per) = (12u32, 40u32);
        for f in 0..frames {
            for j in 0..per {
                let seq = (f * per + j) as u16;
                let mut p = vec![
                    0x80,
                    0x60 | if j == per - 1 { 0x80 } else { 0 },
                    (seq >> 8) as u8,
                    seq as u8,
                ];
                p.extend((f * 3600).to_be_bytes());
                p.extend([0, 0, 0, 7]);
                p.extend([0u8; 20]);
                s.send_to(&p, "239.11.0.1:5004").unwrap();
                s.send_to(&p, "239.10.0.1:5004").unwrap();
                // 40 paquets sur 38 ms, puis le blanc de trame : 40 ms par image.
                let next = Duration::from_micros(40_000 * f as u64 + 950 * (j as u64 + 1));
                while t0.elapsed() < next {
                    std::hint::spin_loop();
                }
            }
            while t0.elapsed() < Duration::from_millis(40 * (f as u64 + 1)) {
                std::hint::spin_loop();
            }
        }
        std::thread::sleep(Duration::from_millis(1300));
        let v = m.snapshot(60, Some("v1"), None);
        let e = m.essences("TECH_SPECS");
        m.stop();
        let n = (frames * per) as u64;
        assert_eq!(v["legs"][0]["packets"], n, "{v}");
        assert_eq!(v["legs"][1]["packets"], n);
        let pair = &v["pairs"][0];
        assert!(pair["matched"].as_u64().unwrap() >= n - 2, "{pair}");
        let d = pair["pathDiffUs"]["avg"].as_f64().unwrap();
        assert!(d > 0.0, "Secondary first: positive differential, got {d}");
        let st = &v["legs"][0]["st2110_21"];
        assert_eq!(st["absolute"], false);
        let last = &st["last"];
        assert!(last["verdict"]["cmaxPeak"].as_u64().unwrap() >= 1, "{st}");
        assert!(last["troMs"].is_null(), "no PTP: TRO is null");
        assert!(!st["series"].as_array().unwrap().is_empty());
        assert!(!v["legs"][0]["cloud"]["rows"].as_array().unwrap().is_empty());
        assert_eq!(e["jxs"].as_array().unwrap().len(), 0);
    }
}
