//! Ce qu'un chemin d'un flux donne, paquet par paquet : écart entre paquets (IAT : par seconde,
//! bougies de 80 ms, histogramme), en-têtes (TTL, DSCP, IP et MAC source, SSRC, PT), suite RTP,
//! nuage Packet Flow (rangées de 100 ms), modèle ST 2110-21 par image, et selon l'essence : ANC,
//! données audio (ST 337, Dolby E, S-ADM), JPEG XS (TR-08, TR-07).
use super::aes3::{AudioFlow, Format};
use super::anc::AncFlow;
use super::jxs::{Tr07, Tr08};
use super::model21::{self, FrameResult, Raster};
use crate::instrument::capture::Udp;
use crate::instrument::rtp::{self, SeqTrack};
use serde_json::{json, Value};
use std::collections::VecDeque;

/// Ce que porte un flux, d'après sa norme.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Video20,
    Video22,
    Audio(Format),
    Anc,
    Fast,
    Other,
}

pub fn kind_of(standard: &str, essence: &str) -> Kind {
    match standard
        .trim_start_matches("ST ")
        .trim_start_matches("2110-")
    {
        "20" => Kind::Video20,
        "22" => Kind::Video22,
        "30" => Kind::Audio(Format::L24),
        "31" => Kind::Audio(Format::Am824),
        "40" => Kind::Anc,
        "41" => Kind::Fast,
        _ => match essence {
            "video" => Kind::Video20,
            "audio" => Kind::Audio(Format::L24),
            "anc" => Kind::Anc,
            _ => Kind::Other,
        },
    }
}

/// La longueur gardée d'un paquet : la vidéo non compressée n'a besoin que de ses en-têtes.
pub fn snaplen(k: Kind) -> u32 {
    match k {
        Kind::Video20 => 128,
        Kind::Video22 => 1024,
        _ => super::ring::FULL,
    }
}

/// Le décalage de la charge utile RTP (CSRC et extension comprises).
pub fn rtp_payload(p: &[u8]) -> Option<usize> {
    if p.len() < 12 || p[0] >> 6 != 2 {
        return None;
    }
    let mut o = 12 + 4 * (p[0] & 0x0f) as usize;
    if p[0] & 0x10 != 0 {
        let l = u16::from_be_bytes([*p.get(o + 2)?, *p.get(o + 3)?]) as usize;
        o += 4 + 4 * l;
    }
    (o <= p.len()).then_some(o)
}

#[derive(Clone, Copy, Default)]
struct Agg {
    min: f64,
    max: f64,
    sum: f64,
    n: u64,
}

impl Agg {
    fn push(&mut self, v: f64) {
        if self.n == 0 {
            self.min = v;
            self.max = v;
        } else {
            self.min = self.min.min(v);
            self.max = self.max.max(v);
        }
        self.sum += v;
        self.n += 1;
    }
}

/// Les bornes de l'histogramme des IAT (µs) : 8 classes par décade, de 0,1 µs à 100 ms.
pub const HIST_BINS: usize = 48;
pub fn hist_edges() -> Vec<f64> {
    (0..=HIST_BINS)
        .map(|k| 0.1 * 10f64.powf(k as f64 / 8.0))
        .collect()
}
fn hist_bin(us: f64) -> usize {
    if us <= 0.1 {
        return 0;
    }
    ((8.0 * (us / 0.1).log10()).floor() as usize).min(HIST_BINS - 1)
}

const CANDLE_MS: i64 = 80;
const ROW_MS: i64 = 100;
const SERIES_KEEP: usize = 600;
const CANDLES_KEEP: usize = 1500;
const ROWS_KEEP: usize = 300;
const ROW_SAMPLES: usize = 40;

