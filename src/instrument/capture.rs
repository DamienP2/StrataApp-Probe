//! Network › Capture en LIVE : les paquets des flux choisis, lus sur les interfaces de la machine
//! (socket AF_PACKET, horodatage du noyau à la nanoseconde), écrits en pcap.
//!
//! Ce que la machine permet seulement : il faut la capacité CAP_NET_RAW, et des flux qui passent
//! par le noyau (le Core en ST 2110 par sockets du noyau). En DPDK ou AF_XDP, les paquets ne
//! traversent pas le noyau : la capture se termine sans paquet, et le dit.
//!
//! Limites : durée (ms), images vidéo (bit marqueur RTP de fin d'image), paquets ; 0 = sans
//! limite, au moins une limite. Capture circulaire : les N derniers paquets (limite de paquets
//! exigée). Seulement les paquets en erreur : ceux dont la suite RTP est rompue (perte avant eux,
//! retard, double, nouveau SSRC). Alignement : la capture commence au premier paquet d'une image.
//! Une capture à la fois ; l'espace des captures est borné.
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    io::{BufWriter, Write},
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use super::pcap;
use super::rtp::{self, SeqTrack};

/// L'espace des captures sur le disque.
pub const STORE_BYTES: u64 = 8_000_000_000;
/// Les bornes d'une capture.
pub const MAX_TIME_MS: u64 = 600_000;
pub const MAX_PACKETS: u64 = 50_000_000;
pub const MAX_FRAMES: u64 = 100_000;
/// Les octets gardés par paquet.
pub const SNAPLEN: u32 = 9216;
const PTP_PORTS: [u16; 2] = [319, 320];

/// Un flux à capturer, sur un chemin : son adresse de destination.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub flow: String,
    pub name: String,
    pub path: String,
    pub addr: String,
    pub video: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Opts {
    pub time_ms: u64,
    pub frames: u64,
    pub packets: u64,
    pub ptp: bool,
    pub align: bool,
    pub rolling: bool,
    pub errors_only: bool,
}

/// Ce qui empêche une capture (le même texte que l'interface), ou rien.
pub fn validate(o: &Opts, targets: &[Target]) -> Result<(), String> {
    if targets.is_empty() {
        return Err("No flow selected".into());
    }
    if o.time_ms > MAX_TIME_MS {
        return Err(format!("Time limit above {} ms", MAX_TIME_MS));
    }
    if o.packets > MAX_PACKETS {
        return Err(format!("Packet limit above {MAX_PACKETS}"));
    }
    if o.frames > MAX_FRAMES {
        return Err(format!("Video frame limit above {MAX_FRAMES}"));
    }
    if o.time_ms == 0 && o.frames == 0 && o.packets == 0 {
        return Err("Set at least one limit".into());
    }
    if o.rolling && o.packets == 0 {
        return Err("Rolling capture requires a packet limit".into());
    }
    if (o.frames > 0 || o.align) && !targets.iter().any(|t| t.video) {
        return Err("No video flow selected".into());
    }
    for t in targets {
        parse_addr(&t.addr).ok_or_else(|| format!("Bad address {}", t.addr))?;
    }
    Ok(())
}

pub fn parse_addr(s: &str) -> Option<(Ipv4Addr, u16)> {
    let (ip, port) = s.rsplit_once(':')?;
    Some((ip.parse().ok()?, port.parse().ok()?))
}

// ---------- Les paquets ----------

/// Un paquet UDP/IPv4 lu dans une trame Ethernet (VLAN 802.1Q compris).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Udp {
    pub src_mac: [u8; 6],
    pub src: Ipv4Addr,
    pub dst: Ipv4Addr,
    pub sport: u16,
    pub dport: u16,
    pub ttl: u8,
    pub dscp: u8,
    /// Où commence la charge utile UDP.
    pub payload: usize,
}

pub fn parse_udp(f: &[u8]) -> Option<Udp> {
    let mut o = 12;
    let mut et = u16::from_be_bytes([*f.get(o)?, *f.get(o + 1)?]);
    while et == 0x8100 || et == 0x88a8 {
        o += 4;
        et = u16::from_be_bytes([*f.get(o)?, *f.get(o + 1)?]);
    }
    if et != 0x0800 {
        return None;
    }
    let ip = o + 2;
    let ihl = (*f.get(ip)? & 0x0f) as usize * 4;
    if *f.get(ip)? >> 4 != 4 || ihl < 20 || *f.get(ip + 9)? != 17 {
        return None;
    }
    // Un fragment autre que le premier n'a pas d'en-tête UDP.
    if u16::from_be_bytes([*f.get(ip + 6)?, *f.get(ip + 7)?]) & 0x1fff != 0 {
        return None;
    }
    let a = |k: usize| -> Option<Ipv4Addr> {
        Some(Ipv4Addr::new(
            *f.get(k)?,
            *f.get(k + 1)?,
            *f.get(k + 2)?,
            *f.get(k + 3)?,
        ))
    };
    let udp = ip + ihl;
    let mut mac = [0u8; 6];
    mac.copy_from_slice(f.get(6..12)?);
    Some(Udp {
        src_mac: mac,
        src: a(ip + 12)?,
        dst: a(ip + 16)?,
        sport: u16::from_be_bytes([*f.get(udp)?, *f.get(udp + 1)?]),
        dport: u16::from_be_bytes([*f.get(udp + 2)?, *f.get(udp + 3)?]),
        ttl: *f.get(ip + 8)?,
        dscp: *f.get(ip + 1)? >> 2,
        payload: udp + 8,
    })
}

