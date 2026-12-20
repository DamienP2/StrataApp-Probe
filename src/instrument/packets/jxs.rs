//! JPEG XS lu dans les paquets :
//! - TR-08 (ST 2110-22, RFC 9134) : l'en-tête de charge utile (T, K, L, I, compteurs F, SEP, P),
//!   le mode de mise en paquets, les marqueurs, les paquets par image, les ruptures de compteurs ;
//! - TR-07 (MPEG-2 TS) : PAT, PMT (PID du PCR, flux, type 0x32 JPEG XS, descripteur JPEG XS),
//!   PCR (intervalle), compteurs de continuité par PID ;
//! - l'en-tête du codestream (ISO/IEC 21122-1 : SOC, CAP, PIH, CDT) au début d'une image :
//!   profil, niveau, sous-niveau, dimensions, profondeur, échantillonnage.
//!
//! L'image elle-même n'est pas décodée ici : elle vient du Core (MXL) quand il la décode.
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// L'en-tête de charge utile RFC 9134 (§4.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PayloadHeader {
    pub t: bool,
    pub k: bool,
    pub l: bool,
    pub i: u8,
    pub f: u8,
    pub sep: u16,
    pub p: u16,
}

pub fn payload_header(b: &[u8]) -> Option<PayloadHeader> {
    let b = b.get(..4)?;
    Some(PayloadHeader {
        t: b[0] & 0x80 != 0,
        k: b[0] & 0x40 != 0,
        l: b[0] & 0x20 != 0,
        i: (b[0] >> 3) & 3,
        f: ((b[0] & 7) << 2) | (b[1] >> 6),
        sep: (((b[1] & 0x3f) as u16) << 5) | (b[2] >> 3) as u16,
        p: (((b[2] & 7) as u16) << 8) | b[3] as u16,
    })
}

/// Le nom d'un profil (Ppih, ISO/IEC 21122-2).
pub fn profile_name(p: u16) -> Option<&'static str> {
    Some(match p {
        0x0000 => "Unrestricted",
        0x1500 => "Light 422.10",
        0x1a00 => "Light 444.12",
        0x2500 => "Light-Subline 422.10",
        0x3540 => "Main 422.10",
        0x3a40 => "Main 444.12",
        0x3e40 => "Main 4444.12",
        0x4a44 => "High 444.12",
        0x4e44 => "High 4444.12",
        _ => return None,
    })
}