/// Un chemin d'un flux.
pub struct Leg {
    pub flow: String,
    pub name: String,
    pub path: usize,
    pub addr: String,
    pub essence: String,
    pub standard: Option<String>,
    pub kind: Kind,
    pub packets: u64,
    pub bytes: u64,
    pub seq: SeqTrack,
    last_ns: Option<u64>,
    pub last_ms: Option<i64>,
    pub hdr: Option<Udp>,
    pub ssrc: Option<u32>,
    pub pt: Option<u8>,
    // IAT
    sec: i64,
    sec_agg: Agg,
    series: VecDeque<[f64; 4]>,
    candle_t: i64,
    candle: Vec<f64>,
    candles: VecDeque<[f64; 6]>,
    hist: VecDeque<(i64, [u32; HIST_BINS])>,
    // Packet Flow
    pps_prev: Option<f64>,
    sec_packets: u64,
    row_t: i64,
    row: Vec<f32>,
    row_seen: u64,
    row_lost: u64,
    rows: VecDeque<(i64, Vec<f32>, u64, bool)>,
    // ST 2110-21
    frame: Vec<u64>,
    frame_rtp: u32,
    frame_index: u64,
    sampled: bool,
    prev_last: Option<u64>,
    pub frames21: VecDeque<(i64, FrameResult)>,
    series21: VecDeque<Value>,
    rtp_deltas: VecDeque<u32>,
    last_frame_rtp: Option<u32>,
    // Les essences
    pub anc: Option<AncFlow>,
    pub audio: Option<AudioFlow>,
    pub tr08: Option<Tr08>,
    pub tr07: Option<Tr07>,
    pub fast: Option<FastMeta>,
}

/// ST 2110-41 : les éléments de données rassemblés jusqu'au marqueur, puis S-ADM (ST 2127).
#[derive(Default)]
pub struct FastMeta {
    buf: Vec<u8>,
    pub items: u64,
    pub data_type: Option<u32>,
    pub sadm: Option<Value>,
    pub container: Option<Value>,
    pub errors: u64,
}

impl FastMeta {
    fn push(&mut self, p: &[u8], marker: bool) {
        if self.buf.len() < 4 << 20 {
            self.buf.extend_from_slice(p);
        }
        if !marker {
            return;
        }
        let b = std::mem::take(&mut self.buf);
        self.items += 1;
        // L'en-tête de l'élément (ST 2110-41) : type sur 22 bits en tête du premier mot.
        if b.len() >= 4 {
            self.data_type = Some(u32::from_be_bytes([b[0], b[1], b[2], b[3]]) >> 10);
        }
        match super::sadm::extract(&b) {
            Some((xml, gz, off)) => {
                self.container = Some(json!({
                    "compressed": gz,
                    "header": b[..off].iter().map(|x| format!("{x:02x}")).collect::<String>(),
                    "sizeBytes": xml.len(),
                    "standard": "ST 2127-2 / ST 2127-10",
                }));
                match super::sadm::parse(&xml) {
                    Ok(v) => self.sadm = Some(v),
                    Err(_) => self.errors += 1,
                }
            }
            None => self.errors += 1,
        }
    }
}

/// Le contexte d'un paquet : PTP local verrouillé, format de la vidéo, échantillonnage (CPU).
pub struct Ctx {
    pub locked: bool,
    pub raster: Option<Raster>,
    pub rate: Option<(u64, u64)>,
    pub sample: u64,
}

impl Leg {
    pub fn new(
        flow: &str,
        name: &str,
        path: usize,
        addr: &str,
        essence: &str,
        standard: Option<String>,
    ) -> Leg {
        let kind = kind_of(standard.as_deref().unwrap_or(""), essence);
        Leg {
            flow: flow.into(),
            name: name.into(),
            path,
            addr: addr.into(),
            essence: essence.into(),
            standard,
            kind,
            packets: 0,
            bytes: 0,
            seq: SeqTrack::default(),
            last_ns: None,
            last_ms: None,
            hdr: None,
            ssrc: None,
            pt: None,
            sec: 0,
            sec_agg: Agg::default(),
            series: VecDeque::new(),
            candle_t: 0,
            candle: Vec::new(),
            candles: VecDeque::new(),
            hist: VecDeque::new(),
            pps_prev: None,
            sec_packets: 0,
            row_t: 0,
            row: Vec::new(),
            row_seen: 0,
            row_lost: 0,
            rows: VecDeque::new(),
            frame: Vec::new(),
            frame_rtp: 0,
            frame_index: 0,
            sampled: true,
            prev_last: None,
            frames21: VecDeque::new(),
            series21: VecDeque::new(),
            rtp_deltas: VecDeque::new(),
            last_frame_rtp: None,
            anc: (kind == Kind::Anc).then(AncFlow::default),
            audio: match kind {
                Kind::Audio(f) => Some(AudioFlow::new(f)),
                _ => None,
            },
            tr08: (kind == Kind::Video22).then(Tr08::default),
            tr07: None,
            fast: (kind == Kind::Fast).then(FastMeta::default),
        }
    }