/// Un filtre BPF classique : IPv4, UDP, vers une des adresses (ou les ports PTP).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Insn {
    pub code: u16,
    pub jt: u8,
    pub jf: u8,
    pub k: u32,
}

pub fn bpf(dsts: &[Ipv4Addr], ptp: bool) -> Vec<Insn> {
    let n = dsts.len().min(100);
    let len = 5 + n + if ptp { 5 } else { 0 } + 2;
    let (reject, accept) = (len - 2, len - 1);
    let mut v: Vec<Insn> = Vec::with_capacity(len);
    // Le saut d'une instruction (à la place `v.len()`) vers `t`.
    let to = |v: &Vec<Insn>, t: usize| (t - v.len() - 1) as u8;
    let i = |code: u16, jt: u8, jf: u8, k: u32| Insn { code, jt, jf, k };
    v.push(i(0x28, 0, 0, 12)); // ldh [12] : le type de trame
    let j = to(&v, reject);
    v.push(i(0x15, 0, j, 0x0800)); // IPv4 ?
    v.push(i(0x30, 0, 0, 23)); // ldb [23] : le protocole
    let j = to(&v, reject);
    v.push(i(0x15, 0, j, 17)); // UDP ?
    v.push(i(0x20, 0, 0, 30)); // ld [30] : l'adresse de destination
    for d in dsts.iter().take(n) {
        let j = to(&v, accept);
        v.push(i(0x15, j, 0, u32::from(*d)));
    }
    if ptp {
        v.push(i(0xb1, 0, 0, 14)); // ldxb 4*([14]&0xf) : la taille de l'en-tête IP
        v.push(i(0x48, 0, 0, 16)); // ldh [x+16] : le port de destination
        let j = to(&v, accept);
        v.push(i(0x15, j, 0, PTP_PORTS[0] as u32));
        let j = to(&v, accept);
        v.push(i(0x15, j, 0, PTP_PORTS[1] as u32));
        v.push(i(0x05, 0, 0, 0)); // ja : la suivante (rejeter)
    }
    v.push(i(0x06, 0, 0, 0)); // rejeter
    v.push(i(0x06, 0, 0, SNAPLEN)); // accepter
    debug_assert_eq!(v.len(), len);
    v
}

// ---------- Les captures ----------

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    Armed,
    Capturing,
    Writing,
    Done,
    Stopped,
    Failed,
}

/// Ce que la capture a vu d'un flux : mesuré sur ses paquets (fenêtre = la capture).
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowSeen {
    pub flow: String,
    pub name: String,
    pub path: String,
    pub packets: u64,
    pub lost: u64,
    pub late: u64,
    pub duplicates: u64,
    pub ssrc_changes: u64,
    pub frames: u64,
    pub iat_min_us: Option<f64>,
    pub iat_avg_us: Option<f64>,
    pub iat_max_us: Option<f64>,
    pub ttl: Option<u8>,
    pub dscp: Option<u8>,
    pub src: Option<String>,
    pub ssrc: Option<u32>,
    pub pt: Option<u8>,
    #[serde(skip)]
    last_ns: Option<u64>,
    #[serde(skip)]
    iat_sum_ns: u128,
    #[serde(skip)]
    iat_n: u64,
    #[serde(skip)]
    seq: SeqTrack,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: u64,
    pub name: String,
    pub source: String,
    pub targets: Vec<Target>,
    pub opts: Opts,
    pub state: JobState,
    pub started: i64,
    pub ended: Option<i64>,
    pub packets: u64,
    pub bytes: u64,
    pub error: Option<String>,
    pub note: Option<String>,
    pub flows: Vec<FlowSeen>,
    /// La capture circulaire a écarté les plus anciens.
    pub dropped: u64,
    /// Paquets perdus par la lecture (le noyau n'a pas suivi), séparés des pertes du signal.
    pub local_drops: Option<u64>,
    /// Qui l'a lancée (vide : retrouvée sur le disque après un redémarrage).
    #[serde(skip)]
    pub by: String,
}