/// L'en-tête d'un codestream JPEG XS (à partir du marqueur SOC).
pub fn codestream(b: &[u8]) -> Option<Value> {
    let at = b.windows(4).position(|w| w == [0xff, 0x10, 0xff, 0x50])?;
    let b = &b[at..];
    let mut o = 2;
    let mut out = json!({});
    let u16at =
        |k: usize| -> Option<u16> { Some(u16::from_be_bytes([*b.get(k)?, *b.get(k + 1)?])) };
    let mut nc = 0usize;
    while o + 4 <= b.len() {
        let marker = u16at(o)?;
        let len = u16at(o + 2)? as usize;
        let s = o + 2;
        match marker {
            0xff50 => out["capLength"] = json!(len),
            0xff12 => {
                if len < 26 || b.len() < s + 26 {
                    return Some(out);
                }
                let p = &b[s..s + 26];
                let ppih = u16::from_be_bytes([p[6], p[7]]);
                let plev = u16::from_be_bytes([p[8], p[9]]);
                nc = p[18] as usize;
                out["lcod"] = json!(u32::from_be_bytes([p[2], p[3], p[4], p[5]]));
                out["ppih"] = json!(format!("0x{ppih:04x}"));
                out["profile"] = json!(profile_name(ppih));
                out["level"] = json!(format!("0x{:02x}", plev >> 8));
                out["sublevel"] = json!(format!("0x{:02x}", plev & 0xff));
                out["width"] = json!(u16::from_be_bytes([p[10], p[11]]));
                out["height"] = json!(u16::from_be_bytes([p[12], p[13]]));
                out["cw"] = json!(u16::from_be_bytes([p[14], p[15]]));
                out["hsl"] = json!(u16::from_be_bytes([p[16], p[17]]));
                out["nc"] = json!(p[18]);
                out["ng"] = json!(p[19]);
                out["ss"] = json!(p[20]);
                out["bw"] = json!(p[21]);
                out["fq"] = json!(p[22] >> 4);
                out["br"] = json!(p[22] & 0xf);
                out["fslc"] = json!(p[23] >> 7);
                out["ppoc"] = json!((p[23] >> 4) & 7);
                out["cpih"] = json!(p[23] & 0xf);
                out["nlx"] = json!(p[24] >> 4);
                out["nly"] = json!(p[24] & 0xf);
                out["lh"] = json!(p[25] >> 7);
                out["rl"] = json!((p[25] >> 6) & 1);
                out["qpih"] = json!((p[25] >> 4) & 3);
                out["fs"] = json!((p[25] >> 2) & 3);
                out["rm"] = json!(p[25] & 3);
            }
            0xff13 => {
                let comps: Vec<(u8, u8, u8)> = (0..nc)
                    .filter_map(|k| {
                        let bc = *b.get(s + 2 + 2 * k)?;
                        let sxy = *b.get(s + 3 + 2 * k)?;
                        Some((bc, sxy >> 4, sxy & 0xf))
                    })
                    .collect();
                if let Some(c0) = comps.first() {
                    out["bitDepth"] = json!(c0.0);
                }
                let sampling = match comps.as_slice() {
                    [(_, 1, 1)] => Some("4:0:0"),
                    [_, (_, 2, 1), (_, 2, 1)] => Some("4:2:2"),
                    [_, (_, 2, 2), (_, 2, 2)] => Some("4:2:0"),
                    [(_, 1, 1), (_, 1, 1), (_, 1, 1)] => Some("4:4:4"),
                    [(_, 1, 1), (_, 1, 1), (_, 1, 1), (_, 1, 1)] => Some("4:4:4:4"),
                    _ => None,
                };
                out["sampling"] = json!(sampling);
                return Some(out);
            }
            // Le premier en-tête de tranche : fin des marqueurs d'en-tête.
            0xff20 => return Some(out),
            _ => {}
        }
        o = s + len;
    }
    Some(out)
}

/// Un flux ST 2110-22 (TR-08).
#[derive(Default)]
pub struct Tr08 {
    pub last: Option<PayloadHeader>,
    pub frames: u64,
    pub packets: u64,
    in_frame: u32,
    pub per_frame: Option<u32>,
    pub f_errors: u64,
    pub p_errors: u64,
    pub codestream: Option<Value>,
    prev_f: Option<u8>,
    prev_p: Option<(u16, u16)>,
}

impl Tr08 {
    /// Une charge utile RTP (après l'en-tête RTP) et le bit marqueur.
    pub fn push(&mut self, p: &[u8], marker: bool) {
        let Some(h) = payload_header(p) else { return };
        self.packets += 1;
        self.in_frame += 1;
        if h.p == 0 && h.sep == 0 {
            if let Some(pf) = self.prev_f {
                if h.f != (pf + 1) & 0x1f {
                    self.f_errors += 1;
                }
            }
            self.prev_f = Some(h.f);
            if let Some(c) = codestream(&p[4..p.len().min(4 + 512)]) {
                self.codestream = Some(c);
            }
        } else if let Some((sep, pc)) = self.prev_p {
            // Le compteur de paquets repart à 0 et SEP avance quand P boucle (2048).
            let next = if pc == 0x7ff {
                (sep + 1, 0)
            } else {
                (sep, pc + 1)
            };
            if (h.sep, h.p) != next {
                self.p_errors += 1;
            }
        }
        self.prev_p = Some((h.sep, h.p));
        if marker {
            self.frames += 1;
            self.per_frame = Some(self.in_frame);
            self.in_frame = 0;
        }
        self.last = Some(h);
    }

