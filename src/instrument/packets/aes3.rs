//! Les données non-PCM d'un flux audio (ST 2110-31 AM824, ou PCM ST 2110-30 : ST 337 annexe A,
//! non standard), lues paire de canaux par paire :
//! - ST 337 : préambules Pa/Pb (16, 20 ou 24 bits), Pc (type de données, mode, drapeau d'erreur,
//!   numéro de flux), Pd (longueur en bits) ; période des salves (cadence), position du début de
//!   salve dans l'image (horodatage RTP de l'échantillon Pa, rapporté à l'époque : la ligne de
//!   commutation), salves tronquées, pertes de synchronisation ;
//! - Dolby E (type 28) : l'en-tête de la salve tel que le décrit publiquement FFmpeg
//!   (libavcodec/dolby_e_parse.c) — mot de synchro, clé, configuration de programmes, cadence et
//!   cadence d'origine, tailles des canaux. Le décodage du son (et le contrôle des CRC de la trame
//!   Dolby E) demande la licence Dolby : non fait ;
//! - S-ADM ST 2116 : une salve dont la charge porte un XML S-ADM (ou sa forme gzip).
use super::model21::unwrap_rtp;
use super::sadm;
use serde_json::{json, Value};
use std::collections::VecDeque;

/// Le format d'échantillon d'un flux.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    /// ST 2110-31 : mots AM824 de 32 bits (étiquette puis 24 bits).
    Am824,
    /// ST 2110-30 : PCM 24 bits.
    L24,
}

const PA: [(u32, u32, u32); 3] = [
    (16, 0xf872, 0x4e1f),
    (20, 0x6f872, 0x54e1f),
    (24, 0x96f872, 0xa54e1f),
];

/// La longueur de mot d'un couple (sous-trame 1, sous-trame 2) de 24 bits qui porte Pa/Pb.
pub fn preamble(a: u32, b: u32) -> Option<u32> {
    PA.iter().find_map(|&(wl, pa, pb)| {
        let s = 24 - wl;
        (a >> s == pa && b >> s == pb && a & ((1 << s) - 1) == 0).then_some(wl)
    })
}

/// La configuration de programmes Dolby E (index 0–23) : nom, canaux, programmes.
pub fn prog_conf(i: u32) -> Option<(&'static str, u32, u32)> {
    const T: [&str; 24] = [
        "5.1+2",
        "5.1+1+1",
        "4+4",
        "4+2+2",
        "4+2+1+1",
        "4+1+1+1+1",
        "2+2+2+2",
        "2+2+2+1+1",
        "2+2+1+1+1+1",
        "2+1+1+1+1+1+1",
        "1+1+1+1+1+1+1+1",
        "5.1",
        "4+2",
        "4+1+1",
        "2+2+2",
        "2+2+1+1",
        "2+1+1+1+1",
        "1+1+1+1+1+1",
        "4",
        "2+2",
        "2+1+1",
        "1+1+1+1",
        "7.1",
        "7.1 screen",
    ];
    let name = *T.get(i as usize)?;
    let ch = match i {
        0..=10 | 22 | 23 => 8,
        11..=17 => 6,
        _ => 4,
    };
    Some((name, ch, name.split('+').count() as u32))
}

/// La cadence d'un code Dolby E (le tableau de cadences de l'ATSC A/52).
pub fn frame_rate(code: u32) -> Option<&'static str> {
    Some(match code {
        1 => "23.98",
        2 => "24",
        3 => "25",
        4 => "29.97",
        5 => "30",
        6 => "50",
        7 => "59.94",
        8 => "60",
        _ => return None,
    })
}

struct BitRead<'a> {
    w: &'a [u32],
    wl: u32,
    pos: usize,
}

impl BitRead<'_> {
    fn get(&mut self, n: u32) -> Option<u32> {
        let mut v = 0;
        for _ in 0..n {
            let k = self.pos / self.wl as usize;
            let bit = self.wl as usize - 1 - self.pos % self.wl as usize;
            v = (v << 1) | ((*self.w.get(k)? >> bit) & 1);
            self.pos += 1;
        }
        Some(v)
    }
}

