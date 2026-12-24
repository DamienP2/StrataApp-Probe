//! L'image d'un seul chemin ST 2022-7 (Primary ou Secondary) : le Core donne l'image reconstruite
//! des deux ; Probe reconstruit celle-ci depuis les paquets qu'il lit sur l'interface du chemin,
//! et l'écrit dans un flux MXL à lui. Les paquets perdus gardent les pixels de l'image d'avant.
//! ST 2110-20 en 4:2:2 10 bits ; rien si le noyau ne voit pas les paquets (DPDK, AF_XDP).
use crate::{
    core::Source,
    instrument::{
        capture::{parse_addr, parse_udp},
        packets::{self, leg::rtp_payload, ring, VideoFmt},
        rtp,
    },
    App,
};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use strata_mxl::{Mxl, Video};

/// La clé d'une source et le chemin demandé : `<clé>~1` (Primary), `<clé>~2` (Secondary).
pub fn split(key: &str) -> (&str, Option<usize>) {
    match key.rsplit_once('~') {
        Some((k, "1")) => (k, Some(0)),
        Some((k, "2")) => (k, Some(1)),
        _ => (key, None),
    }
}

/// La source d'un seul chemin : la même, son image lue sur ce chemin.
pub fn source(base: &Source, path: usize) -> Source {
    let key = format!("{}~{}", base.key, path + 1);
    Source {
        video: base.video.as_ref().map(|_| format!("probe/{key}")),
        key,
        ..base.clone()
    }
}

/// Des échantillons 10 bits à la suite (gros-boutiste, ST 2110-20 4:2:2) en v210 : les mêmes,
/// dans le même ordre, trois par mot de 32 bits.
fn to_v210(src: &[u8], dst: &mut [u8]) {
    let word = |g: &[u8], out: &mut [u8]| {
        let v = g.iter().fold(0u128, |a, b| a << 8 | *b as u128);
        let s = |i: usize| (v >> (110 - 10 * i)) as u32 & 0x3ff;
        for (k, w) in out.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let x = s(k * 3) | s(k * 3 + 1) << 10 | s(k * 3 + 2) << 20;
            *w = x.to_le_bytes();
        }
    };
    let (whole, rest) = src.as_chunks::<15>();
    let mut out = dst.as_chunks_mut::<16>().0.iter_mut();
    for (g, o) in whole.iter().zip(&mut out) {
        word(g, o);
    }
    if let (false, Some(o)) = (rest.is_empty(), out.next()) {
        let mut g = [0u8; 15];
        g[..rest.len()].copy_from_slice(rest);
        word(&g, o);
    }
}

/// L'image en cours, remplie paquet par paquet (RFC 4175).
struct Assembler {
    height: usize,
    interlaced: bool,
    /// Les octets d'une ligne.
    line: usize,
    packed: Vec<u8>,
    current: Option<u32>,
    done: Option<u32>,
    second: bool,
}

impl Assembler {
    fn new(v: &Video) -> Assembler {
        let line = v.width as usize / 2 * 5;
        Assembler {
            height: v.height as usize,
            interlaced: v.interlaced,
            line,
            packed: vec![0; line * v.height as usize],
            current: None,
            done: None,
            second: false,
        }
    }

    /// Un paquet RTP. `out` est appelé avec l'image quand elle est finie : au dernier paquet
    /// (marqueur), ou au premier de la suivante s'il s'est perdu.
    fn packet(&mut self, p: &[u8], out: &mut dyn FnMut(&[u8], usize)) {
        let (Some(h), Some(at)) = (rtp::header(p), rtp_payload(p)) else {
            return;
        };
        if self.done == Some(h.timestamp) {
            return;
        }
        if self.current.is_some_and(|t| t != h.timestamp) {
            self.end(out);
        }
        self.current = Some(h.timestamp);
        let Some(p) = p.get(at + 2..) else { return };
        let mut heads = Vec::with_capacity(3);
        let mut o = 0;
        while let Some(x) = p.get(o..o + 6) {
            let n = |i: usize| u16::from_be_bytes([x[i], x[i + 1]]);
            heads.push((n(0) as usize, n(2), n(4)));
            o += 6;
            if n(4) & 0x8000 == 0 {
                break;
            }
        }
        for (len, line, offset) in heads {
            let Some(data) = p.get(o..o + len) else { break };
            o += len;
            self.second = line & 0x8000 != 0;
            let y = (line & 0x7fff) as usize;
            let y = if self.interlaced {
                y * 2 + self.second as usize
            } else {
                y
            };
            let x = (offset & 0x7fff) as usize / 2 * 5;
            if y < self.height && x + len <= self.line {
                self.packed[y * self.line + x..][..len].copy_from_slice(data);
            }
        }
        if h.marker {
            self.end(out);
        }
    }