    pub fn snapshot(&self) -> Value {
        let h = self.last;
        json!({
            "transport": "TR-08",
            "payloadHeader": h.map(|h| json!({
                "t": h.t as u8, "k": h.k as u8, "l": h.l as u8, "i": h.i, "f": h.f, "sep": h.sep, "p": h.p,
                "packetization": if h.k { "slice" } else { "codestream" },
                "transmission": if h.t { "sequential" } else { "out-of-order" },
                "scan": match h.i { 0 => "progressive", 2 => "first field", 3 => "second field", _ => "reserved" },
            })),
            "frames": self.frames,
            "packets": self.packets,
            "packetsPerFrame": self.per_frame,
            "frameCounterErrors": self.f_errors,
            "packetCounterErrors": self.p_errors,
            "codestream": self.codestream,
        })
    }
}

/// Le descripteur vidéo JPEG XS (H.222.0, étiquette d'extension 0x14) d'une PMT.
pub fn jxs_descriptor(d: &[u8]) -> Option<Value> {
    if d.len() < 30 || d[0] != 0x14 {
        return None;
    }
    let u16b = |k: usize| u16::from_be_bytes([d[k], d[k + 1]]);
    let u32b = |k: usize| u32::from_be_bytes([d[k], d[k + 1], d[k + 2], d[k + 3]]);
    let frat = u32b(10);
    let num = frat & 0xffff;
    let den = (frat >> 24) & 0x3f;
    let fps = match den {
        1 => Some(num as f64),
        2 => Some(num as f64 / 1.001),
        _ => None,
    };
    let ppih = u16b(16);
    Some(json!({
        "version": d[1],
        "width": u16b(2),
        "height": u16b(4),
        "brat": u32b(6),
        "frat": format!("0x{frat:08x}"),
        "fps": fps,
        "interlace": frat >> 30,
        "schar": format!("0x{:04x}", u16b(14)),
        "ppih": format!("0x{ppih:04x}"),
        "profile": profile_name(ppih),
        "plev": format!("0x{:04x}", u16b(18)),
        "maxBufferSize": u32b(20),
        "bufferModel": d[24],
        "colourPrimaries": d[25],
        "transfer": d[26],
        "matrix": d[27],
        "fullRange": d[28] >> 7,
        "stillMode": d[29] >> 7,
        "mdm": (d[29] >> 6) & 1,
    }))
}

fn stream_kind(t: u8) -> &'static str {
    match t {
        0x32 => "JPEG XS video",
        0x1b => "H.264 video",
        0x24 => "HEVC video",
        0x02 => "MPEG-2 video",
        0x03 | 0x04 => "MPEG audio",
        0x0f => "AAC audio",
        0x06 => "PES private data (ST 302, ST 2038…)",
        0x81 => "AC-3 audio",
        0x87 => "E-AC-3 audio",
        _ => "other",
    }
}

#[derive(Default)]
struct Pid {
    packets: u64,
    cc: Option<u8>,
    cc_errors: u64,
}

/// Un flux MPEG-2 TS (TR-07).
#[derive(Default)]
pub struct Tr07 {
    pids: BTreeMap<u16, Pid>,
    pat: Vec<(u16, u16)>,
    tsid: Option<u16>,
    pmts: BTreeMap<u16, Value>,
    jxs_pids: Vec<u16>,
    pcr_pid: Option<u16>,
    last_pcr: Option<(u64, u64)>,
    pcr_max_ms: Option<f64>,
    pub codestream: Option<Value>,
    pub crc_errors: u64,
}