/// L'en-tête d'une salve Dolby E (mots de `wl` bits, après Pa Pb Pc Pd).
pub fn dolby_e(words: &[u32], wl: u32) -> Result<Value, &'static str> {
    let sync = *words.first().ok_or("empty")?;
    let ok = match wl {
        16 => sync & 0xfffe == 0x078e,
        20 => sync & 0xffffe == 0x0788e,
        24 => sync & 0xfffffe == 0x07888e,
        _ => false,
    };
    if !ok {
        return Err("no_sync_word");
    }
    let key_present = sync & 1 == 1;
    let (key, start) = if key_present {
        (*words.get(1).ok_or("truncated")?, 2)
    } else {
        (0, 1)
    };
    let data: Vec<u32> = words[start.min(words.len())..]
        .iter()
        .map(|w| w ^ key)
        .collect();
    let mut r = BitRead {
        w: &data,
        wl,
        pos: 0,
    };
    r.get(4).ok_or("truncated")?;
    let mtd = r.get(10).ok_or("truncated")?;
    if mtd == 0 {
        return Err("invalid_metadata_size");
    }
    let pc = r.get(6).ok_or("truncated")?;
    let (name, nch, nprog) = prog_conf(pc).ok_or("invalid_program_config")?;
    let fr = r.get(4).ok_or("truncated")?;
    let fro = r.get(4).ok_or("truncated")?;
    let sizes: Vec<u32> = (0..nch)
        .map(|_| r.get(10))
        .collect::<Option<_>>()
        .ok_or("truncated")?;
    let ext = r.get(8).ok_or("truncated")?;
    let meter = r.get(8).ok_or("truncated")?;
    r.get(10 * nprog).ok_or("truncated")?;
    let mut rev = Vec::new();
    for _ in 0..nch {
        rev.push(r.get(4).ok_or("truncated")?);
        r.get(20).ok_or("truncated")?;
    }
    Ok(json!({
        "keyPresent": key_present,
        "metadataWords": mtd,
        "programConfig": pc,
        "programConfigName": name,
        "channels": nch,
        "programs": nprog,
        "frameRateCode": fr,
        "frameRate": frame_rate(fr),
        "originalFrameRateCode": fro,
        "originalFrameRate": frame_rate(fro),
        "channelSizes": sizes,
        "extensionSize": ext,
        "meterSize": meter,
        "revisionIds": rev,
    }))
}

/// Les mots d'une charge en octets (16 et 24 bits alignés ; 20 bits enchaînés).
fn to_bytes(words: &[u32], wl: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(words.len() * 3);
    let (mut acc, mut n) = (0u64, 0u32);
    for &w in words {
        acc = (acc << wl) | w as u64;
        n += wl;
        while n >= 8 {
            out.push((acc >> (n - 8)) as u8);
            n -= 8;
        }
    }
    out
}

const MAX_WORDS: usize = 1 << 19;

enum Scan {
    Idle,
    Header {
        wl: u32,
        at: u128,
    },
    Payload {
        wl: u32,
        at: u128,
        pc: u32,
        pd: u32,
        words: Vec<u32>,
    },
}

/// Une paire de canaux.
pub struct Pair {
    scan: Scan,
    pub bursts: u64,
    pub error_flags: u64,
    pub sync_errors: u64,
    pub truncated: u64,
    pub data_type: Option<u32>,
    pub word_length: Option<u32>,
    pub stream: Option<u32>,
    periods: VecDeque<u64>,
    last_pa: Option<u128>,
    pub last_at_ms: Option<i64>,
    pub dolby: Option<Value>,
    pub dolby_error: Option<&'static str>,
    pub sadm: Option<Value>,
    pub sadm_meta: Option<Value>,
    /// Le début de la dernière salve, en échantillons à 48 kHz depuis l'époque.
    pub pa: Option<u128>,
}