    /// La lecture reprend après un arrêt : ni écart entre paquets ni perte de part et d'autre.
    pub fn resume(&mut self) {
        self.last_ns = None;
        self.seq.resume();
        self.candle.clear();
        self.row.clear();
        (self.sec, self.sec_agg, self.sec_packets) = (0, Agg::default(), 0);
        (self.candle_t, self.row_t, self.row_seen, self.row_lost) = (0, 0, 0, 0);
        self.frame.clear();
        self.prev_last = None;
    }

    fn forgive_one(&mut self) {
        if self.row_lost > 0 {
            self.row_lost -= 1;
        } else if let Some(r) = self.rows.back_mut() {
            r.2 = r.2.saturating_sub(1);
        }
    }

    /// Les pertes vues depuis `from` (ms) sont celles de la lecture de Probe.
    pub fn forgive(&mut self, from: i64) {
        self.row_lost = 0;
        for r in self.rows.iter_mut().rev().take_while(|r| r.0 >= from) {
            r.2 = 0;
            r.3 &= !r.1.is_empty();
        }
    }

    fn roll_second(&mut self, sec: i64) {
        if self.sec != 0 {
            let a = self.sec_agg;
            if a.n > 0 {
                self.series
                    .push_back([(self.sec * 1000) as f64, a.min, a.sum / a.n as f64, a.max]);
            }
            if self.series.len() > SERIES_KEEP {
                self.series.pop_front();
            }
            if sec == self.sec + 1 {
                self.pps_prev = Some(self.sec_packets as f64);
            }
        }
        self.sec = sec;
        self.sec_agg = Agg::default();
        self.sec_packets = 0;
    }

    fn roll_candle(&mut self, t: i64) {
        if !self.candle.is_empty() {
            let v = &mut self.candle;
            v.sort_by(f64::total_cmp);
            let q = |f: f64| v[((v.len() - 1) as f64 * f).round() as usize];
            self.candles.push_back([
                self.candle_t as f64,
                v[0],
                q(0.25),
                q(0.5),
                q(0.75),
                v[v.len() - 1],
            ]);
            if self.candles.len() > CANDLES_KEEP {
                self.candles.pop_front();
            }
            v.clear();
        }
        self.candle_t = t;
    }

    fn roll_row(&mut self, t: i64) {
        if self.row_t != 0 {
            // Un flux lent (quelques paquets par seconde) a des rangées vides sans être coupé.
            let dense = self.pps_prev.is_some_and(|p| p >= 20.0);
            let cut = self.row_seen == 0 && dense;
            self.rows.push_back((
                self.row_t,
                std::mem::take(&mut self.row),
                self.row_lost,
                cut,
            ));
            if self.rows.len() > ROWS_KEEP {
                self.rows.pop_front();
            }
            // Les rangées sans paquet jusqu'à celle-ci : coupure.
            let mut k = self.row_t + ROW_MS;
            while k < t && self.rows.len() < ROWS_KEEP + 1 && t - k < 3_000 {
                self.rows.push_back((k, Vec::new(), 0, dense));
                k += ROW_MS;
            }
            while self.rows.len() > ROWS_KEEP {
                self.rows.pop_front();
            }
        }
        self.row_t = t;
        self.row_seen = 0;
        self.row_lost = 0;
    }

