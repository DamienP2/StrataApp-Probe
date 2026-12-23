//! Le transport d'un flux réseau (MPEG-TS), lu pendant que la sonde est ouverte : le flux
//! d'origine d'une entrée multicast (`raw` : les paquets tels qu'ils arrivent, donnés par le Core),
//! sinon son relais (`relay` : un nouveau multiplex fait par le ffmpeg du Core, aux compteurs de
//! continuité, PCR et tables refaits ; il dit ce que contient le flux, pas dans quel état il
//! arrive).
//!
//! - Sa structure : programmes (PAT, PMT), services (SDT), et chaque PID avec son débit.
//! - Les contrôles ETSI TR 101 290 de priorité 1 (synchro, PAT, continuité, PMT, PID manquant)
//!   et 2 (erreur de transport, CRC, PCR, PTS, CAT). La précision du PCR (2.4) demande l'instant
//!   d'arrivée de chaque paquet sur le réseau : le relais TCP ne le garde pas, elle n'est pas
//!   mesurée.
//! - Les intervalles (PAT, PMT, PID, PCR) se comptent en temps du flux (son PCR) : les à-coups
//!   de la lecture TCP ne font pas de fausses erreurs.
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    io::Read,
    net::{TcpStream, ToSocketAddrs},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

use super::health::{JOIN, RECENT};

const PKT: usize = 188;
/// Le PCR compte à 27 MHz.
const HZ: f64 = 27_000_000.0;
/// Les PTS comptent à 90 kHz ; 700 ms au plus entre deux (2.5).
const PTS_MAX: u64 = 63_000;
const PTS_WRAP: u64 = 1 << 33;
const PCR_WRAP: u64 = (1 << 33) * 300;

/// Les contrôles, dans l'ordre du TR 101 290 : (identifiant, priorité).
pub const CHECKS: [(&str, u8); 12] = [
    ("syncLoss", 1),
    ("syncByte", 1),
    ("pat", 1),
    ("cc", 1),
    ("pmt", 1),
    ("pid", 1),
    ("transport", 2),
    ("crc", 2),
    ("pcrRepetition", 2),
    ("pcrDiscontinuity", 2),
    ("pts", 2),
    ("cat", 2),
];
const N: usize = CHECKS.len();

/// Les contrôles de priorité 1.
pub fn first_priority_checks() -> impl Iterator<Item = &'static str> {
    CHECKS.iter().filter(|(_, p)| *p == 1).map(|(id, _)| *id)
}

fn idx(id: &str) -> usize {
    CHECKS
        .iter()
        .position(|(c, _)| *c == id)
        .expect("a known check")
}

/// Une section PSI en cours d'assemblage sur un PID.
#[derive(Default)]
struct Section {
    buf: Vec<u8>,
    on: bool,
}

#[derive(Default)]
struct Pid {
    packets: u64,
    /// Paquets de la seconde en cours (le débit).
    second: u64,
    mbps: f64,
    cc: Option<u8>,
    /// Le paquet précédent était déjà un doublon (un seul est permis).
    dup: bool,
    cc_errors: u64,
    scrambled: bool,
    pcr: bool,
    last_pcr: Option<u64>,
    last_pts: Option<u64>,
    /// Vu en dernier (temps du flux, s).
    seen: f64,
    /// Absent depuis trop longtemps (erreur déjà comptée).
    missing: bool,
    section: Section,
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Stream {
    pid: u16,
    stream_type: u8,
    codec: String,
    kind: &'static str,
    lang: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct Program {
    number: u16,
    pmt_pid: u16,
    pcr_pid: Option<u16>,
    streams: Vec<Stream>,
    service: Option<String>,
    provider: Option<String>,
    /// La dernière PMT (temps du flux) ; erreur déjà comptée pour ce trou.
    last: Option<f64>,
    late: bool,
}

/// L'analyse d'un flux, paquet par paquet.
pub struct Analyzer {
    pids: HashMap<u16, Pid>,
    programs: BTreeMap<u16, Program>,
    counts: [u64; N],
    last_at: [Option<Instant>; N],
    packets: u64,
    /// Le temps du flux : le PCR d'un PID choisi, cumulé (s).
    clock_pid: Option<u16>,
    clock_last: Option<u64>,
    stream_s: f64,
    /// Sans PCR, le temps passé (lecture).
    started: Instant,
    last_pat: Option<f64>,
    pat_late: bool,
    cat_seen: bool,
    cat_reported: bool,
    second_start: Instant,
    mbps: f64,
    null_pct: f64,
}

impl Default for Analyzer {
    fn default() -> Self {
        Analyzer {
            pids: HashMap::new(),
            programs: BTreeMap::new(),
            counts: [0; N],
            last_at: [None; N],
            packets: 0,
            clock_pid: None,
            clock_last: None,
            stream_s: 0.0,
            started: Instant::now(),
            last_pat: None,
            pat_late: false,
            cat_seen: false,
            cat_reported: false,
            second_start: Instant::now(),
            mbps: 0.0,
            null_pct: 0.0,
        }
    }
}

/// CRC-32/MPEG-2 : une section intègre donne 0 sur toute sa longueur (CRC compris).
pub fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= u32::from(b) << 24;
        for _ in 0..8 {
            crc = if crc & 0x8000_0000 != 0 {
                (crc << 1) ^ 0x04C1_1DB7
            } else {
                crc << 1
            };
        }
    }
    crc
}