impl Default for Pair {
    fn default() -> Self {
        Pair {
            scan: Scan::Idle,
            bursts: 0,
            error_flags: 0,
            sync_errors: 0,
            truncated: 0,
            data_type: None,
            word_length: None,
            stream: None,
            periods: VecDeque::new(),
            last_pa: None,
            last_at_ms: None,
            dolby: None,
            dolby_error: None,
            sadm: None,
            sadm_meta: None,
            pa: None,
        }
    }
}

impl Pair {
    /// Un échantillon de la paire (deux mots de 24 bits) à l'échantillon `at` (48 kHz, époque).
    fn push(&mut self, a: u32, b: u32, at: u128, ms: i64) {
        match std::mem::replace(&mut self.scan, Scan::Idle) {
            Scan::Idle => {
                if let Some(wl) = preamble(a, b) {
                    self.scan = Scan::Header { wl, at };
                }
            }
            Scan::Header { wl, at } => {
                let s = 24 - wl;
                let (pc, pd) = (a >> s, b >> s);
                self.scan = Scan::Payload {
                    wl,
                    at,
                    pc,
                    pd,
                    words: Vec::new(),
                };
            }
            Scan::Payload {
                wl,
                at: pa,
                pc,
                pd,
                mut words,
            } => {
                let s = 24 - wl;
                // Une nouvelle salve avant la fin de la précédente : tronquée.
                if let Some(wl2) = preamble(a, b) {
                    self.truncated += 1;
                    self.scan = Scan::Header { wl: wl2, at };
                    return;
                }
                if words.len() < MAX_WORDS {
                    words.push(a >> s);
                    words.push(b >> s);
                }
                if (words.len() as u64) * wl as u64 >= pd as u64 {
                    self.burst(wl, pa, pc, pd, &words, ms);
                } else {
                    self.scan = Scan::Payload {
                        wl,
                        at: pa,
                        pc,
                        pd,
                        words,
                    };
                }
            }
        }
    }

    fn burst(&mut self, wl: u32, pa: u128, pc: u32, _pd: u32, words: &[u32], ms: i64) {
        self.bursts += 1;
        let t = pc & 0x1f;
        self.data_type = Some(t);
        self.word_length = Some(wl);
        self.stream = Some((pc >> 13) & 7);
        self.error_flags += ((pc >> 7) & 1) as u64;
        self.last_at_ms = Some(ms);
        if let Some(prev) = self.last_pa {
            let p = pa.saturating_sub(prev) as u64;
            if let Some(&m) = self.periods.back() {
                // La période des salves change (salve manquante, ou déplacée) : synchro perdue.
                if p.abs_diff(m) > 2 {
                    self.sync_errors += 1;
                }
            }
            self.periods.push_back(p);
            if self.periods.len() > 16 {
                self.periods.pop_front();
            }
        }
        self.last_pa = Some(pa);
        self.pa = Some(pa);
        if t == 28 {
            match dolby_e(words, wl) {
                Ok(v) => {
                    self.dolby = Some(v);
                    self.dolby_error = None;
                }
                Err(e) => self.dolby_error = Some(e),
            }
        }
        let bytes = to_bytes(words, wl);
        if let Some((xml, gz, off)) = sadm::extract(&bytes) {
            self.sadm_meta = Some(json!({
                "compressed": gz,
                "header": bytes[..off].iter().map(|b| format!("{b:02x}")).collect::<String>(),
                "sizeBytes": xml.len(),
                "standard": "ST 2116",
            }));
            self.sadm = sadm::parse(&xml).ok();
        }
    }

    /// La période des salves (échantillons), médiane des dernières.
    pub fn period(&self) -> Option<u64> {
        let mut v: Vec<u64> = self.periods.iter().copied().collect();
        v.sort_unstable();
        v.get(v.len() / 2).copied()
    }
}

/// Un flux audio lu pour ses données non-PCM.
pub struct AudioFlow {
    pub format: Format,
    pub channels: Option<usize>,
    prev: Option<(u32, usize)>,
    /// Le nombre de canaux candidat et combien de paquets de suite l'ont donné.
    cand: (usize, u32),
    pub pairs: Vec<Pair>,
    pub packet_samples: Option<u32>,
}