    /// Un paquet : trame Ethernet, en-tête UDP lu, arrivée (TAI ns), heure du serveur (ms).
    pub fn push(&mut self, frame: &[u8], orig: u32, u: &Udp, tai: u64, ms: i64, ctx: &Ctx) {
        self.packets += 1;
        self.bytes += orig as u64;
        self.last_ms = Some(ms);
        self.hdr = Some(*u);
        let payload = &frame[u.payload.min(frame.len())..];
        let h = rtp::header(payload);
        let mut lost = 0;
        if let Some(h) = h {
            self.ssrc = Some(h.ssrc);
            self.pt = Some(h.pt);
            match self.seq.push(h.ssrc, h.seq) {
                rtp::Seq::Gap(n) => lost = n as u64,
                // En désordre : la perte comptée plus tôt n'en était pas une.
                rtp::Seq::Late => self.forgive_one(),
                _ => {}
            }
        }
        let sec = ms.div_euclid(1000);
        if sec != self.sec {
            self.roll_second(sec);
        }
        self.sec_packets += 1;
        let video = matches!(self.kind, Kind::Video20 | Kind::Video22);
        // Une vidéo échantillonnée (budget CPU) : les images sautées ne sont que comptées.
        let full = !video || self.sampled;
        let iat_us = self.last_ns.map(|l| tai.saturating_sub(l) as f64 / 1e3);
        self.last_ns = Some(tai);
        if full {
            if let Some(d) = iat_us {
                self.sec_agg.push(d);
                let ct = ms - ms.rem_euclid(CANDLE_MS);
                if ct != self.candle_t {
                    self.roll_candle(ct);
                }
                if self.candle.len() < 8192 {
                    self.candle.push(d);
                }
                match self.hist.back_mut() {
                    Some((s, b)) if *s == sec => b[hist_bin(d)] += 1,
                    _ => {
                        let mut b = [0u32; HIST_BINS];
                        b[hist_bin(d)] += 1;
                        self.hist.push_back((sec, b));
                        while self.hist.front().is_some_and(|(s, _)| sec - s >= 10) {
                            self.hist.pop_front();
                        }
                    }
                }
            }
            let rt = ms - ms.rem_euclid(ROW_MS);
            if rt != self.row_t {
                self.roll_row(rt);
            }
            self.row_seen += 1;
            self.row_lost += lost;
            if let (Some(d), Some(pps)) = (iat_us, self.pps_prev.filter(|p| *p > 0.0)) {
                let nominal = 1e6 / pps;
                let x = (d / nominal) as f32;
                // Un échantillon régulier de la rangée (au plus 40).
                let every = ((pps / 10.0) / ROW_SAMPLES as f64).ceil().max(1.0) as u64;
                if self.row_seen.is_multiple_of(every) && self.row.len() < ROW_SAMPLES {
                    self.row.push(x);
                }
            }
        }
        let Some(h) = h else { return };
        let off = rtp_payload(payload).unwrap_or(12);
        let body = &payload[off.min(payload.len())..];
        match self.kind {
            Kind::Video20 | Kind::Video22 => {
                if let Some(t) = &mut self.tr08 {
                    t.push(body, h.marker);
                }
                if self.sampled {
                    self.frame.push(tai);
                    self.frame_rtp = h.timestamp;
                }
                if h.marker {
                    self.end_frame(ms, ctx, tai);
                }
            }
            Kind::Anc => {
                if let Some(a) = &mut self.anc {
                    a.push(body, ms);
                }
            }
            Kind::Audio(_) => {
                if let Some(a) = &mut self.audio {
                    a.push(body, h.timestamp, tai, ms);
                }
            }
            Kind::Fast => {
                if let Some(f) = &mut self.fast {
                    f.push(body, h.marker);
                }
            }
            Kind::Other => {}
        }
    }

    /// Un paquet MPEG-TS (UDP direct ou RTP) : TR-07.
    pub fn push_ts(&mut self, body: &[u8], tai: u64) {
        self.tr07.get_or_insert_with(Tr07::default).push(body, tai);
    }

    /// La cadence d'image : celle du format, sinon l'écart des horodatages RTP (90 kHz).
    pub fn rate(&self, ctx: &Ctx) -> Option<(u64, u64)> {
        if ctx.rate.is_some() {
            return ctx.rate;
        }
        if self.rtp_deltas.len() < 4 {
            return None;
        }
        let avg =
            self.rtp_deltas.iter().map(|&d| d as f64).sum::<f64>() / self.rtp_deltas.len() as f64;
        const RATES: [(u64, u64); 10] = [
            (24000, 1001),
            (24, 1),
            (25, 1),
            (30000, 1001),
            (30, 1),
            (48, 1),
            (50, 1),
            (60000, 1001),
            (60, 1),
            (120, 1),
        ];
        let fps = 90_000.0 / avg;
        RATES
            .iter()
            .copied()
            .find(|(n, d)| ((*n as f64 / *d as f64) - fps).abs() / fps < 0.001)
    }