impl Tr07 {
    /// Des paquets TS de 188 octets, arrivés à `ns`.
    pub fn push(&mut self, b: &[u8], ns: u64) {
        for p in b.as_chunks::<188>().0 {
            if p[0] != 0x47 {
                continue;
            }
            let pid = u16::from_be_bytes([p[1] & 0x1f, p[2]]);
            let pusi = p[1] & 0x40 != 0;
            let afc = (p[3] >> 4) & 3;
            let cc = p[3] & 0xf;
            let e = self.pids.entry(pid).or_default();
            e.packets += 1;
            if afc & 1 == 1 {
                if let Some(prev) = e.cc {
                    if cc != (prev + 1) & 0xf && cc != prev {
                        e.cc_errors += 1;
                    }
                }
                e.cc = Some(cc);
            }
            let mut o = 4;
            if afc & 2 != 0 {
                let alen = p[4] as usize;
                if alen > 0 && Some(pid) == self.pcr_pid && p[5] & 0x10 != 0 && alen >= 7 {
                    let base = (p[6] as u64) << 25
                        | (p[7] as u64) << 17
                        | (p[8] as u64) << 9
                        | (p[9] as u64) << 1
                        | (p[10] as u64) >> 7;
                    let ext = ((p[10] as u64 & 1) << 8) | p[11] as u64;
                    let pcr = base * 300 + ext;
                    if let Some((_, t)) = self.last_pcr {
                        let ms = ns.saturating_sub(t) as f64 / 1e6;
                        self.pcr_max_ms = Some(self.pcr_max_ms.map_or(ms, |m: f64| m.max(ms)));
                    }
                    self.last_pcr = Some((pcr, ns));
                }
                o = 5 + alen;
            }
            if afc & 1 == 0 || o >= 188 {
                continue;
            }
            let pl = &p[o..];
            if pid == 0 && pusi {
                self.pat(pl);
            } else if pusi && self.pat.iter().any(|(_, m)| *m == pid) {
                self.pmt(pid, pl);
            } else if pusi && self.jxs_pids.contains(&pid) {
                if let Some(c) = codestream(pl) {
                    self.codestream = Some(c);
                }
            }
        }
    }