pub struct Captures {
    dir: PathBuf,
    jobs: Mutex<Vec<Job>>,
    stops: Mutex<Vec<(u64, Arc<AtomicBool>)>>,
    next: Mutex<u64>,
}

fn now_ms() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

impl Captures {
    /// Les captures déjà sur le disque sont reprises (terminées).
    pub fn new(data_dir: &Path) -> Captures {
        let dir = data_dir.join("captures");
        let _ = std::fs::create_dir_all(&dir);
        let mut jobs = Vec::new();
        let mut id = 1;
        if let Ok(rd) = std::fs::read_dir(&dir) {
            let mut files: Vec<_> = rd
                .flatten()
                .filter(|e| e.path().extension().is_some_and(|x| x == "pcap"))
                .collect();
            files.sort_by_key(|e| e.file_name());
            for e in files {
                let meta = e.metadata().ok();
                let at = meta
                    .as_ref()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_millis() as i64);
                jobs.push(Job {
                    id,
                    name: e.file_name().to_string_lossy().into_owned(),
                    source: String::new(),
                    targets: Vec::new(),
                    opts: Opts::default(),
                    state: JobState::Done,
                    started: at,
                    ended: Some(at),
                    packets: 0,
                    bytes: meta.map_or(0, |m| m.len()),
                    error: None,
                    note: None,
                    flows: Vec::new(),
                    dropped: 0,
                    local_drops: None,
                    by: String::new(),
                });
                id += 1;
            }
        }
        Captures {
            dir,
            jobs: Mutex::new(jobs),
            stops: Mutex::new(Vec::new()),
            next: Mutex::new(id),
        }
    }

    pub fn list(&self) -> Vec<Job> {
        let mut v = self.jobs.lock().unwrap().clone();
        v.sort_by_key(|j| std::cmp::Reverse(j.id));
        v
    }

    pub fn used(&self) -> u64 {
        self.jobs.lock().unwrap().iter().map(|j| j.bytes).sum()
    }

    pub fn file(&self, id: u64) -> Option<(PathBuf, String)> {
        let jobs = self.jobs.lock().unwrap();
        let j = jobs.iter().find(|j| j.id == id)?;
        matches!(j.state, JobState::Done | JobState::Stopped)
            .then(|| (self.dir.join(&j.name), j.name.clone()))
    }

    /// L'a-t-il lancée ?
    pub fn owned(&self, id: u64, by: &str) -> bool {
        let jobs = self.jobs.lock().unwrap();
        jobs.iter().any(|j| j.id == id && j.by == by)
    }

    pub fn stop(&self, id: u64) -> bool {
        let stops = self.stops.lock().unwrap();
        stops
            .iter()
            .find(|(i, _)| *i == id)
            .map(|(_, s)| s.store(true, Ordering::Relaxed))
            .is_some()
    }

    pub fn delete(&self, id: u64) -> Result<(), String> {
        let mut jobs = self.jobs.lock().unwrap();
        let k = jobs
            .iter()
            .position(|j| j.id == id)
            .ok_or("no such capture")?;
        if matches!(
            jobs[k].state,
            JobState::Armed | JobState::Capturing | JobState::Writing
        ) {
            return Err("stop the capture first".into());
        }
        let _ = std::fs::remove_file(self.dir.join(&jobs[k].name));
        jobs.remove(k);
        Ok(())
    }

    fn update(&self, id: u64, f: impl FnOnce(&mut Job)) {
        if let Some(j) = self.jobs.lock().unwrap().iter_mut().find(|j| j.id == id) {
            f(j);
        }
    }

    /// Démarre une capture (validée), dans son fil.
    pub fn start(
        self: &Arc<Self>,
        source: &str,
        label: &str,
        targets: Vec<Target>,
        opts: Opts,
        by: &str,
    ) -> Result<Job, String> {
        validate(&opts, &targets)?;
        {
            let jobs = self.jobs.lock().unwrap();
            if jobs.iter().any(|j| {
                matches!(
                    j.state,
                    JobState::Armed | JobState::Capturing | JobState::Writing
                )
            }) {
                return Err("A capture is already running".into());
            }
            if jobs.iter().map(|j| j.bytes).sum::<u64>() >= STORE_BYTES {
                return Err("Capture storage is full".into());
            }
        }
        let id = {
            let mut n = self.next.lock().unwrap();
            let id = *n;
            *n += 1;
            id
        };
        let stamp = jiff::Timestamp::now()
            .strftime("%Y%m%d-%H%M%SZ")
            .to_string();
        let slug: String = label
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect::<String>()
            .trim_matches('-')
            .to_string();
        let job = Job {
            id,
            name: format!(
                "{}-{stamp}-{id}.pcap",
                if slug.is_empty() {
                    "capture".into()
                } else {
                    slug
                }
            ),
            source: source.into(),
            flows: targets
                .iter()
                .map(|t| FlowSeen {
                    flow: t.flow.clone(),
                    name: t.name.clone(),
                    path: t.path.clone(),
                    ..FlowSeen::default()
                })
                .collect(),
            targets,
            opts,
            state: JobState::Armed,
            started: now_ms(),
            ended: None,
            packets: 0,
            bytes: 0,
            error: None,
            note: None,
            dropped: 0,
            local_drops: None,
            by: by.into(),
        };
        self.jobs.lock().unwrap().push(job.clone());
        let stop = Arc::new(AtomicBool::new(false));
        self.stops.lock().unwrap().push((id, stop.clone()));
        let me = self.clone();
        let j2 = job.clone();
        std::thread::Builder::new()
            .name(format!("capture-{id}"))
            .spawn(move || {
                let path = me.dir.join(&j2.name);
                let res = run(&me, &j2, &path, &stop);
                me.update(j2.id, |j| {
                    j.ended = Some(now_ms());
                    match res {
                        Ok(stopped) => j.state = if stopped { JobState::Stopped } else { JobState::Done },
                        Err(e) => {
                            j.state = JobState::Failed;
                            j.error = Some(e);
                        }
                    }
                    j.bytes = std::fs::metadata(&path).map_or(0, |m| m.len());
                    if j.packets == 0 && j.state != JobState::Failed {
                        j.note = Some("No packet seen: the flows do not pass through the kernel here (DPDK or AF_XDP), or nothing arrived".into());
                    }
                });
                me.stops.lock().unwrap().retain(|(i, _)| *i != j2.id);
            })
            .map_err(|e| e.to_string())?;
        Ok(job)
    }
}