impl AudioFlow {
    pub fn new(format: Format) -> AudioFlow {
        AudioFlow {
            format,
            channels: None,
            prev: None,
            cand: (0, 0),
            pairs: Vec::new(),
            packet_samples: None,
        }
    }

    /// Une charge utile RTP (après l'en-tête), son horodatage RTP, son arrivée (ns), à `ms`.
    pub fn push(&mut self, payload: &[u8], rtp: u32, arrival_ns: u64, ms: i64) {
        let bps = match self.format {
            Format::Am824 => 4,
            Format::L24 => 3,
        };
        let words = payload.len() / bps;
        // Les canaux : mots par paquet / échantillons par paquet (l'écart des horodatages RTP).
        if let Some((prtp, pwords)) = self.prev {
            let d = rtp.wrapping_sub(prtp);
            if d > 0 && d < 10_000 && (pwords as u32).is_multiple_of(d) && pwords == words {
                let ch = pwords / d as usize;
                // Trois paquets de suite d'accord (une perte double l'écart RTP).
                if self.cand.0 == ch {
                    self.cand.1 += 1;
                } else {
                    self.cand = (ch, 1);
                }
                if ch > 0 && self.cand.1 >= 3 && self.channels != Some(ch) {
                    self.channels = Some(ch);
                    self.pairs = (0..ch.div_ceil(2)).map(|_| Pair::default()).collect();
                }
                self.packet_samples = Some(d);
            }
        }
        self.prev = Some((rtp, words));
        let Some(ch) = self.channels else { return };
        let base = unwrap_rtp(rtp, arrival_ns, 48_000);
        let word = |k: usize| -> u32 {
            let o = k * bps;
            match self.format {
                Format::Am824 => {
                    u32::from_be_bytes([0, payload[o + 1], payload[o + 2], payload[o + 3]])
                }
                Format::L24 => u32::from_be_bytes([0, payload[o], payload[o + 1], payload[o + 2]]),
            }
        };
        for i in 0..words / ch {
            for (p, pair) in self.pairs.iter_mut().enumerate().take(ch / 2) {
                let (a, b) = (word(i * ch + 2 * p), word(i * ch + 2 * p + 1));
                pair.push(a, b, base + i as u128, ms);
            }
        }
    }

    /// La position d'une salve dans l'image (ns) pour une cadence d'image `num/den`.
    pub fn position_ns(pa: u128, rate: (u64, u64)) -> u64 {
        // L'instant de l'échantillon (ns) modulo la période d'image, en entiers.
        let t = pa * 1_000_000_000 / 48_000;
        let unit = rate.1 as u128 * 1_000_000_000;
        let k = t * rate.0 as u128 / unit;
        (t - k * unit / rate.0 as u128) as u64
    }