    fn end_frame(&mut self, ms: i64, ctx: &Ctx, tai: u64) {
        if let Some(p) = self.last_frame_rtp {
            let d = self.frame_rtp.wrapping_sub(p);
            if d > 0 && d < 90_000 {
                self.rtp_deltas.push_back(d);
                if self.rtp_deltas.len() > 16 {
                    self.rtp_deltas.pop_front();
                }
            }
        }
        if !self.frame.is_empty() {
            self.last_frame_rtp = Some(self.frame_rtp);
        }
        let raster = ctx.raster.or_else(|| {
            let c = self.tr08.as_ref()?.codestream.as_ref()?;
            model21::raster(c["height"].as_u64()? as u32, false)
        });
        if let (Some(raster), Some(rate)) = (raster, self.rate(ctx)) {
            if self.frame.len() >= 2 {
                if let Some(r) = model21::measure(&model21::Frame {
                    arrivals: &self.frame,
                    rtp: self.frame_rtp,
                    rate,
                    raster,
                    locked: ctx.locked,
                    prev_last: self.prev_last,
                }) {
                    self.frames21.push_back((ms, r));
                    while self.frames21.front().is_some_and(|(t, _)| ms - t > 1000) {
                        self.frames21.pop_front();
                    }
                }
            }
        }
        self.prev_last = self.sampled.then_some(tai);
        self.frame.clear();
        self.frame_index += 1;
        self.sampled = self.frame_index.is_multiple_of(ctx.sample.max(1));
    }

    /// Le verdict ST 2110-21 de la dernière seconde, ajouté à la série (une fois par seconde).
    pub fn tick21(&mut self, now_ms: i64, ctx: &Ctx) -> Option<Value> {
        let rate = self.rate(ctx)?;
        let raster = ctx.raster?;
        let frames: Vec<FrameResult> = self.frames21.iter().map(|(_, f)| *f).collect();
        let tf = model21::period_ns(rate);
        let v = model21::verdict(&frames, tf, raster)?;
        let avg = |f: &dyn Fn(&FrameResult) -> Option<i64>| {
            let x: Vec<i64> = frames.iter().filter_map(f).collect();
            (!x.is_empty()).then(|| x.iter().sum::<i64>() as f64 / x.len() as f64)
        };
        let tro = avg(&|f| f.tro_ns).map(|n| n / 1e6);
        let rtp_off = avg(&|f| f.rtp_offset_ns).map(|n| n / 1e3);
        let lat = avg(&|f| f.latency_ns).map(|n| n / 1e6);
        let row = json!([now_ms, v.cmax_peak, v.vrx_peak, tro, rtp_off, lat]);
        self.series21.push_back(row);
        if self.series21.len() > SERIES_KEEP {
            self.series21.pop_front();
        }
        Some(json!({ "verdict": v, "troMs": tro, "rtpOffsetUs": rtp_off, "latencyMs": lat }))
    }