/// Ce que la boucle de capture fait d'un paquet reçu.
struct Sel {
    targets: Vec<(Ipv4Addr, u16, usize, bool)>,
}

impl Sel {
    fn find(&self, u: &Udp) -> Option<(usize, bool)> {
        self.targets
            .iter()
            .find(|(ip, port, _, _)| *ip == u.dst && *port == u.dport)
            .map(|(_, _, i, v)| (*i, *v))
    }
}

/// Ce qu'on garde d'un paquet, et si la capture continue.
#[derive(Default)]
pub struct Decide {
    started: bool,
    frames: u64,
}

impl Decide {
    /// `video_end` : le paquet clôt une image d'un flux vidéo. Rend (garder ?, fini ?).
    fn packet(
        &mut self,
        o: &Opts,
        is_video: bool,
        video_end: bool,
        errored: bool,
        kept: u64,
    ) -> (bool, bool) {
        if !self.started {
            if o.align {
                // Le premier paquet gardé est celui qui suit une fin d'image.
                if is_video && video_end {
                    self.started = true;
                }
                return (false, false);
            }
            self.started = true;
        }
        let keep = !o.errors_only || errored;
        if is_video && video_end {
            self.frames += 1;
        }
        let kept = kept + keep as u64;
        let done = (o.frames > 0 && self.frames >= o.frames)
            || (!o.rolling && o.packets > 0 && kept >= o.packets);
        (keep, done)
    }
}