    fn end(&mut self, out: &mut dyn FnMut(&[u8], usize)) {
        self.done = self.current.take();
        if !self.interlaced || self.second {
            out(&self.packed, self.line);
        }
    }
}

/// L'image du Core (`1080i50`…) en format MXL.
fn video_of(f: &VideoFmt) -> Option<Video> {
    let height = f.height?;
    let width = match height {
        720 => 1280,
        1080 => 1920,
        2160 => 3840,
        _ => return None,
    };
    let (n, d) = f.frames?;
    let (mut a, mut b) = (n, d);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    Some(Video {
        width,
        height,
        rate: ((n / a.max(1)) as u32, (d / a.max(1)) as u32),
        interlaced: f.interlaced,
    })
}

/// La réception d'un chemin, tant qu'elle est gardée.
pub struct Reception(Arc<AtomicBool>);

impl Drop for Reception {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

impl Reception {
    /// None : la source n'est pas celle d'un chemin.
    pub fn start(src: &Source, mxl: Arc<Mxl>, app: Arc<App>) -> Option<Reception> {
        let (_, path) = split(&src.key);
        let path = path?;
        let flow = crate::core::flow_of(src.video.as_deref()?);
        let stop = Arc::new(AtomicBool::new(false));
        let (stop2, key, label) = (stop.clone(), src.key.clone(), src.label.clone());
        std::thread::Builder::new()
            .name(format!("path-{key}"))
            .spawn(move || {
                let mut said = String::new();
                while !stop2.load(Ordering::Relaxed) {
                    if let Err(e) = receive(&key, path, flow, &label, &mxl, &app, &stop2) {
                        if e != said {
                            tracing::warn!("{key}: {e}");
                            said = e;
                        }
                        std::thread::sleep(Duration::from_secs(1));
                    }
                }
            })
            .ok()?;
        Some(Reception(stop))
    }
}

/// Le format et l'adresse du chemin, d'après le Core.
fn plan(key: &str, path: usize, app: &App) -> Result<(packets::Target, Video), String> {
    let st = app.core.status(key)?;
    let shared = app.core.shared().ok();
    let c = packets::config_of(&st, VideoFmt::default(), shared.as_deref());
    if let Some((_, why)) = c.blind.iter().find(|(p, _)| *p == path) {
        return Err(why.clone());
    }
    let t = c
        .targets
        .into_iter()
        .find(|t| t.essence == "video" && t.path == path)
        .ok_or("no video on this path")?;
    if t.standard.as_deref().is_some_and(|s| s.contains("2110-22")) {
        return Err("a compressed picture is not rebuilt per path".into());
    }
    let v = video_of(&c.video).ok_or("the picture format is not known yet")?;
    Ok((t, v))
}

fn receive(
    key: &str,
    path: usize,
    flow: strata_mxl::Uuid,
    label: &str,
    mxl: &Mxl,
    app: &App,
    stop: &AtomicBool,
) -> Result<(), String> {
    let (target, video) = plan(key, path, app)?;
    let (ip, port) = parse_addr(&target.addr).ok_or("bad address")?;
    let mut ring = ring::Ring::open(
        &ring::filter(&[(ip, ring::FULL)], false),
        &[(ip, target.ifindex)],
    )?;
    let mut w = mxl.video_writer(flow, label, &video)?;
    let stride = strata_mxl::v210_stride(video.width);
    let mut frame = vec![0u8; stride * video.height as usize];
    let mut asm = Assembler::new(&video);
    let mut looked = std::time::Instant::now();
    while !stop.load(Ordering::Relaxed) {
        let mut failed = None;
        ring.poll(50, |p| {
            if target.ifindex != 0 && p.ifindex != target.ifindex {
                return;
            }
            let Some(u) = parse_udp(p.data).filter(|u| u.dst == ip && u.dport == port) else {
                return;
            };
            let Some(rtp) = p.data.get(u.payload..) else {
                return;
            };
            asm.packet(rtp, &mut |packed, line| {
                for (s, d) in packed
                    .chunks_exact(line)
                    .zip(frame.chunks_exact_mut(stride))
                {
                    to_v210(s, d);
                }
                let at = w.index_at(mxl.now_ns());
                if let Err(e) = w.write_v210_at(&frame, stride, at) {
                    failed = Some(e);
                }
            });
        })?;
        if let Some(e) = failed {
            return Err(e);
        }
        // Une autre adresse ou un autre format (route NMOS) : on repart.
        if looked.elapsed() >= Duration::from_secs(1) {
            looked = std::time::Instant::now();
            if plan(key, path, app).is_ok_and(|p| p != (target.clone(), video)) {
                return Ok(());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(seq: u16, ts: u32, marker: bool, parts: &[(u16, u16, &[u8])]) -> Vec<u8> {
        let mut p = vec![0x80, 96 | (marker as u8) << 7];
        p.extend(seq.to_be_bytes());
        p.extend(ts.to_be_bytes());
        p.extend([0, 0, 0, 7, 0, 0]);
        for (i, (line, x, d)) in parts.iter().enumerate() {
            p.extend((d.len() as u16).to_be_bytes());
            p.extend(line.to_be_bytes());
            p.extend((x | ((i + 1 < parts.len()) as u16) << 15).to_be_bytes());
        }
        parts.iter().for_each(|x| p.extend(x.2));
        p
    }

    #[test]
    fn keys_name_a_path() {
        assert_eq!(split("2110in/cam~2"), ("2110in/cam", Some(1)));
        assert_eq!(split("2110in/cam"), ("2110in/cam", None));
        assert_eq!(split("2110in/a~3"), ("2110in/a~3", None));
    }

    #[test]
    fn samples_keep_their_order_in_v210() {
        // Douze échantillons 1..=12 sur 10 bits.
        let v = (1..=12u128).fold(0, |a, s| a << 10 | s);
        let src = &v.to_be_bytes()[1..];
        let mut out = [0u8; 16];
        to_v210(src, &mut out);
        for (k, w) in out.chunks(4).enumerate() {
            let w = u32::from_le_bytes(w.try_into().unwrap());
            let n = k as u32 * 3;
            assert_eq!([w & 1023, w >> 10 & 1023, w >> 20], [n + 1, n + 2, n + 3]);
        }
    }

    #[test]
    fn fields_make_one_picture_and_a_lost_marker_ends_it() {
        let v = Video {
            width: 4,
            height: 4,
            rate: (25, 1),
            interlaced: true,
        };
        let mut a = Assembler::new(&v);
        let mut got: Vec<Vec<u8>> = Vec::new();
        let l = |n: u8| [n; 10];
        let mut push =
            |a: &mut Assembler, p: Vec<u8>| a.packet(&p, &mut |d, _| got.push(d.to_vec()));
        push(&mut a, packet(0, 10, true, &[(0, 0, &l(1)), (1, 0, &l(3))]));
        push(
            &mut a,
            packet(1, 20, true, &[(0x8000, 0, &l(2)), (0x8001, 0, &l(4))]),
        );
        // Un retardataire de la trame finie : ignoré.
        push(&mut a, packet(1, 20, true, &[(0x8000, 0, &l(9))]));
        // L'image d'après perd sa ligne 1 et son marqueur.
        push(&mut a, packet(2, 30, true, &[(0, 0, &l(5)), (1, 0, &l(7))]));
        push(&mut a, packet(3, 40, false, &[(0x8001, 2, &[8; 5])]));
        push(&mut a, packet(5, 50, false, &[(0, 0, &l(1))]));
        assert_eq!(got.len(), 2);
        let rows = |f: &[u8]| f.chunks(10).map(|r| (r[0], r[9])).collect::<Vec<_>>();
        assert_eq!(rows(&got[0]), [(1, 1), (2, 2), (3, 3), (4, 4)]);
        assert_eq!(rows(&got[1]), [(5, 5), (2, 2), (7, 7), (4, 8)]);
    }

    #[test]
    fn exact_formats() {
        let f = |s| video_of(&packets::parse_format(s).unwrap()).unwrap();
        assert_eq!(
            (f("1080i50").rate, f("1080i50").interlaced),
            ((25, 1), true)
        );
        assert_eq!(f("1080i59.94").rate, (30000, 1001));
        assert_eq!((f("720p50").width, f("720p50").rate), (1280, (50, 1)));
    }
}