    pub fn snapshot(&self, rate: Option<(u64, u64)>, lines: Option<u32>, profile: &str) -> Value {
        let names = |t: u32| {
            crate::caps::catalog()
                .st337_data_types
                .iter()
                .find(|x| x.data_type as u32 == t)
                .map(|x| x.name.clone())
        };
        let mut subs = Vec::new();
        let pairs: Vec<Value> = self
            .pairs
            .iter()
            .enumerate()
            .filter(|(_, p)| p.bursts > 0)
            .map(|(i, p)| {
                let pos = match (p.pa, rate) {
                    (Some(pa), Some(r)) => Some(Self::position_ns(pa, r)),
                    _ => None,
                };
                let line_ns = match (rate, lines) {
                    (Some(r), Some(l)) => Some(r.1 as f64 * 1e9 / r.0 as f64 / l as f64),
                    _ => None,
                };
                if p.data_type == Some(28) || p.data_type == Some(31) {
                    subs.push((i, pos));
                }
                let annex_a = self.format == Format::L24;
                json!({
                    "pair": [2 * i + 1, 2 * i + 2],
                    "standard": if annex_a { "ST 337 Annex A" } else { "ST 337" },
                    "decoder": if annex_a { "st337a" } else { "st337" },
                    "profile": profile,
                    "dataType": p.data_type,
                    "name": p.data_type.and_then(names),
                    "wordLength": p.word_length,
                    "stream": p.stream,
                    "bursts": p.bursts,
                    "periodSamples": p.period(),
                    "burstRate": p.period().map(|s| 48_000.0 / s as f64),
                    "errorFlags": p.error_flags,
                    "syncErrors": p.sync_errors,
                    "truncated": p.truncated,
                    "positionUs": pos.map(|n| n as f64 / 1e3),
                    "positionLines": pos.zip(line_ns).map(|(n, l)| n as f64 / l),
                    "lastAt": p.last_at_ms,
                    "dolbyE": p.dolby,
                    "dolbyEError": p.dolby_error,
                    "crc": Value::Null,
                    "sadm": p.sadm_meta,
                })
            })
            .collect();
        // Deux sous-flux (ED2 : Dolby E + extension) : leur écart dans l'image.
        let misalign = match subs.as_slice() {
            [(_, Some(a)), (_, Some(b)), ..] => {
                let tf = rate.map(|r| r.1 as f64 * 1e9 / r.0 as f64).unwrap_or(0.0);
                let mut d = *b as f64 - *a as f64;
                if tf > 0.0 && d.abs() > tf / 2.0 {
                    d -= d.signum() * tf;
                }
                json!({ "intraUs": d / 1e3, "interFrames": Value::Null })
            }
            _ => Value::Null,
        };
        let sadm = self.pairs.iter().find_map(|p| p.sadm.clone());
        let sadm_meta = self.pairs.iter().find_map(|p| p.sadm_meta.clone());
        json!({
            "format": match self.format { Format::Am824 => "AM824", Format::L24 => "L24" },
            "channels": self.channels,
            "packetSamples": self.packet_samples,
            "pairs": pairs,
            "misalignment": misalign,
            "sadm": sadm,
            "sadmContainer": sadm_meta,
        })
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Une salve ST 337 en mots de `wl` bits, rangés à gauche sur 24 bits, en paires (a, b).
    pub fn burst(wl: u32, data_type: u32, payload: &[u32]) -> Vec<(u32, u32)> {
        let (_, pa, pb) = PA.iter().copied().find(|x| x.0 == wl).unwrap();
        let s = 24 - wl;
        let pd = payload.len() as u32 * wl;
        let mut v = vec![(pa << s, pb << s), (data_type << s, pd << s)];
        for c in payload.chunks(2) {
            v.push((c[0] << s, c.get(1).copied().unwrap_or(0) << s));
        }
        v
    }

    /// Une salve Dolby E (20 bits, sans clé) : configuration 5.1+2, 25 im/s.
    pub fn dolby_payload() -> Vec<u32> {
        // Mot 0 : synchro 0x0788E (clé absente) ; puis le flux de bits des métadonnées.
        let mut bits: Vec<(u32, u32)> = vec![(0, 4), (40, 10), (0, 6), (3, 4), (3, 4)];
        bits.extend((0..8).map(|_| (100u32, 10u32)));
        bits.extend([(0, 8), (0, 8), (0, 20)]);
        bits.extend((0..8).map(|_| (0u32, 24u32)));
        let mut words = vec![0x0788e];
        let (mut acc, mut n) = (0u64, 0u32);
        for (v, w) in bits {
            acc = (acc << w) | v as u64;
            n += w;
            while n >= 20 {
                words.push(((acc >> (n - 20)) & 0xfffff) as u32);
                n -= 20;
            }
        }
        words.push(((acc << (20 - n)) & 0xfffff) as u32);
        while words.len() < 64 {
            words.push(0);
        }
        words
    }

    #[test]
    fn preambles_of_each_word_length() {
        assert_eq!(preamble(0xf87200, 0x4e1f00), Some(16));
        assert_eq!(preamble(0x6f8720, 0x54e1f0), Some(20));
        assert_eq!(preamble(0x96f872, 0xa54e1f), Some(24));
        assert_eq!(preamble(0xf87201, 0x4e1f00), None);
        assert_eq!(prog_conf(0), Some(("5.1+2", 8, 2)));
        assert_eq!(prog_conf(21), Some(("1+1+1+1", 4, 4)));
    }

    #[test]
    fn dolby_e_header_is_read() {
        let v = dolby_e(&dolby_payload(), 20).unwrap();
        assert_eq!(v["programConfigName"], "5.1+2");
        assert_eq!(v["frameRate"], "25");
        assert_eq!(v["channels"], 8);
        assert_eq!(v["channelSizes"][0], 100);
        assert_eq!(dolby_e(&[0x12345], 20).unwrap_err(), "no_sync_word");
    }

    /// Un paquet AM824 (2 canaux, 48 échantillons) depuis des paires (a, b).
    fn am824(pairs: &[(u32, u32)]) -> Vec<u8> {
        pairs
            .iter()
            .flat_map(|&(a, b)| {
                let mut w = vec![0u8];
                w.extend(&a.to_be_bytes()[1..]);
                w.push(0);
                w.extend(&b.to_be_bytes()[1..]);
                w
            })
            .collect()
    }

    #[test]
    fn st337_dolby_e_on_aes3_with_period_and_position() {
        let mut f = AudioFlow::new(Format::Am824);
        // 1920 échantillons par image (25 im/s) ; une salve Dolby E au début de chaque image,
        // 96 échantillons après la frontière d'image.
        let start = 1_766_000_000u128 * 48_000; // une seconde entière : frontière d'image
        let mut samples: Vec<(u32, u32)> = Vec::new();
        for _ in 0..4 {
            let mut img = vec![(0u32, 0u32); 96];
            img.extend(burst(20, 28, &dolby_payload()));
            img.resize(1920, (0, 0));
            samples.extend(img);
        }
        for (k, chunk) in samples.chunks(48).enumerate() {
            let at = start + k as u128 * 48;
            let rtp = (at & 0xffff_ffff) as u32;
            let arrival = (at * 1_000_000_000 / 48_000) as u64 + 500_000;
            f.push(&am824(chunk), rtp, arrival, k as i64);
        }
        assert_eq!(f.channels, Some(2));
        let p = &f.pairs[0];
        // Les quatre premiers paquets servent à compter les canaux : la première salve (au
        // troisième) n'est pas lue.
        assert_eq!(p.bursts, 3);
        assert_eq!(p.period(), Some(1920));
        assert_eq!(p.sync_errors, 0);
        let s = f.snapshot(Some((25, 1)), Some(1125), "TECH_SPECS");
        let pair = &s["pairs"][0];
        assert_eq!(pair["name"], "Dolby E");
        assert_eq!(pair["wordLength"], 20);
        assert_eq!(pair["burstRate"], 25.0);
        assert_eq!(pair["positionUs"], 2000.0);
        assert_eq!(pair["dolbyE"]["programConfigName"], "5.1+2");
        assert!(pair["crc"].is_null());
    }

    #[test]
    fn sadm_in_a_st337_burst() {
        let xml = super::sadm::tests::XML.as_bytes();
        let mut words: Vec<u32> = xml
            .chunks(2)
            .map(|c| (c[0] as u32) << 8 | *c.get(1).unwrap_or(&0) as u32)
            .collect();
        words.insert(0, 0x0102);
        let mut pairs = burst(16, 31, &words);
        pairs.push((0, 0));
        let mut p = Pair::default();
        for (i, (a, b)) in pairs.iter().enumerate() {
            p.push(*a, *b, i as u128, 0);
        }
        assert_eq!(p.bursts, 1);
        assert_eq!(p.sadm.as_ref().unwrap()["programmes"][0]["id"], "APR_1001");
        assert_eq!(p.sadm_meta.as_ref().unwrap()["header"], "0102");
    }
}