    pub fn snapshot(
        &self,
        now_ms: i64,
        window_s: i64,
        ctx: &Ctx,
        last21: Option<&Value>,
        cloud: bool,
        from: Option<i64>,
    ) -> Value {
        let since = now_ms - window_s * 1000;
        // La seconde en cours compte aussi (un flux arrêté ne la clôt jamais).
        let cur = (self.sec_agg.n > 0).then(|| {
            let a = self.sec_agg;
            [(self.sec * 1000) as f64, a.min, a.sum / a.n as f64, a.max]
        });
        let win: Vec<&[f64; 4]> = self
            .series
            .iter()
            .chain(cur.iter())
            .filter(|s| s[0] as i64 >= since)
            .collect();
        let iat = if win.is_empty() {
            json!({ "last": null, "avg": null, "min": null, "max": null, "n": 0 })
        } else {
            let n: usize = win.len();
            json!({
                "last": win.last().map(|s| s[2]),
                "avg": win.iter().map(|s| s[2]).sum::<f64>() / n as f64,
                "min": win.iter().map(|s| s[1]).reduce(f64::min),
                "max": win.iter().map(|s| s[3]).reduce(f64::max),
                "n": n,
            })
        };
        let mut hist = [0u64; HIST_BINS];
        for (_, b) in &self.hist {
            for (k, c) in b.iter().enumerate() {
                hist[k] += *c as u64;
            }
        }
        let series: Vec<Value> = self
            .series
            .iter()
            .skip(tail(&self.series, from, 500, |s| s[0] as i64))
            .filter(|s| s[0] as i64 >= now_ms - 120_000)
            .map(|s| json!([s[0] as i64, s[1], s[2], s[3]]))
            .collect();
        let candles: Vec<Value> = self
            .candles
            .iter()
            .skip(tail(&self.candles, from, 500, |c| c[0] as i64))
            .filter(|c| c[0] as i64 >= now_ms - 120_000)
            .map(|c| {
                json!([
                    c[0] as i64,
                    r3(c[1]),
                    r3(c[2]),
                    r3(c[3]),
                    r3(c[4]),
                    r3(c[5])
                ])
            })
            .collect();
        let video = matches!(self.kind, Kind::Video20 | Kind::Video22);
        let rate = self.rate(ctx);
        let raster = ctx.raster.or_else(|| {
            let c = self.tr08.as_ref()?.codestream.as_ref()?;
            model21::raster(c["height"].as_u64()? as u32, false)
        });
        let st21 = if !video {
            json!({ "applicable": false, "reason": "ST 2110-21 applies to video" })
        } else if raster.is_none() || rate.is_none() {
            json!({ "applicable": true, "reason": "Video format unknown (no frame rate or raster)" })
        } else {
            let (r, rate) = (
                raster.unwrap_or(Raster {
                    active: 1,
                    total: 1,
                    tro_lines: 0,
                }),
                rate.unwrap_or((1, 1)),
            );
            let tf = model21::period_ns(rate);
            json!({
                "applicable": true,
                "rate": { "num": rate.0, "den": rate.1 },
                "raster": { "active": r.active, "total": r.total },
                "troDefaultMs": tf * r.tro_lines as f64 / r.total as f64 / 1e6,
                "absolute": ctx.locked,
                "last": last21,
                "series": self.series21.iter().skip(tail(&self.series21, from, 2_000, |v| v[0].as_i64().unwrap_or(0))).filter(|v| v[0].as_i64().unwrap_or(0) >= now_ms - 600_000).cloned().collect::<Vec<_>>(),
            })
        };
        let h = self.hdr;
        let mut v = json!({
            "flow": self.flow,
            "name": self.name,
            "path": if self.path == 0 { "Primary" } else { "Secondary" },
            "address": self.addr,
            "essence": self.essence,
            "standard": self.standard,
            "packets": self.packets,
            "bytes": self.bytes,
            "lastAt": self.last_ms,
            "seen": self.last_ms.is_some_and(|t| now_ms - t < 2000),
            "ttl": h.map(|h| h.ttl),
            "dscp": h.map(|h| h.dscp),
            "srcIp": h.map(|h| h.src.to_string()),
            "srcPort": h.map(|h| h.sport),
            "srcMac": h.map(|h| h.src_mac.iter().map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(":")),
            "ssrc": self.ssrc,
            "pt": self.pt,
            "seq": { "lost": self.seq.lost, "late": self.seq.late, "duplicates": self.seq.duplicates, "ssrcChanges": self.seq.ssrc_changes },
            "pps": self.pps_prev,
            "iat": iat,
            "iatSeries": series,
            "iatCandles": candles,
            "iatHistogram": { "edgesUs": hist_edges(), "counts": hist.to_vec() },
            "st2110_21": st21,
            "sampled": video && ctx.sample > 1,
        });
        if cloud {
            let rows: Vec<Value> = self
                .rows
                .iter()
                .skip(tail(&self.rows, from, 3_500, |r| r.0))
                .map(|(t, s, l, c)| json!({ "t": t, "samples": s.iter().map(|x| (*x as f64 * 1000.0).round() / 1000.0).collect::<Vec<_>>(), "lost": l, "cut": c }))
                .collect();
            v["cloud"] = json!({ "nominalUs": self.pps_prev.filter(|p| *p > 0.0).map(|p| 1e6 / p), "rowMs": ROW_MS, "rows": rows, "modes": modes(&self.rows) });
        }
        v
    }
}

/// Au millième.
fn r3(x: f64) -> f64 {
    (x * 1000.0).round() / 1000.0
}

/// Où commence ce que la lecture d'avant (`from`) n'avait pas : ce qui date de moins de `margin` ms
/// avant elle (une rangée se clôt après son début, une perte peut s'y corriger), et toujours les
/// trois dernières valeurs (un flux lent ou arrêté clôt la sienne bien plus tard).
fn tail<T>(l: &VecDeque<T>, from: Option<i64>, margin: i64, at: impl Fn(&T) -> i64) -> usize {
    let Some(from) = from else { return 0 };
    l.partition_point(|x| at(x) < from - margin)
        .min(l.len().saturating_sub(3))
}

