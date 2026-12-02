//! Ce qui touche aux images et au son sans dépendre du reste : formats, aperçus JPEG, ffmpeg et
//! le MP4 fragmenté du flux temps réel.
pub mod ffmpeg;
pub mod fmp4;

use strata_mxl::Video;

/// « 1080i50 », « 720p59.94 » (en entrelacé : des trames par seconde).
pub fn format_name(v: &Video) -> String {
    let r = v.rate.0 as f64 / v.rate.1.max(1) as f64 * if v.interlaced { 2.0 } else { 1.0 };
    let r = (r * 100.0).round() / 100.0;
    format!(
        "{}{}{}",
        v.height,
        if v.interlaced { 'i' } else { 'p' },
        if r.fract() == 0.0 {
            format!("{r:.0}")
        } else {
            format!("{r}")
        }
    )
}

/// Un aperçu JPEG d'une image UYVY 8 bits, large d'environ `width` pixels.
pub fn jpeg(buf: &[u8], w: u32, h: u32, stride: usize, width: u32) -> Result<Vec<u8>, String> {
    if w < 2 || h < 2 || buf.len() < stride * h as usize {
        return Err("no picture yet".into());
    }
    let step = w.div_ceil(width.max(16)).max(1);
    let (ow, oh) = (w / step, h / step);
    let mut rgb = Vec::with_capacity((ow * oh * 3) as usize);
    for oy in 0..oh {
        let row = &buf[(oy * step) as usize * stride..];
        for ox in 0..ow {
            let x = ((ox * step) as usize).min((w as usize & !1).saturating_sub(1));
            let p = (x & !1) * 2;
            let (cb, y, cr) = (
                row[p] as f32 - 128.0,
                row[p + 1 + 2 * (x & 1)] as f32 - 16.0,
                row[p + 2] as f32 - 128.0,
            );
            // BT.709, plage limitée.
            let yy = 1.164 * y;
            let px = [
                yy + 1.793 * cr,
                yy - 0.213 * cb - 0.533 * cr,
                yy + 2.112 * cb,
            ];
            rgb.extend(px.iter().map(|v| v.clamp(0.0, 255.0) as u8));
        }
    }
    let mut out = Vec::new();
    jpeg_encoder::Encoder::new(&mut out, 72)
        .encode(&rgb, ow as u16, oh as u16, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

/// Un aperçu JPEG d'une image v210 (un grain MXL).
pub fn jpeg_v210(buf: &[u8], v: &Video, width: u32) -> Result<Vec<u8>, String> {
    let (w, lines) = (v.width as usize, v.grain_lines() as usize);
    let stride = strata_mxl::v210_stride(v.width);
    if buf.len() < stride * lines {
        return Err("no picture yet".into());
    }
    let mut uyvy = vec![0u8; w * 2 * lines];
    for y in 0..lines {
        strata_mxl::v210_to_uyvy(
            &buf[y * stride..(y + 1) * stride],
            &mut uyvy[y * w * 2..(y + 1) * w * 2],
            w,
        );
    }
    jpeg(&uyvy, v.width, lines as u32, w * 2, width)
}

/// Une image v210 réduite à `ow` × `oh` (au moins deux fois plus petite), en UYVY 8 bits : pour
/// une vignette, lire quelques points de l'image suffit, là où donner l'image entière à ffmpeg
/// (5,5 Mo en 1080) lui fait tout dépaqueter puis réduire. Chaque point est la moyenne de deux
/// voisins (et de deux lignes quand l'image est réduite de 4 fois ou plus), pour ne pas
/// scintiller. `grain` : l'image, ou sa première trame en entrelacé (elle seule est lue : pas de
/// peigne). Faux si l'image n'est pas entière.
pub fn shrink_v210(grain: &[u8], v: &Video, ow: u32, oh: u32, out: &mut Vec<u8>) -> bool {
    // Dans un bloc v210 de 6 pixels (4 mots de 32 bits) : le mot et le décalage de chaque
    // luminance, puis de chaque Cb et Cr.
    const Y: [(usize, u32); 6] = [(0, 10), (1, 0), (1, 20), (2, 10), (3, 0), (3, 20)];
    const CB: [(usize, u32); 3] = [(0, 0), (1, 10), (2, 20)];
    const CR: [(usize, u32); 3] = [(0, 20), (2, 0), (3, 10)];
    let (w, h) = (v.width as usize, v.height as usize);
    let (ow, oh) = (ow as usize & !1, oh as usize);
    let stride = strata_mxl::v210_stride(v.width);
    let lines = v.grain_lines() as usize;
    if ow < 2 || oh < 1 || ow > w || oh > h || lines == 0 || grain.len() < stride * lines {
        return false;
    }
    out.resize(ow * oh * 2, 0);
    // Où lire chaque point, calculé une fois par image : pour chaque paire de pixels rendue, ses
    // deux luminances (deux voisins chacune), son Cb et son Cr — l'octet du mot dans la ligne,
    // et le décalage dans le mot.
    let half = (w / ow / 2).max(1);
    let y_at = |x: usize| {
        let x = x.min(w - 1);
        let (i, s) = Y[x % 6];
        (x / 6 * 16 + i * 4, s)
    };
    let taps: Vec<[(usize, u32); 6]> = (0..ow / 2)
        .map(|j| {
            let (x0, x1) = (2 * j * w / ow, (2 * j + 1) * w / ow);
            // La paire de pixels qui porte la couleur de ce point.
            let pair = x0 / 2;
            let base = pair / 3 * 16;
            let (cb, cr) = (CB[pair % 3], CR[pair % 3]);
            [
                y_at(x0),
                y_at(x0 + half),
                y_at(x1),
                y_at(x1 + half),
                (base + cb.0 * 4, cb.1),
                (base + cr.0 * 4, cr.1),
            ]
        })
        .collect();
    let rd = |line: &[u8], (at, s): (usize, u32)| {
        (u32::from_le_bytes([line[at], line[at + 1], line[at + 2], line[at + 3]]) >> s) & 0x3ff
    };
    // Une ligne de l'image sur deux dans une trame.
    let per = if v.interlaced { 2 } else { 1 };
    let two = h / oh >= 4;
    for (oy, row) in out.chunks_exact_mut(ow * 2).enumerate() {
        let sy = oy * h / oh;
        let a = (sy / per).min(lines - 1) * stride;
        let a = &grain[a..a + stride];
        let b = ((sy + h / oh / 2) / per).min(lines - 1) * stride;
        let b = &grain[b..b + stride];
        for (c, px) in taps.iter().zip(row.as_chunks_mut::<4>().0) {
            let (y0, y1) = if two {
                (
                    (rd(a, c[0]) + rd(a, c[1]) + rd(b, c[0]) + rd(b, c[1]) + 8) >> 4,
                    (rd(a, c[2]) + rd(a, c[3]) + rd(b, c[2]) + rd(b, c[3]) + 8) >> 4,
                )
            } else {
                (
                    (rd(a, c[0]) + rd(a, c[1]) + 4) >> 3,
                    (rd(a, c[2]) + rd(a, c[3]) + 4) >> 3,
                )
            };
            px[0] = (rd(a, c[4]) >> 2) as u8;
            px[1] = y0 as u8;
            px[2] = (rd(a, c[5]) >> 2) as u8;
            px[3] = y1 as u8;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shrunk_picture_keeps_its_content() {
        // Moitié gauche blanche et bleutée, moitié droite noire : retrouvées dans la vignette,
        // d'une image entière (1080 et 720) comme de la première trame d'une image entrelacée.
        for (w, h, interlaced) in [
            (1920u32, 1080u32, false),
            (1920, 1080, true),
            (1280, 720, false),
        ] {
            let v = Video {
                width: w,
                height: h,
                rate: (25, 1),
                interlaced,
            };
            let stride = strata_mxl::v210_stride(w);
            let mut uyvy = vec![0u8; w as usize * 2];
            for (x, p) in uyvy.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                let left = x < w as usize / 4;
                p.copy_from_slice(if left {
                    &[160, 235, 100, 235]
                } else {
                    &[128, 16, 128, 16]
                });
            }
            let mut line = vec![0u8; stride];
            strata_mxl::uyvy_to_v210(&uyvy, &mut line, w as usize);
            let grain = line.repeat(v.grain_lines() as usize);
            let mut out = Vec::new();
            assert!(shrink_v210(&grain, &v, 480, 270, &mut out));
            assert_eq!(out.len(), 480 * 270 * 2);
            let row = &out[135 * 480 * 2..][..480 * 2];
            assert_eq!(&row[..4], &[160, 235, 100, 235], "{w}x{h}");
            assert_eq!(&row[row.len() - 4..], &[128, 16, 128, 16], "{w}x{h}");
            // La limite entre les deux moitiés reste au milieu.
            assert_eq!((row[2 * 230 + 1], row[2 * 250 + 1]), (235, 16), "{w}x{h}");
        }
        // Une image qui n'est pas entière, ou une taille plus grande que la source : rien.
        let v = Video {
            width: 1920,
            height: 1080,
            rate: (25, 1),
            interlaced: false,
        };
        assert!(!shrink_v210(&[0u8; 64], &v, 480, 270, &mut Vec::new()));
        assert!(!shrink_v210(
            &vec![0u8; strata_mxl::v210_stride(1920) * 1080],
            &v,
            3840,
            2160,
            &mut Vec::new()
        ));
    }

    /// Le coût d'une réduction (à lancer à la main : `cargo test --release speed -- --ignored --nocapture`).
    #[test]
    #[ignore]
    fn speed() {
        for (w, h) in [(1920u32, 1080u32), (1280, 720)] {
            let v = Video {
                width: w,
                height: h,
                rate: (25, 1),
                interlaced: false,
            };
            let grain = vec![0x55u8; strata_mxl::v210_stride(w) * h as usize];
            let mut out = Vec::new();
            let t = std::time::Instant::now();
            for _ in 0..500 {
                shrink_v210(&grain, &v, 480, 270, &mut out);
            }
            println!(
                "{w}x{h} : {:.2} ms par image",
                t.elapsed().as_secs_f64() * 2.0
            );
        }
    }

    #[test]
    fn formats() {
        let v = Video {
            width: 1920,
            height: 1080,
            rate: (25, 1),
            interlaced: true,
        };
        assert_eq!(format_name(&v), "1080i50");
        let v = Video {
            width: 1280,
            height: 720,
            rate: (60000, 1001),
            interlaced: false,
        };
        assert_eq!(format_name(&v), "720p59.94");
    }
}