    fn section<'a>(&mut self, pl: &'a [u8]) -> Option<&'a [u8]> {
        let ptr = *pl.first()? as usize;
        let s = pl.get(1 + ptr..)?;
        let len = (((*s.get(1)? as usize) & 0x0f) << 8 | *s.get(2)? as usize) + 3;
        let sec = s.get(..len)?;
        if crate::analyze::ts::crc32(sec) != 0 {
            self.crc_errors += 1;
            return None;
        }
        Some(sec)
    }

    fn pat(&mut self, pl: &[u8]) {
        let Some(s) = self.section(pl) else { return };
        if s[0] != 0 {
            return;
        }
        self.tsid = Some(u16::from_be_bytes([s[3], s[4]]));
        self.pat = s[8..s.len() - 4]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| {
                (
                    u16::from_be_bytes([c[0], c[1]]),
                    u16::from_be_bytes([c[2] & 0x1f, c[3]]),
                )
            })
            .filter(|(n, _)| *n != 0)
            .collect();
    }

    fn pmt(&mut self, pid: u16, pl: &[u8]) {
        let Some(s) = self.section(pl) else { return };
        if s[0] != 2 || s.len() < 16 {
            return;
        }
        let program = u16::from_be_bytes([s[3], s[4]]);
        let pcr = u16::from_be_bytes([s[8] & 0x1f, s[9]]);
        self.pcr_pid = Some(pcr);
        let pil = (((s[10] & 0x0f) as usize) << 8) | s[11] as usize;
        let mut o = 12 + pil;
        let end = s.len() - 4;
        let mut streams = Vec::new();
        while o + 5 <= end {
            let t = s[o];
            let epid = u16::from_be_bytes([s[o + 1] & 0x1f, s[o + 2]]);
            let il = (((s[o + 3] & 0x0f) as usize) << 8) | s[o + 4] as usize;
            let d = &s[(o + 5).min(end)..(o + 5 + il).min(end)];
            let (mut tags, mut jxs) = (Vec::new(), Value::Null);
            let mut k = 0;
            while k + 2 <= d.len() {
                let (tag, len) = (d[k], d[k + 1] as usize);
                tags.push(tag);
                if tag == 0x3f {
                    if let Some(v) = d.get(k + 2..k + 2 + len).and_then(jxs_descriptor) {
                        jxs = v;
                    }
                }
                k += 2 + len;
            }
            if t == 0x32 && !self.jxs_pids.contains(&epid) {
                self.jxs_pids.push(epid);
            }
            streams.push(json!({ "pid": epid, "streamType": t, "kind": stream_kind(t), "descriptors": tags, "jxs": jxs }));
            o += 5 + il;
        }
        self.pmts.insert(
            pid,
            json!({ "program": program, "pmtPid": pid, "pcrPid": pcr, "streams": streams }),
        );
    }

    pub fn snapshot(&self) -> Value {
        json!({
            "transport": "TR-07",
            "tsid": self.tsid,
            "pat": self.pat.iter().map(|(n, p)| json!({ "program": n, "pmtPid": p })).collect::<Vec<_>>(),
            "programs": self.pmts.values().cloned().collect::<Vec<_>>(),
            "pids": self.pids.iter().map(|(k, v)| json!({ "pid": k, "packets": v.packets, "ccErrors": v.cc_errors })).collect::<Vec<_>>(),
            "pcr": { "pid": self.pcr_pid, "last": self.last_pcr.map(|p| p.0), "intervalMaxMs": self.pcr_max_ms },
            "crcErrors": self.crc_errors,
            "codestream": self.codestream,
        })
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Un en-tête de codestream : SOC, CAP, PIH (1920 × 1080, Main 422.10), CDT 4:2:2 10 bits.
    pub fn codestream_bytes() -> Vec<u8> {
        let mut b = vec![0xff, 0x10, 0xff, 0x50, 0x00, 0x02];
        b.extend([0xff, 0x12, 0x00, 26]);
        b.extend(0x0001_0000u32.to_be_bytes()); // Lcod
        b.extend(0x3540u16.to_be_bytes()); // Ppih
        b.extend(0x2080u16.to_be_bytes()); // Plev
        b.extend(1920u16.to_be_bytes());
        b.extend(1080u16.to_be_bytes());
        b.extend(0u16.to_be_bytes()); // Cw
        b.extend(16u16.to_be_bytes()); // Hsl
        b.extend([3, 4, 8, 20, 0x8a, 0x00, 0x52, 0x40]);
        b.extend([0xff, 0x13, 0x00, 8, 10, 0x11, 10, 0x21, 10, 0x21]);
        b.extend([0xff, 0x20, 0x00, 4]);
        b
    }

    #[test]
    fn rfc9134_header_and_codestream() {
        // T=1 K=0 L=1 I=00 F=5 SEP=0 P=0.
        let h = payload_header(&[0xa0 | 1, 0x40, 0, 0]).unwrap();
        assert_eq!(
            (h.t, h.k, h.l, h.i, h.f, h.sep, h.p),
            (true, false, true, 0, 5, 0, 0)
        );
        let h = payload_header(&[0x40, 0x3f, 0xff, 0xff]).unwrap();
        assert_eq!((h.k, h.sep, h.p), (true, 0x7ff, 0x7ff));
        let c = codestream(&codestream_bytes()).unwrap();
        assert_eq!(c["profile"], "Main 422.10");
        assert_eq!(
            (c["width"].as_u64(), c["height"].as_u64()),
            (Some(1920), Some(1080))
        );
        assert_eq!(c["sampling"], "4:2:2");
        assert_eq!(c["bitDepth"], 10);
        assert_eq!(c["level"], "0x20");
        assert!(codestream(&[0u8; 40]).is_none());
    }

    #[test]
    fn tr08_counters_and_packets_per_frame() {
        let mut f = Tr08::default();
        let mut pkt = |fc: u8, sep: u16, p: u16, marker: bool, body: &[u8]| {
            let mut v = vec![
                0x80 | ((fc >> 2) & 7),
                ((fc & 3) << 6) | (sep >> 5) as u8,
                ((sep & 0x1f) << 3) as u8 | (p >> 8) as u8,
                p as u8,
            ];
            v.extend(body);
            f.push(&v, marker);
        };
        let cs = codestream_bytes();
        for fc in 0..3u8 {
            pkt(fc, 0, 0, false, &cs);
            pkt(fc, 0, 1, false, &[]);
            // Le troisième image perd un paquet (P saute de 1 à 3).
            pkt(fc, 0, if fc == 2 { 3 } else { 2 }, true, &[]);
        }
        let s = f.snapshot();
        assert_eq!(s["frames"], 3);
        assert_eq!(s["packetsPerFrame"], 3);
        assert_eq!(s["packetCounterErrors"], 1);
        assert_eq!(s["frameCounterErrors"], 0);
        assert_eq!(s["payloadHeader"]["packetization"], "codestream");
        assert_eq!(s["codestream"]["profile"], "Main 422.10");
    }

    fn ts(pid: u16, pusi: bool, cc: u8, payload: &[u8]) -> Vec<u8> {
        let mut p = vec![
            0x47,
            (pusi as u8) << 6 | (pid >> 8) as u8,
            pid as u8,
            0x10 | cc,
        ];
        p.extend(payload);
        p.resize(188, 0xff);
        p
    }

    fn with_crc(mut s: Vec<u8>) -> Vec<u8> {
        let c = crate::analyze::ts::crc32(&s);
        s.extend(c.to_be_bytes());
        s
    }

    #[test]
    fn tr07_pat_pmt_descriptor_pcr() {
        let pat = with_crc(vec![
            0x00, 0xb0, 13, 0x00, 0x05, 0xc1, 0, 0, 0x00, 0x01, 0xe1, 0xf4,
        ]);
        // Descripteur JPEG XS : extension 0x14, 1920 × 1080, 50 im/s.
        let mut d = vec![0x3f, 0, 0x14, 0];
        d.extend(1920u16.to_be_bytes());
        d.extend(1080u16.to_be_bytes());
        d.extend(150u32.to_be_bytes());
        d.extend((1u32 << 24 | 50).to_be_bytes());
        d.extend(0x8000u16.to_be_bytes());
        d.extend(0x3540u16.to_be_bytes());
        d.extend(0x2080u16.to_be_bytes());
        d.extend(1000u32.to_be_bytes());
        d.extend([0, 1, 1, 1, 0, 0]);
        d[1] = (d.len() - 2) as u8;
        let mut body = vec![
            0x02, 0xb0, 0, 0x00, 0x01, 0xc1, 0, 0, 0xe1, 0xf5, 0xf0, 0x00,
        ];
        body.extend([0x32, 0xe1, 0xf6, 0xf0, d.len() as u8]);
        body.extend(&d);
        let l = body.len() + 4 - 3;
        body[1] = 0xb0 | (l >> 8) as u8;
        body[2] = l as u8;
        let pmt = with_crc(body);
        let mut t = Tr07::default();
        let mut buf = ts(0, true, 0, &[[0u8].as_slice(), &pat].concat());
        buf.extend(ts(0x1f4, true, 0, &[[0u8].as_slice(), &pmt].concat()));
        t.push(&buf, 0);
        // Le PCR sur le PID 0x1f5, deux fois à 40 ms d'intervalle.
        let pcr = |cc: u8| {
            let mut p = vec![0x47, 0x01, 0xf5, 0x20 | cc, 7, 0x10, 0, 0, 0, 0, 0x7e, 0];
            p.resize(188, 0xff);
            p
        };
        t.push(&pcr(0), 1_000_000);
        t.push(&pcr(1), 41_000_000);
        // Le premier paquet PES du flux JPEG XS : l'en-tête du codestream.
        t.push(
            &ts(
                0x1f6,
                true,
                0,
                &[
                    [0u8, 0, 1, 0xbd, 0, 0, 0x80, 0, 0].as_slice(),
                    &codestream_bytes(),
                ]
                .concat(),
            ),
            42_000_000,
        );
        // Une rupture de continuité.
        t.push(&ts(0x1f6, false, 5, &[]), 43_000_000);
        let s = t.snapshot();
        assert_eq!(s["tsid"], 5);
        assert_eq!(s["pat"][0]["pmtPid"], 0x1f4);
        let st = &s["programs"][0]["streams"][0];
        assert_eq!(st["kind"], "JPEG XS video");
        assert_eq!(st["jxs"]["width"], 1920);
        assert_eq!(st["jxs"]["fps"], 50.0);
        assert_eq!(st["jxs"]["profile"], "Main 422.10");
        assert_eq!(s["pcr"]["pid"], 0x1f5);
        assert_eq!(s["pcr"]["intervalMaxMs"], 40.0);
        assert_eq!(s["codestream"]["height"], 1080);
        assert_eq!(s["crcErrors"], 0);
        let p = s["pids"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["pid"] == 0x1f6)
            .unwrap();
        assert_eq!(p["ccErrors"], 1);
    }
}