/// Les modes des écarts (en écarts nominaux) sur les dernières rangées : les classes de 0,05 qui
/// portent au moins 15 % des échantillons.
fn modes(rows: &VecDeque<(i64, Vec<f32>, u64, bool)>) -> Vec<f64> {
    let mut bins = [0u32; 72];
    let mut n = 0;
    for (_, s, _, _) in rows.iter().rev().take(50) {
        for x in s {
            let k = ((*x / 0.05) as usize).min(71);
            bins[k] += 1;
            n += 1;
        }
    }
    if n == 0 {
        return Vec::new();
    }
    let mut out: Vec<(u32, f64)> = bins
        .iter()
        .enumerate()
        .filter(|(k, c)| {
            **c as f64 >= 0.15 * n as f64
                && (*k == 0 || bins[k - 1] <= **c)
                && (*k == 71 || bins[k + 1] <= **c)
        })
        .map(|(k, c)| (*c, k as f64 * 0.05 + 0.025))
        .collect();
    out.sort_by_key(|o| std::cmp::Reverse(o.0));
    out.into_iter()
        .take(3)
        .map(|(_, x)| (x * 1000.0).round() / 1000.0)
        .collect()
}

/// L'écart entre chemins (ST 2022-7) : l'arrivée d'un même numéro de séquence sur chacun.
pub struct PathDiff {
    at: [Vec<u64>; 2],
    sec: i64,
    agg: Agg,
    first: [u64; 2],
    pub last_first: [u64; 2],
    pub series: VecDeque<[f64; 4]>,
    pub matched: u64,
    /// Paquets par seconde (par chemin) : un numéro de séquence revient tous les 65536 paquets.
    pps: f64,
    count: u64,
}

impl Default for PathDiff {
    fn default() -> Self {
        PathDiff {
            at: [vec![0; 65536], vec![0; 65536]],
            sec: 0,
            agg: Agg::default(),
            first: [0; 2],
            last_first: [0; 2],
            series: VecDeque::new(),
            matched: 0,
            pps: 0.0,
            count: 0,
        }
    }
}

impl PathDiff {
    /// Le paquet `seq` arrivé sur le chemin `leg` (0 Primary) à `tai` (ns), à `ms`.
    pub fn push(&mut self, leg: usize, seq: u16, tai: u64, ms: i64) {
        let sec = ms.div_euclid(1000);
        if sec != self.sec {
            if self.agg.n > 0 {
                let a = self.agg;
                self.series
                    .push_back([(self.sec * 1000) as f64, a.sum / a.n as f64, a.min, a.max]);
                if self.series.len() > SERIES_KEEP {
                    self.series.pop_front();
                }
            }
            self.last_first = if sec == self.sec + 1 {
                self.first
            } else {
                [0, 0]
            };
            if sec == self.sec + 1 {
                self.pps = self.count as f64 / 2.0;
            }
            self.count = 0;
            self.first = [0, 0];
            self.agg = Agg::default();
            self.sec = sec;
        }
        self.count += 1;
        let other = self.at[1 - leg][seq as usize];
        // Le même numéro sur l'autre chemin, à moins d'une seconde et de 40 % d'un tour de
        // numéros (sinon c'est le même numéro d'un autre tour) : apparié.
        let span = if self.pps > 0.0 {
            (0.4 * 65536.0 / self.pps * 1e9).min(1e9) as u64
        } else {
            1_000_000_000
        };
        if other != 0 && tai.abs_diff(other) < span {
            let (p, s) = if leg == 0 { (tai, other) } else { (other, tai) };
            self.agg.push((p as f64 - s as f64) / 1e3);
            self.first[1 - leg] += 1;
            self.matched += 1;
            self.at[1 - leg][seq as usize] = 0;
        } else {
            self.at[leg][seq as usize] = tai;
        }
    }