/// Le codec d'un flux élémentaire d'après son type (et ses descripteurs pour le type 0x06).
fn codec_of(stream_type: u8, descriptors: &[u8]) -> (String, &'static str, Option<String>) {
    let mut lang = None;
    let mut private: Option<(&str, &'static str)> = None;
    let mut i = 0;
    while i + 2 <= descriptors.len() {
        let (tag, len) = (descriptors[i], descriptors[i + 1] as usize);
        let body = descriptors.get(i + 2..i + 2 + len).unwrap_or(&[]);
        match tag {
            0x0A if body.len() >= 3 => {
                lang = Some(String::from_utf8_lossy(&body[..3]).into_owned())
            }
            0x6A => private = Some(("AC-3", "audio")),
            0x7A => private = Some(("E-AC-3", "audio")),
            0x7B => private = Some(("DTS", "audio")),
            0x7C => private = Some(("AAC", "audio")),
            0x56 => private = Some(("Teletext", "subtitles")),
            0x59 => private = Some(("DVB subtitles", "subtitles")),
            0x05 if body.len() >= 4 => {
                private = match &body[..4] {
                    b"AC-3" => Some(("AC-3", "audio")),
                    b"EAC3" => Some(("E-AC-3", "audio")),
                    b"Opus" => Some(("Opus", "audio")),
                    b"HEVC" => Some(("HEVC", "video")),
                    b"KLVA" => Some(("KLV", "data")),
                    b"CUEI" => Some(("SCTE-35", "data")),
                    _ => private,
                }
            }
            _ => {}
        }
        i += 2 + len;
    }
    let (name, kind): (&str, &'static str) = match stream_type {
        0x01 => ("MPEG-1 video", "video"),
        0x02 => ("MPEG-2 video", "video"),
        0x03 => ("MPEG-1 audio", "audio"),
        0x04 => ("MPEG-2 audio", "audio"),
        0x0F => ("AAC", "audio"),
        0x11 => ("AAC (LATM)", "audio"),
        0x10 => ("MPEG-4 video", "video"),
        0x15 => ("Metadata", "data"),
        0x1B => ("H.264", "video"),
        0x24 => ("HEVC", "video"),
        0x33 => ("VVC", "video"),
        0x32 => ("JPEG XS", "video"),
        0x81 => ("AC-3", "audio"),
        0x87 => ("E-AC-3", "audio"),
        0x86 => ("SCTE-35", "data"),
        0x0B..=0x0D => ("DSM-CC", "data"),
        0x06 => private.unwrap_or(("Private data", "data")),
        _ => private.unwrap_or(("Other", "data")),
    };
    (name.to_string(), kind, lang)
}

/// Un texte DVB : un premier octet sous 0x20 dit sa table de caractères (on le saute).
fn dvb_text(b: &[u8]) -> String {
    let b = match b.first() {
        Some(&c) if c < 0x20 => &b[if c == 0x10 { 3.min(b.len()) } else { 1 }..],
        _ => b,
    };
    String::from_utf8(b.to_vec()).unwrap_or_else(|_| b.iter().map(|&c| c as char).collect())
}

impl Analyzer {
    /// Le temps du flux (s) : son PCR une fois trouvé, sinon le temps de lecture.
    fn now(&self) -> f64 {
        if self.clock_pid.is_some() {
            self.stream_s
        } else {
            self.started.elapsed().as_secs_f64()
        }
    }

    fn error(&mut self, id: &str) {
        let i = idx(id);
        self.counts[i] += 1;
        self.last_at[i] = Some(Instant::now());
    }

    /// La synchro perdue (des octets qui ne commencent pas par 0x47).
    pub fn sync_lost(&mut self, bad_bytes: bool) {
        if bad_bytes {
            self.error("syncByte");
        }
        self.error("syncLoss");
    }

    /// Un nouveau branchement au relais : la continuité repart de zéro (pas de fausse erreur).
    pub fn reconnected(&mut self) {
        for p in self.pids.values_mut() {
            p.cc = None;
            p.last_pcr = None;
            p.last_pts = None;
            p.section = Section::default();
        }
        self.clock_last = None;
    }

    pub fn packet(&mut self, p: &[u8]) {
        debug_assert_eq!(p.len(), PKT);
        self.packets += 1;
        let tei = p[1] & 0x80 != 0;
        let pusi = p[1] & 0x40 != 0;
        let pid = (u16::from(p[1] & 0x1F) << 8) | u16::from(p[2]);
        let scrambling = p[3] >> 6;
        let afc = (p[3] >> 4) & 3;
        let cc = p[3] & 0x0F;
        if tei {
            self.error("transport");
        }
        let now = self.now();
        let mut discontinuity = false;
        let mut payload_at = 4;
        let mut pcr = None;
        if afc & 2 != 0 {
            let len = p[4] as usize;
            payload_at = 5 + len;
            if len > 0 {
                let flags = p[5];
                discontinuity = flags & 0x80 != 0;
                if flags & 0x10 != 0 && len >= 7 {
                    let base = (u64::from(p[6]) << 25)
                        | (u64::from(p[7]) << 17)
                        | (u64::from(p[8]) << 9)
                        | (u64::from(p[9]) << 1)
                        | (u64::from(p[10]) >> 7);
                    let ext = (u64::from(p[10] & 1) << 8) | u64::from(p[11]);
                    pcr = Some(base * 300 + ext);
                }
            }
        }
        let has_payload = afc & 1 != 0 && payload_at < PKT;
        let mut cc_error = false;
        let mut pcr_errors: (bool, bool) = (false, false);
        let mut tick = None;
        {
            let e = self.pids.entry(pid).or_default();
            e.packets += 1;
            e.second += 1;
            e.seen = now;
            e.missing = false;
            if scrambling != 0 {
                e.scrambled = true;
            }
            // La continuité (1.4) : +1 à chaque paquet porteur, un doublon permis.
            if pid != 0x1FFF && afc & 1 != 0 {
                if let Some(last) = e.cc.filter(|_| !discontinuity) {
                    if cc == last {
                        if e.dup {
                            cc_error = true;
                        }
                        e.dup = true;
                    } else {
                        e.dup = false;
                        if cc != (last + 1) & 0x0F {
                            cc_error = true;
                        }
                    }
                } else {
                    e.dup = false;
                }
                e.cc = Some(cc);
            }
            if cc_error {
                e.cc_errors += 1;
            }
            // Le PCR (2.3) : 40 ms au plus entre deux, sans saut (100 ms, ou en arrière) hors
            // discontinuité annoncée.
            if let Some(v) = pcr {
                e.pcr = true;
                if let Some(prev) = e.last_pcr.filter(|_| !discontinuity) {
                    let d = (v + PCR_WRAP - prev) % PCR_WRAP;
                    if d > (HZ * 0.1) as u64 {
                        pcr_errors.1 = true;
                    } else if d > (HZ * 0.04) as u64 {
                        pcr_errors.0 = true;
                    }
                    tick = Some(d);
                }
                e.last_pcr = Some(v);
            }
        }
        if cc_error {
            self.error("cc");
        }
        if pcr_errors.0 {
            self.error("pcrRepetition");
        }
        if pcr_errors.1 {
            self.error("pcrDiscontinuity");
        }
        // Le temps du flux suit le PCR du premier PID qui en porte (celui de la PMT dès qu'elle
        // est connue) ; un saut de plus d'une seconde n'avance pas l'horloge.
        if pcr.is_some() {
            let pcr_pid = self.programs.values().find_map(|p| p.pcr_pid);
            if self.clock_pid.is_none() || (pcr_pid == Some(pid) && self.clock_pid != Some(pid)) {
                self.clock_pid = Some(pid);
                self.clock_last = None;
            }
            if self.clock_pid == Some(pid) {
                if let Some(d) = tick.filter(|d| *d < HZ as u64) {
                    if self.clock_last.is_some() {
                        self.stream_s += d as f64 / HZ;
                    }
                }
                self.clock_last = pcr;
            }
        }
        if !has_payload {
            return;
        }
        let payload = &p[payload_at..];
        // Le PTS des PES (2.5) : 700 ms au plus entre deux.
        if pusi && payload.len() >= 14 && payload[..3] == [0, 0, 1] && payload[7] & 0x80 != 0 {
            let b = &payload[9..14];
            let pts = (u64::from(b[0] >> 1 & 7) << 30)
                | (u64::from(b[1]) << 22)
                | (u64::from(b[2] >> 1) << 15)
                | (u64::from(b[3]) << 7)
                | u64::from(b[4] >> 1);
            let av = self
                .programs
                .values()
                .flat_map(|p| &p.streams)
                .any(|s| s.pid == pid && matches!(s.kind, "video" | "audio"));
            let e = self.pids.get_mut(&pid).expect("seen above");
            let late = av
                && e.last_pts.is_some_and(|prev| {
                    (pts + PTS_WRAP - prev) % PTS_WRAP > PTS_MAX && !discontinuity
                });
            e.last_pts = Some(pts);
            if late {
                self.error("pts");
            }
        }
        // Les tables : PAT, CAT, PMT, SDT.
        let is_pmt = self.programs.values().any(|p| p.pmt_pid == pid);
        if pid == 0 || pid == 1 || pid == 0x11 || is_pmt {
            if scrambling != 0 && (pid == 0 || is_pmt) {
                self.error(if pid == 0 { "pat" } else { "pmt" });
            }
            for s in self.sections(pid, pusi, payload) {
                self.table(pid, &s, now);
            }
        }
    }

    /// Les sections complètes qu'apporte ce paquet sur ce PID.
    fn sections(&mut self, pid: u16, pusi: bool, payload: &[u8]) -> Vec<Vec<u8>> {
        let e = self.pids.get_mut(&pid).expect("seen");
        let sec = &mut e.section;
        let mut out = Vec::new();
        let mut rest = payload;
        if pusi {
            let pointer = rest[0] as usize;
            if 1 + pointer > rest.len() {
                sec.on = false;
                return out;
            }
            if sec.on {
                sec.buf.extend_from_slice(&rest[1..1 + pointer]);
                take(sec, &mut out);
            }
            rest = &rest[1 + pointer..];
            sec.buf.clear();
            sec.on = true;
        } else if !sec.on {
            return out;
        }
        sec.buf.extend_from_slice(rest);
        // Plusieurs sections peuvent se suivre dans le paquet (le reste : 0xFF de bourrage).
        loop {
            if !take(sec, &mut out) {
                break;
            }
            if sec.buf.first().is_none_or(|&b| b == 0xFF) {
                sec.on = false;
                sec.buf.clear();
                break;
            }
        }
        out
    }

    fn table(&mut self, pid: u16, s: &[u8], now: f64) {
        let table_id = s[0];
        // Seules les sections à syntaxe longue portent un CRC.
        if s[1] & 0x80 != 0 && crc32(s) != 0 {
            self.error("crc");
            return;
        }
        match pid {
            0 => {
                if table_id != 0x00 {
                    self.error("pat");
                    return;
                }
                self.last_pat = Some(now);
                self.pat_late = false;
                let end = s.len() - 4;
                let mut seen = Vec::new();
                for e in s[8..end].as_chunks::<4>().0 {
                    let number = u16::from_be_bytes([e[0], e[1]]);
                    let pmt = (u16::from(e[2] & 0x1F) << 8) | u16::from(e[3]);
                    if number == 0 {
                        continue;
                    }
                    seen.push(number);
                    let p = self.programs.entry(number).or_insert_with(|| Program {
                        number,
                        ..Default::default()
                    });
                    p.pmt_pid = pmt;
                }
                self.programs.retain(|n, _| seen.contains(n));
            }
            1 => self.cat_seen = true,
            0x11 => {
                if table_id != 0x42 || s.len() < 15 {
                    return;
                }
                let end = s.len() - 4;
                let mut i = 11;
                while i + 5 <= end {
                    let service = u16::from_be_bytes([s[i], s[i + 1]]);
                    let dlen = (usize::from(s[i + 3] & 0x0F) << 8) | usize::from(s[i + 4]);
                    let d = &s[i + 5..(i + 5 + dlen).min(end)];
                    let mut j = 0;
                    while j + 2 <= d.len() {
                        let (tag, len) = (d[j], d[j + 1] as usize);
                        if tag == 0x48 && j + 2 + len <= d.len() && len >= 3 {
                            let b = &d[j + 2..j + 2 + len];
                            let pl = b[1] as usize;
                            let provider = b.get(2..2 + pl).map(dvb_text);
                            let name = b
                                .get(2 + pl)
                                .and_then(|&nl| b.get(3 + pl..3 + pl + nl as usize))
                                .map(dvb_text);
                            if let Some(p) = self.programs.get_mut(&service) {
                                p.provider = provider.filter(|x| !x.is_empty());
                                p.service = name.filter(|x| !x.is_empty());
                            }
                        }
                        j += 2 + len;
                    }
                    i += 5 + dlen;
                }
            }
            _ => {
                if table_id != 0x02 {
                    // Une PMT d'un autre type sur ce PID (2.3 du TR : table_id faux).
                    self.error("pmt");
                    return;
                }
                if s.len() < 16 {
                    return;
                }
                let number = u16::from_be_bytes([s[3], s[4]]);
                let pcr_pid = (u16::from(s[8] & 0x1F) << 8) | u16::from(s[9]);
                let info = (usize::from(s[10] & 0x0F) << 8) | usize::from(s[11]);
                let end = s.len() - 4;
                let mut i = 12 + info;
                let mut streams = Vec::new();
                while i + 5 <= end {
                    let st = s[i];
                    let es = (u16::from(s[i + 1] & 0x1F) << 8) | u16::from(s[i + 2]);
                    let el = (usize::from(s[i + 3] & 0x0F) << 8) | usize::from(s[i + 4]);
                    let (codec, kind, lang) =
                        codec_of(st, s.get(i + 5..(i + 5 + el).min(end)).unwrap_or(&[]));
                    streams.push(Stream {
                        pid: es,
                        stream_type: st,
                        codec,
                        kind,
                        lang,
                    });
                    i += 5 + el;
                }
                if let Some(p) = self.programs.get_mut(&number).filter(|p| p.pmt_pid == pid) {
                    p.pcr_pid = (pcr_pid != 0x1FFF).then_some(pcr_pid);
                    p.streams = streams;
                    p.last = Some(now);
                    p.late = false;
                }
            }
        }
    }

    /// Les contrôles d'intervalle (PAT, PMT, PID manquant, CAT) ; le débit ; chaque seconde.
    pub fn second(&mut self) -> Value {
        let now = self.now();
        // 1.3 / 1.5 : une PAT, chaque PMT, au moins toutes les 0,5 s.
        if self.last_pat.is_some_and(|t| now - t > 0.5) && !self.pat_late {
            self.pat_late = true;
            self.error("pat");
        }
        let late_pmt = self
            .programs
            .values_mut()
            .filter(|p| p.last.is_some_and(|t| now - t > 0.5) && !p.late)
            .fold(0, |n, p| {
                p.late = true;
                n + 1
            });
        for _ in 0..late_pmt {
            self.error("pmt");
        }
        // 1.6 : un PID annoncé par une PMT qui n'arrive plus depuis 5 s.
        let wanted: Vec<u16> = self
            .programs
            .values()
            .flat_map(|p| p.streams.iter().map(|s| s.pid))
            .collect();
        let mut missing = 0;
        for pid in wanted {
            let e = self.pids.entry(pid).or_default();
            if !e.missing
                && (if e.packets == 0 {
                    now > 5.0
                } else {
                    now - e.seen > 5.0
                })
            {
                e.missing = true;
                missing += 1;
            }
        }
        for _ in 0..missing {
            self.error("pid");
        }
        // 2.6 : des paquets brouillés sans CAT.
        if !self.cat_seen && !self.cat_reported && self.pids.values().any(|p| p.scrambled) {
            self.cat_reported = true;
            self.error("cat");
        }
        // Le débit de la seconde écoulée.
        let secs = self.second_start.elapsed().as_secs_f64().max(0.001);
        self.second_start = Instant::now();
        let total: u64 = self.pids.values().map(|p| p.second).sum();
        let null = self.pids.get(&0x1FFF).map_or(0, |p| p.second);
        self.mbps = total as f64 * (PKT * 8) as f64 / secs / 1e6;
        self.null_pct = if total > 0 {
            null as f64 * 100.0 / total as f64
        } else {
            0.0
        };
        for p in self.pids.values_mut() {
            p.mbps = p.second as f64 * (PKT * 8) as f64 / secs / 1e6;
            p.second = 0;
        }
        self.snapshot()
    }

    fn snapshot(&self) -> Value {
        let stream_of = |pid: u16| {
            self.programs
                .values()
                .flat_map(|p| &p.streams)
                .find(|s| s.pid == pid)
        };
        let mut pids: Vec<Value> = self
            .pids
            .iter()
            .filter(|(_, p)| p.packets > 0)
            .map(|(&pid, p)| {
                let (codec, kind) = match pid {
                    0 => ("PAT".to_string(), "table"),
                    1 => ("CAT".to_string(), "table"),
                    0x10 => ("NIT".to_string(), "table"),
                    0x11 => ("SDT / BAT".to_string(), "table"),
                    0x12 => ("EIT (EPG)".to_string(), "table"),
                    0x14 => ("TDT / TOT".to_string(), "table"),
                    0x1FFF => ("Null packets".to_string(), "null"),
                    _ if self.programs.values().any(|x| x.pmt_pid == pid) => {
                        ("PMT".to_string(), "table")
                    }
                    _ => stream_of(pid).map_or(("Unknown".to_string(), "other"), |s| {
                        (s.codec.clone(), s.kind)
                    }),
                };
                json!({
                    "pid": pid,
                    "codec": codec,
                    "kind": kind,
                    "lang": stream_of(pid).and_then(|s| s.lang.clone()),
                    "mbps": (p.mbps * 1000.0).round() / 1000.0,
                    "packets": p.packets,
                    "cc": p.cc_errors,
                    "pcr": p.pcr,
                    "scrambled": p.scrambled,
                    "missing": p.missing,
                })
            })
            .collect();
        pids.sort_by_key(|v| v["pid"].as_u64());
        let ago = |i: usize| self.last_at[i].map(|t| t.elapsed().as_secs());
        json!({
            "mbps": (self.mbps * 1000.0).round() / 1000.0,
            "nullPct": (self.null_pct * 10.0).round() / 10.0,
            "packets": self.packets,
            "recentS": RECENT.as_secs(),
            "programs": self.programs.values().map(|p| json!({
                "number": p.number,
                "pmtPid": p.pmt_pid,
                "pcrPid": p.pcr_pid,
                "service": p.service,
                "provider": p.provider,
                "streams": p.streams.iter().map(|s| json!({ "pid": s.pid, "type": s.stream_type, "codec": s.codec, "kind": s.kind, "lang": s.lang })).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
            "pids": pids,
            "checks": CHECKS.iter().enumerate().map(|(i, (id, prio))| json!({
                "id": id,
                "priority": prio,
                "total": self.counts[i],
                "agoS": ago(i),
            })).collect::<Vec<_>>(),
        })
    }

    /// Les erreurs de priorité 1 comptées en tout (le journal en dit l'apparition).
    pub fn first_priority(&self) -> Vec<(&'static str, u64)> {
        CHECKS
            .iter()
            .enumerate()
            .filter(|(_, (_, p))| *p == 1)
            .map(|(i, (id, _))| (*id, self.counts[i]))
            .collect()
    }
}

/// Une section complète en tête du tampon : sortie (et retirée).
fn take(sec: &mut Section, out: &mut Vec<Vec<u8>>) -> bool {
    if sec.buf.len() < 3 {
        return false;
    }
    let len = 3 + ((usize::from(sec.buf[1] & 0x0F) << 8) | usize::from(sec.buf[2]));
    if sec.buf.len() < len || len < 8 {
        if len < 8 && sec.buf.len() >= len {
            sec.buf.drain(..len);
        }
        return false;
    }
    out.push(sec.buf.drain(..len).collect());
    true
}

/// Découpe une suite d'octets en paquets, en retrouvant la synchro (0x47 tous les 188 octets).
#[derive(Default)]
pub struct Framer {
    buf: Vec<u8>,
    synced: bool,
}

impl Framer {
    pub fn feed(&mut self, data: &[u8], a: &mut Analyzer) {
        self.buf.extend_from_slice(data);
        let mut i = 0;
        loop {
            if !self.synced {
                // Trois 0x47 de suite à 188 octets d'écart.
                let start = (i..self.buf.len().saturating_sub(2 * PKT)).find(|&k| {
                    self.buf[k] == 0x47
                        && self.buf[k + PKT] == 0x47
                        && self.buf[k + 2 * PKT] == 0x47
                });
                match start {
                    Some(k) => {
                        i = k;
                        self.synced = true;
                    }
                    None => {
                        i = self.buf.len().saturating_sub(2 * PKT);
                        break;
                    }
                }
            }
            if i + PKT > self.buf.len() {
                break;
            }
            if self.buf[i] != 0x47 {
                self.synced = false;
                a.sync_lost(true);
                i += 1;
                continue;
            }
            a.packet(&self.buf[i..i + PKT]);
            i += PKT;
        }
        self.buf.drain(..i.min(self.buf.len()));
    }
}

/// Lit le flux jusqu'à l'arrêt (`original` : le flux d'origine, pas le relais) ; l'état, chaque seconde, dans `out`. `p1` : appelé quand des
/// erreurs de priorité 1 apparaissent (le journal).
pub fn watch(
    relay: &str,
    original: bool,
    stop: &AtomicBool,
    out: &Mutex<Value>,
    mut p1: impl FnMut(&str, u64),
) {
    let addr = relay.trim_start_matches("tcp://").to_string();
    let mut a = Analyzer::default();
    let mut connected_once = false;
    let mut before = a.first_priority();
    let mut pending = vec![0u64; before.len()];
    let mut logged: Vec<Option<Instant>> = vec![None; before.len()];
    let mut buf = vec![0u8; 64 * 1024];
    while !stop.load(Ordering::Relaxed) {
        let conn = addr
            .to_socket_addrs()
            .ok()
            .and_then(|mut x| x.next())
            .ok_or_else(|| format!("bad relay address {addr}"))
            .and_then(|sa| {
                TcpStream::connect_timeout(&sa, Duration::from_secs(2)).map_err(|e| e.to_string())
            });
        let mut s = match conn {
            Ok(s) => s,
            Err(e) => {
                *out.lock().unwrap() =
                    json!({ "connected": false, "error": e, "original": original });
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }
        };
        let _ = s.set_read_timeout(Some(Duration::from_millis(500)));
        if connected_once {
            a.reconnected();
        }
        connected_once = true;
        let mut framer = Framer::default();
        let joined = Instant::now();
        let mut tick = Instant::now();
        let mut idle = Instant::now();
        let error = loop {
            if stop.load(Ordering::Relaxed) {
                return;
            }
            match s.read(&mut buf) {
                Ok(0) => break "the relay closed the connection".to_string(),
                Ok(n) => {
                    framer.feed(&buf[..n], &mut a);
                    idle = Instant::now();
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    if idle.elapsed() > Duration::from_secs(5) {
                        break "nothing received for 5 s".to_string();
                    }
                }
                Err(e) => break e.to_string(),
            }
            if tick.elapsed() >= Duration::from_secs(1) {
                tick = Instant::now();
                let mut v = a.second();
                v["connected"] = json!(true);
                v["original"] = json!(original);
                *out.lock().unwrap() = v;
                // Au journal : une ligne par contrôle et par minute au plus (le nombre d'erreurs
                // depuis la précédente), pas une par seconde sur un flux abîmé.
                // Pas les erreurs du branchement, ni celles d'un relais (un multiplex refait par le
                // Core : elles ne disent rien de la source).
                let now = a.first_priority();
                if !original || joined.elapsed() < JOIN {
                    before = now;
                    continue;
                }
                for (i, ((id, n), (_, b))) in now.iter().zip(&before).enumerate() {
                    if n > b {
                        pending[i] += n - b;
                    }
                    if pending[i] > 0
                        && logged[i].is_none_or(|t| t.elapsed() >= Duration::from_secs(60))
                    {
                        p1(id, pending[i]);
                        pending[i] = 0;
                        logged[i] = Some(Instant::now());
                    }
                }
                before = now;
            }
        };
        let mut v = out.lock().unwrap().clone();
        v["connected"] = json!(false);
        v["error"] = json!(error);
        *out.lock().unwrap() = v;
        std::thread::sleep(Duration::from_secs(1));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Une section avec son CRC.
    fn with_crc(mut s: Vec<u8>) -> Vec<u8> {
        let c = crc32(&s);
        s.extend_from_slice(&c.to_be_bytes());
        s
    }

    /// Un paquet portant une section (pointer field 0), bourré de 0xFF.
    fn psi(pid: u16, cc: u8, section: &[u8]) -> Vec<u8> {
        let mut p = vec![0x47, 0x40 | (pid >> 8) as u8, pid as u8, 0x10 | cc, 0];
        p.extend_from_slice(section);
        p.resize(PKT, 0xFF);
        p
    }

    fn pat(pmt: u16) -> Vec<u8> {
        with_crc(vec![
            0x00,
            0xB0,
            13,
            0,
            1,
            0xC1,
            0,
            0,
            0,
            1,
            0xE0 | (pmt >> 8) as u8,
            pmt as u8,
        ])
    }

    fn pmt(pcr: u16, video: u16, audio: u16) -> Vec<u8> {
        let mut s = vec![
            0x02,
            0xB0,
            0,
            0,
            1,
            0xC1,
            0,
            0,
            0xE0 | (pcr >> 8) as u8,
            pcr as u8,
            0xF0,
            0,
        ];
        s.extend_from_slice(&[0x1B, 0xE0 | (video >> 8) as u8, video as u8, 0xF0, 0]);
        s.extend_from_slice(&[
            0x0F,
            0xE0 | (audio >> 8) as u8,
            audio as u8,
            0xF0,
            6,
            0x0A,
            4,
            b'f',
            b'r',
            b'a',
            0,
        ]);
        let len = s.len() - 3 + 4;
        s[2] = len as u8;
        with_crc(s)
    }

    /// Un paquet de données d'un PID, avec un PCR (en ticks de 27 MHz) s'il en faut un.
    fn es(pid: u16, cc: u8, pcr: Option<u64>) -> Vec<u8> {
        let mut p = vec![
            0x47,
            (pid >> 8) as u8,
            pid as u8,
            if pcr.is_some() { 0x30 } else { 0x10 } | cc,
        ];
        if let Some(v) = pcr {
            let (base, ext) = (v / 300, v % 300);
            p.extend_from_slice(&[
                7,
                0x10,
                (base >> 25) as u8,
                (base >> 17) as u8,
                (base >> 9) as u8,
                (base >> 1) as u8,
                ((base & 1) << 7) as u8 | 0x7E | (ext >> 8) as u8,
                ext as u8,
            ]);
        }
        p.resize(PKT, 0xAA);
        p
    }

    fn count(a: &Analyzer, id: &str) -> u64 {
        a.counts[idx(id)]
    }

    #[test]
    fn crc_of_a_known_section() {
        // La PAT d'un flux d'ffmpeg (programme 1 → PMT 0x1000).
        let s = [
            0x00, 0xB0, 0x0D, 0x00, 0x01, 0xC1, 0x00, 0x00, 0x00, 0x01, 0xF0, 0x00, 0x2A, 0xB1,
            0x04, 0xB2,
        ];
        assert_eq!(crc32(&s), 0);
    }

    #[test]
    fn structure_and_rates() {
        let mut a = Analyzer::default();
        a.packet(&psi(0, 0, &pat(0x100)));
        a.packet(&psi(0x100, 0, &pmt(0x101, 0x101, 0x102)));
        for i in 0..20u64 {
            a.packet(&es(0x101, (i % 16) as u8, Some(i * 27_000 * 20)));
            a.packet(&es(0x102, (i % 16) as u8, None));
        }
        let v = a.second();
        let p = &v["programs"][0];
        assert_eq!(p["pmtPid"], 0x100);
        assert_eq!(p["pcrPid"], 0x101);
        assert_eq!(p["streams"][0]["codec"], "H.264");
        assert_eq!(p["streams"][1]["codec"], "AAC");
        assert_eq!(p["streams"][1]["lang"], "fra");
        let pids: Vec<u64> = v["pids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["pid"].as_u64().unwrap())
            .collect();
        assert_eq!(pids, [0, 0x100, 0x101, 0x102]);
        assert_eq!(v["pids"][2]["pcr"], true);
        assert!(
            v["checks"]
                .as_array()
                .unwrap()
                .iter()
                .all(|c| c["total"] == 0),
            "{v}"
        );
    }

    #[test]
    fn continuity_errors_and_one_duplicate() {
        let mut a = Analyzer::default();
        for cc in [0, 1, 1, 2, 4, 5, 5, 5] {
            a.packet(&es(0x200, cc, None));
        }
        // 1 → 1 permis ; 2 → 4 : une ; 5 → 5 → 5 : le second doublon en est une.
        assert_eq!(count(&a, "cc"), 2);
        assert_eq!(a.pids[&0x200].cc_errors, 2);
    }

    #[test]
    fn pcr_gaps_and_tables_too_rare() {
        let mut a = Analyzer::default();
        a.packet(&psi(0, 0, &pat(0x100)));
        a.packet(&psi(0x100, 0, &pmt(0x101, 0x101, 0x102)));
        // PCR toutes les 20 ms pendant 0,4 s, puis un trou de 60 ms (2.3a), puis de 300 ms (2.3b).
        let mut t = 0u64;
        let mut cc = 0u8;
        for _ in 0..20 {
            a.packet(&es(0x101, cc, Some(t)));
            cc = (cc + 1) & 15;
            t += 540_000;
        }
        t += 1_080_000;
        a.packet(&es(0x101, cc, Some(t)));
        cc = (cc + 1) & 15;
        t += 8_100_000;
        a.packet(&es(0x101, cc, Some(t)));
        assert_eq!(count(&a, "pcrRepetition"), 1);
        assert_eq!(count(&a, "pcrDiscontinuity"), 1);
        // Le flux a avancé de plus de 0,5 s depuis la PAT et la PMT : une erreur chacune, une
        // seule par trou.
        a.second();
        a.second();
        assert_eq!(count(&a, "pat"), 1);
        assert_eq!(count(&a, "pmt"), 1);
    }

    #[test]
    fn bad_crc_and_transport_error() {
        let mut a = Analyzer::default();
        let mut s = pat(0x100);
        s[9] ^= 1;
        a.packet(&psi(0, 0, &s));
        assert_eq!(count(&a, "crc"), 1);
        let mut p = es(0x300, 0, None);
        p[1] |= 0x80;
        a.packet(&p);
        assert_eq!(count(&a, "transport"), 1);
    }

    #[test]
    fn the_framer_finds_and_loses_the_sync() {
        let mut a = Analyzer::default();
        let mut f = Framer::default();
        let mut data = vec![0x12, 0x34, 0x56];
        for cc in 0..4 {
            data.extend_from_slice(&es(0x400, cc, None));
        }
        // Un paquet tronqué (la synchro se perd), puis la suite.
        data.extend_from_slice(&es(0x400, 4, None)[..100]);
        for cc in 5..9 {
            data.extend_from_slice(&es(0x400, cc, None));
        }
        f.feed(&data[..500], &mut a);
        f.feed(&data[500..], &mut a);
        assert!(count(&a, "syncLoss") >= 1);
        assert_eq!(a.pids[&0x400].packets, 8);
        // La continuité saute de 3 à 5 : une erreur.
        assert_eq!(count(&a, "cc"), 1);
    }
}