fn run(c: &Captures, job: &Job, path: &Path, stop: &AtomicBool) -> Result<bool, String> {
    let targets: Vec<(Ipv4Addr, u16, usize, bool)> = job
        .targets
        .iter()
        .enumerate()
        .filter_map(|(i, t)| parse_addr(&t.addr).map(|(ip, p)| (ip, p, i, t.video)))
        .collect();
    let sel = Sel { targets };
    let mut dsts: Vec<Ipv4Addr> = sel.targets.iter().map(|t| t.0).collect();
    dsts.dedup();
    let sock = sys::Socket::open(&bpf(&dsts, job.opts.ptp))?;
    let file = std::fs::File::create(path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::with_capacity(1 << 20, file);
    pcap::write_header(&mut w, SNAPLEN).map_err(|e| e.to_string())?;
    c.update(job.id, |j| j.state = JobState::Capturing);
    let o = &job.opts;
    let t0 = Instant::now();
    let mut buf = vec![0u8; 65536];
    let mut ring: VecDeque<(u64, Vec<u8>, u32)> = VecDeque::new();
    let mut seen: Vec<FlowSeen> = job.flows.clone();
    let (mut kept, mut bytes, mut dropped) = (0u64, 0u64, 0u64);
    let mut decide = Decide::default();
    let mut published = Instant::now();
    let mut stopped = false;
    loop {
        if stop.load(Ordering::Relaxed) {
            stopped = true;
            break;
        }
        if o.time_ms > 0 && t0.elapsed() >= Duration::from_millis(o.time_ms) {
            break;
        }
        if bytes >= STORE_BYTES.saturating_sub(c.used()) {
            break;
        }
        let Some((n, orig, ts)) = sock.recv(&mut buf)? else {
            continue;
        };
        let frame = &buf[..n];
        let Some(u) = parse_udp(frame) else {
            continue;
        };
        let (is_video, end, errored) = match sel.find(&u) {
            Some((i, video)) => {
                let s = &mut seen[i];
                let h = rtp::header(&frame[u.payload.min(n)..]);
                let errored = h
                    .map(|h| s.seq.push(h.ssrc, h.seq).is_error())
                    .unwrap_or(true);
                if let Some(last) = s.last_ns {
                    let d = ts.saturating_sub(last);
                    s.iat_min_us = Some(
                        s.iat_min_us
                            .map_or(d as f64 / 1e3, |m| m.min(d as f64 / 1e3)),
                    );
                    s.iat_max_us = Some(
                        s.iat_max_us
                            .map_or(d as f64 / 1e3, |m| m.max(d as f64 / 1e3)),
                    );
                    s.iat_sum_ns += d as u128;
                    s.iat_n += 1;
                }
                s.last_ns = Some(ts);
                s.packets += 1;
                s.ttl = Some(u.ttl);
                s.dscp = Some(u.dscp);
                s.src = Some(u.src.to_string());
                s.ssrc = h.map(|h| h.ssrc);
                s.pt = h.map(|h| h.pt);
                let end = video && h.is_some_and(|h| h.marker);
                if end {
                    s.frames += 1;
                }
                (video, end, errored)
            }
            None if o.ptp && PTP_PORTS.contains(&u.dport) => (false, false, false),
            None => continue,
        };
        let (keep, done) = decide.packet(o, is_video, end, errored, kept);
        if keep {
            if o.rolling {
                ring.push_back((ts, frame.to_vec(), orig));
                if ring.len() as u64 > o.packets {
                    ring.pop_front();
                    dropped += 1;
                }
                kept = ring.len() as u64;
            } else {
                pcap::write_packet(&mut w, ts, frame, orig).map_err(|e| e.to_string())?;
                kept += 1;
                bytes += 16 + n as u64;
            }
        }
        if published.elapsed() >= Duration::from_millis(250) {
            published = Instant::now();
            let fl = finish(&seen);
            c.update(job.id, |j| {
                j.packets = kept;
                j.bytes = bytes;
                j.dropped = dropped;
                j.flows = fl;
            });
        }
        if done {
            break;
        }
    }
    c.update(job.id, |j| j.state = JobState::Writing);
    for (ts, f, orig) in &ring {
        pcap::write_packet(&mut w, *ts, f, *orig).map_err(|e| e.to_string())?;
    }
    w.flush().map_err(|e| e.to_string())?;
    let drops = sock.drops();
    let fl = finish(&seen);
    c.update(job.id, |j| {
        j.packets = kept;
        j.dropped = dropped;
        j.flows = fl;
        j.local_drops = drops;
    });
    Ok(stopped)
}

fn finish(seen: &[FlowSeen]) -> Vec<FlowSeen> {
    seen.iter()
        .map(|s| {
            let mut s = s.clone();
            s.lost = s.seq.lost;
            s.late = s.seq.late;
            s.duplicates = s.seq.duplicates;
            s.ssrc_changes = s.seq.ssrc_changes;
            s.iat_avg_us = (s.iat_n > 0).then_some(s.iat_sum_ns as f64 / s.iat_n as f64 / 1e3);
            s
        })
        .collect()
}

/// La socket AF_PACKET (Linux).
mod sys {
    use super::Insn;

    pub struct Socket {
        fd: i32,
    }

    impl Drop for Socket {
        fn drop(&mut self) {
            unsafe { libc::close(self.fd) };
        }
    }

    fn err(what: &str) -> String {
        let e = std::io::Error::last_os_error();
        match e.raw_os_error() {
            Some(libc::EPERM) | Some(libc::EACCES) => {
                "Capture needs the CAP_NET_RAW capability (strata-probe)".into()
            }
            _ => format!("{what}: {e}"),
        }
    }

    impl Socket {
        pub fn open(filter: &[Insn]) -> Result<Socket, String> {
            let proto = (libc::ETH_P_ALL as u16).to_be() as i32;
            let fd = unsafe {
                libc::socket(libc::AF_PACKET, libc::SOCK_RAW | libc::SOCK_CLOEXEC, proto)
            };
            if fd < 0 {
                return Err(err("socket"));
            }
            let s = Socket { fd };
            let prog: Vec<libc::sock_filter> = filter
                .iter()
                .map(|i| libc::sock_filter {
                    code: i.code,
                    jt: i.jt,
                    jf: i.jf,
                    k: i.k,
                })
                .collect();
            let fprog = libc::sock_fprog {
                len: prog.len() as u16,
                filter: prog.as_ptr() as *mut _,
            };
            let set = |level: i32, name: i32, v: *const libc::c_void, len: usize| unsafe {
                libc::setsockopt(fd, level, name, v, len as libc::socklen_t)
            };
            if set(
                libc::SOL_SOCKET,
                libc::SO_ATTACH_FILTER,
                &fprog as *const _ as *const _,
                std::mem::size_of::<libc::sock_fprog>(),
            ) < 0
            {
                return Err(err("filter"));
            }
            crate::instrument::packets::ring::ignore_outgoing(fd);
            let one: libc::c_int = 1;
            set(
                libc::SOL_SOCKET,
                libc::SO_TIMESTAMPNS,
                &one as *const _ as *const _,
                4,
            );
            let size: libc::c_int = 64 << 20;
            if set(
                libc::SOL_SOCKET,
                libc::SO_RCVBUFFORCE,
                &size as *const _ as *const _,
                4,
            ) < 0
            {
                set(
                    libc::SOL_SOCKET,
                    libc::SO_RCVBUF,
                    &size as *const _ as *const _,
                    4,
                );
            }
            let tv = libc::timeval {
                tv_sec: 0,
                tv_usec: 200_000,
            };
            set(
                libc::SOL_SOCKET,
                libc::SO_RCVTIMEO,
                &tv as *const _ as *const _,
                std::mem::size_of::<libc::timeval>(),
            );
            // Les compteurs repartent de zéro (lus et remis à zéro).
            s.drops();
            Ok(s)
        }

        /// Un paquet : (octets lus, longueur d'origine, instant ns) ; None au bout de 200 ms sans rien.
        pub fn recv(&self, buf: &mut [u8]) -> Result<Option<(usize, u32, u64)>, String> {
            let mut iov = libc::iovec {
                iov_base: buf.as_mut_ptr() as *mut _,
                iov_len: buf.len(),
            };
            let mut ctrl = [0u64; 16];
            let mut from: libc::sockaddr_ll = unsafe { std::mem::zeroed() };
            let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
            msg.msg_name = &mut from as *mut _ as *mut _;
            msg.msg_namelen = std::mem::size_of::<libc::sockaddr_ll>() as _;
            msg.msg_iov = &mut iov;
            msg.msg_iovlen = 1;
            msg.msg_control = ctrl.as_mut_ptr() as *mut _;
            msg.msg_controllen = std::mem::size_of_val(&ctrl) as _;
            let n = unsafe { libc::recvmsg(self.fd, &mut msg, libc::MSG_TRUNC) };
            if n < 0 {
                let e = std::io::Error::last_os_error();
                return match e.kind() {
                    std::io::ErrorKind::WouldBlock
                    | std::io::ErrorKind::TimedOut
                    | std::io::ErrorKind::Interrupted => Ok(None),
                    _ => Err(format!("recv: {e}")),
                };
            }
            // Ce que la machine envoie elle-même n'est pas capturé (sur la boucle locale, chaque
            // paquet serait vu deux fois) : seulement ce qu'elle reçoit.
            if from.sll_pkttype == libc::PACKET_OUTGOING {
                return Ok(None);
            }
            let orig = n as usize;
            let mut ts = None;
            unsafe {
                let mut c = libc::CMSG_FIRSTHDR(&msg);
                while !c.is_null() {
                    if (*c).cmsg_level == libc::SOL_SOCKET
                        && (*c).cmsg_type == libc::SCM_TIMESTAMPNS
                    {
                        let t: libc::timespec =
                            std::ptr::read_unaligned(libc::CMSG_DATA(c) as *const libc::timespec);
                        ts = Some(t.tv_sec as u64 * 1_000_000_000 + t.tv_nsec as u64);
                    }
                    c = libc::CMSG_NXTHDR(&msg, c);
                }
            }
            let ts = ts.unwrap_or_else(|| {
                let mut t = libc::timespec {
                    tv_sec: 0,
                    tv_nsec: 0,
                };
                unsafe { libc::clock_gettime(libc::CLOCK_REALTIME, &mut t) };
                t.tv_sec as u64 * 1_000_000_000 + t.tv_nsec as u64
            });
            let kept = orig.min(buf.len()).min(super::SNAPLEN as usize);
            Ok(Some((kept, orig as u32, ts)))
        }

        /// Les paquets jetés par le noyau depuis la lecture précédente.
        pub fn drops(&self) -> Option<u64> {
            let mut st = libc::tpacket_stats {
                tp_packets: 0,
                tp_drops: 0,
            };
            let mut len = std::mem::size_of::<libc::tpacket_stats>() as libc::socklen_t;
            let r = unsafe {
                libc::getsockopt(
                    self.fd,
                    libc::SOL_PACKET,
                    libc::PACKET_STATISTICS,
                    &mut st as *mut _ as *mut _,
                    &mut len,
                )
            };
            (r == 0).then_some(st.tp_drops as u64)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Une trame Ethernet / IPv4 / UDP / RTP.
    pub fn frame(dst: [u8; 4], port: u16, seq: u16, marker: bool, vlan: bool) -> Vec<u8> {
        let mut f = vec![0x01, 0x00, 0x5e, 0, 0, 1, 0x00, 0x90, 0xf9, 1, 2, 3];
        if vlan {
            f.extend([0x81, 0x00, 0x00, 0x0a]);
        }
        f.extend([0x08, 0x00]);
        let rtp = [
            0x80,
            0x60 | if marker { 0x80 } else { 0 },
            (seq >> 8) as u8,
            seq as u8,
            0,
            0,
            0,
            1,
            0,
            0,
            0,
            7,
        ];
        let udp_len = 8 + rtp.len() as u16;
        let ip_len = 20 + udp_len;
        f.extend([
            0x45,
            34 << 2,
            (ip_len >> 8) as u8,
            ip_len as u8,
            0,
            0,
            0x40,
            0,
            64,
            17,
            0,
            0,
            10,
            1,
            3,
            250,
        ]);
        f.extend(dst);
        f.extend([
            0x13,
            0x8c,
            (port >> 8) as u8,
            port as u8,
            (udp_len >> 8) as u8,
            udp_len as u8,
            0,
            0,
        ]);
        f.extend(rtp);
        f
    }

    /// Un interprète du sous-ensemble de BPF classique utilisé.
    fn run_bpf(p: &[Insn], f: &[u8]) -> u32 {
        let (mut a, mut x, mut pc) = (0u32, 0u32, 0usize);
        let byte = |k: usize| f.get(k).copied().unwrap_or(0) as u32;
        loop {
            let i = p[pc];
            pc += 1;
            match i.code {
                0x28 => a = (byte(i.k as usize) << 8) | byte(i.k as usize + 1),
                0x30 => a = byte(i.k as usize),
                0x20 => a = (0..4).fold(0, |v, k| (v << 8) | byte(i.k as usize + k)),
                0xb1 => x = (byte(i.k as usize) & 0x0f) * 4,
                0x48 => a = (byte((x + i.k) as usize) << 8) | byte((x + i.k) as usize + 1),
                0x15 => pc += if a == i.k { i.jt } else { i.jf } as usize,
                0x05 => pc += i.k as usize,
                0x06 => return i.k,
                c => panic!("opcode {c:#x}"),
            }
        }
    }

    #[test]
    fn the_filter_keeps_the_chosen_flows_and_ptp() {
        let dsts = [Ipv4Addr::new(239, 0, 20, 53), Ipv4Addr::new(239, 1, 20, 53)];
        let p = bpf(&dsts, false);
        assert_eq!(
            run_bpf(&p, &frame([239, 0, 20, 53], 50020, 1, false, false)),
            SNAPLEN
        );
        assert_eq!(
            run_bpf(&p, &frame([239, 1, 20, 53], 50020, 1, false, false)),
            SNAPLEN
        );
        assert_eq!(
            run_bpf(&p, &frame([239, 9, 9, 9], 50020, 1, false, false)),
            0
        );
        let mut ptp = frame([224, 0, 1, 129], 319, 0, false, false);
        assert_eq!(run_bpf(&p, &ptp), 0);
        let p2 = bpf(&dsts, true);
        assert_eq!(run_bpf(&p2, &ptp), SNAPLEN);
        assert_eq!(
            run_bpf(&p2, &frame([239, 9, 9, 9], 5000, 1, false, false)),
            0
        );
        assert_eq!(
            run_bpf(&p2, &frame([239, 1, 20, 53], 50020, 1, false, false)),
            SNAPLEN
        );
        ptp[12] = 0x86; // pas IPv4
        assert_eq!(run_bpf(&p2, &ptp), 0);
    }

    #[test]
    fn udp_is_read_with_or_without_vlan() {
        for vlan in [false, true] {
            let f = frame([239, 0, 20, 53], 50020, 9, true, vlan);
            let u = parse_udp(&f).unwrap();
            assert_eq!(
                (u.dst, u.dport, u.ttl, u.dscp),
                (Ipv4Addr::new(239, 0, 20, 53), 50020, 64, 34)
            );
            assert_eq!(u.src, Ipv4Addr::new(10, 1, 3, 250));
            let h = rtp::header(&f[u.payload..]).unwrap();
            assert!(h.marker);
            assert_eq!(h.seq, 9);
        }
        assert!(parse_udp(&[0u8; 20]).is_none());
    }

    #[test]
    fn limits_are_checked() {
        let t = |video| Target {
            flow: "v".into(),
            name: "V".into(),
            path: "Primary".into(),
            addr: "239.0.0.1:5004".into(),
            video,
        };
        let ok = Opts {
            time_ms: 10_000,
            packets: 10_000,
            ptp: true,
            align: true,
            ..Opts::default()
        };
        assert_eq!(validate(&ok, &[t(true)]), Ok(()));
        assert!(validate(&ok, &[]).is_err());
        assert_eq!(
            validate(&Opts::default(), &[t(true)]).unwrap_err(),
            "Set at least one limit"
        );
        let rolling = Opts {
            rolling: true,
            time_ms: 1000,
            ..Opts::default()
        };
        assert_eq!(
            validate(&rolling, &[t(true)]).unwrap_err(),
            "Rolling capture requires a packet limit"
        );
        assert_eq!(
            validate(
                &Opts {
                    frames: 2,
                    ..Opts::default()
                },
                &[t(false)]
            )
            .unwrap_err(),
            "No video flow selected"
        );
        assert!(validate(
            &Opts {
                time_ms: MAX_TIME_MS + 1,
                ..Opts::default()
            },
            &[t(true)]
        )
        .is_err());
        let bad = Target {
            addr: "nope".into(),
            ..t(true)
        };
        assert!(validate(
            &Opts {
                time_ms: 1,
                ..Opts::default()
            },
            &[bad]
        )
        .is_err());
    }

    #[test]
    fn align_frames_and_errored_packets() {
        // Aligné : rien avant la première fin d'image ; 2 images puis fin.
        let o = Opts {
            frames: 2,
            align: true,
            ..Opts::default()
        };
        let mut d = Decide::default();
        assert_eq!(d.packet(&o, true, false, false, 0), (false, false));
        assert_eq!(d.packet(&o, true, true, false, 0), (false, false));
        assert_eq!(d.packet(&o, true, false, false, 0), (true, false));
        assert_eq!(d.packet(&o, true, true, false, 1), (true, false));
        assert_eq!(d.packet(&o, true, true, false, 2), (true, true));
        // Seulement les paquets en erreur, jusqu'à la limite de paquets.
        let o = Opts {
            packets: 1,
            errors_only: true,
            ..Opts::default()
        };
        let mut d = Decide::default();
        assert_eq!(d.packet(&o, false, false, false, 0), (false, false));
        assert_eq!(d.packet(&o, false, false, true, 0), (true, true));
    }
}

/// Une vraie capture sur la boucle locale, quand la machine le permet (CAP_NET_RAW) ; sinon le
/// test le dit et s'arrête.
#[cfg(test)]
mod live_tests {
    use super::*;

    #[test]
    fn captures_rtp_on_loopback_when_allowed() {
        if sys::Socket::open(&bpf(&[Ipv4Addr::LOCALHOST], false)).is_err() {
            eprintln!("AF_PACKET not allowed here: skipped");
            return;
        }
        let dir = std::env::temp_dir().join(format!("probe-cap-{}", std::process::id()));
        let c = Arc::new(Captures::new(&dir));
        let port = 47_000 + (std::process::id() % 1000) as u16;
        let t = Target {
            flow: "a".into(),
            name: "A".into(),
            path: "Primary".into(),
            addr: format!("127.0.0.1:{port}"),
            video: true,
        };
        let job = c
            .start(
                "x",
                "Loop",
                vec![t],
                Opts {
                    time_ms: 1500,
                    align: true,
                    ..Opts::default()
                },
                "u1",
            )
            .unwrap();
        assert!(c.owned(job.id, "u1") && !c.owned(job.id, "u2"));
        std::thread::sleep(Duration::from_millis(300));
        let s = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        // 20 paquets, une image tous les 5 (marqueur), un trou (le 13 manque).
        for seq in 0u16..20 {
            if seq == 13 {
                continue;
            }
            let mut p = vec![
                0x80,
                0x60 | if seq % 5 == 4 { 0x80 } else { 0 },
                0,
                seq as u8,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                9,
            ];
            p.extend([0u8; 100]);
            s.send_to(&p, ("127.0.0.1", port)).unwrap();
        }
        let done = (0..50).find_map(|_| {
            std::thread::sleep(Duration::from_millis(100));
            c.list()
                .into_iter()
                .find(|j| j.id == job.id && j.state == JobState::Done)
        });
        let j = done.expect("capture finished");
        let (path, _) = c.file(j.id).unwrap();
        let pk = pcap::read(&std::fs::read(&path).unwrap()).unwrap();
        // Aligné : à partir du paquet qui suit la première fin d'image (seq 4) ; 19 envoyés.
        let n = pk.len() as u64;
        assert_eq!(n, 14, "{n} packets");
        assert_eq!(j.packets, n);
        let f = &j.flows[0];
        assert_eq!((f.lost, f.duplicates, f.frames), (1, 0, 4));
        assert!(f.iat_min_us.is_some() && f.ttl == Some(64));
        let _ = std::fs::remove_dir_all(dir);
    }
}