    pub fn snapshot(&self, now_ms: i64, window_s: i64) -> Value {
        let since = now_ms - window_s * 1000;
        let cur = (self.agg.n > 0).then(|| {
            let a = self.agg;
            [(self.sec * 1000) as f64, a.sum / a.n as f64, a.min, a.max]
        });
        let w: Vec<&[f64; 4]> = self
            .series
            .iter()
            .chain(cur.iter())
            .filter(|s| s[0] as i64 >= since)
            .collect();
        let stats = if w.is_empty() {
            json!({ "last": null, "avg": null, "min": null, "max": null, "n": 0 })
        } else {
            json!({
                "last": w.last().map(|s| s[1]),
                "avg": w.iter().map(|s| s[1]).sum::<f64>() / w.len() as f64,
                "min": w.iter().map(|s| s[2]).reduce(f64::min),
                "max": w.iter().map(|s| s[3]).reduce(f64::max),
                "n": w.len(),
            })
        };
        json!({
            "pathDiffUs": stats,
            "series": self.series.iter().filter(|s| s[0] as i64 >= now_ms - 120_000).map(|s| json!([s[0] as i64, s[1], s[2], s[3]])).collect::<Vec<_>>(),
            "firstOn": { "Primary": self.last_first[0], "Secondary": self.last_first[1] },
            "matched": self.matched,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// La suite des courbes seulement, et toujours les dernières valeurs.
    #[test]
    fn only_what_is_new_is_sent_again() {
        let l: VecDeque<i64> = (0..100).map(|k| k * 100).collect();
        assert_eq!(tail(&l, None, 500, |x| *x), 0);
        assert_eq!(tail(&l, Some(9_000), 500, |x| *x), 85);
        assert_eq!(tail(&l, Some(60_000), 500, |x| *x), 97);
        assert_eq!(tail(&VecDeque::new(), Some(9), 0, |x: &i64| *x), 0);
    }

    /// Un paquet en désordre n'est pas une perte ; la reprise après un arrêt n'en est pas une non
    /// plus, et les pertes de la lecture de Probe se retirent.
    #[test]
    fn rows_show_what_the_flow_lost_only() {
        let mut l = Leg::new(
            "a",
            "A",
            0,
            "239.0.0.1:5004",
            "audio",
            Some("2110-30".into()),
        );
        let ctx = Ctx {
            locked: false,
            raster: None,
            rate: None,
            sample: 1,
        };
        let ip = std::net::Ipv4Addr::LOCALHOST;
        let u = Udp {
            src_mac: [0; 6],
            src: ip,
            dst: ip,
            sport: 1,
            dport: 2,
            ttl: 1,
            dscp: 0,
            payload: 0,
        };
        let push = |l: &mut Leg, seq: u16, ms: i64| {
            let mut p = vec![0x80, 0x61, (seq >> 8) as u8, seq as u8];
            p.extend([0, 0, 0, 0, 0, 0, 0, 9]);
            p.extend([0u8; 288]);
            l.push(&p, 300, &u, ms as u64 * 1_000_000, ms, &ctx);
        };
        let lost = |l: &Leg| l.row_lost + l.rows.iter().map(|r| r.2).sum::<u64>();
        for k in 0..2_000u16 {
            // 1 200 et 1 201 se croisent.
            let seq = match k {
                1_200 => 1_201,
                1_201 => 1_200,
                k => k,
            };
            push(&mut l, seq, 10_000 + k as i64);
        }
        assert_eq!(lost(&l), 0);
        // Cinq paquets manquent.
        push(&mut l, 2_005, 12_000);
        assert_eq!(lost(&l), 5);
        l.forgive(11_000);
        assert_eq!(lost(&l), 0);
        // Arrêt, puis reprise bien plus loin.
        l.resume();
        push(&mut l, 9_000, 40_000);
        push(&mut l, 9_001, 40_001);
        assert_eq!(lost(&l), 0);
        assert!(l.rows.iter().all(|r| !r.3));
    }

    #[test]
    fn path_differential_sign_and_first_on() {
        let mut d = PathDiff::default();
        // Secondary arrive 1,5 µs avant Primary sur 100 paquets, dans la seconde 10.
        for s in 0..100u16 {
            let t = 1_000_000_000_000 + s as u64 * 10_000;
            d.push(1, s, t, 10_000 + s as i64);
            d.push(0, s, t + 1_500, 10_000 + s as i64);
        }
        // La seconde suivante clôt la mesure.
        d.push(0, 500, 2_000_000_000_000, 11_000);
        let s = d.snapshot(11_500, 60);
        assert_eq!(s["pathDiffUs"]["avg"], 1.5);
        assert_eq!(s["firstOn"]["Secondary"], 100);
        assert_eq!(s["firstOn"]["Primary"], 0);
        assert_eq!(s["matched"], 100);
    }

    #[test]
    fn rtp_payload_offset_with_extension() {
        let mut p = vec![0x90, 0x60, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1];
        p.extend([0xbe, 0xde, 0, 1, 1, 2, 3, 4, 9]);
        assert_eq!(rtp_payload(&p), Some(20));
        assert_eq!(rtp_payload(&[0x80; 12]), Some(12));
        assert_eq!(hist_bin(0.05), 0);
        assert_eq!(hist_bin(1.0), 8);
        assert_eq!(hist_bin(1e9), HIST_BINS - 1);
    }
}
