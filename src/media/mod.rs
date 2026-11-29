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

/// « 1080i50 » → 1920 × 1080, 25 images par seconde, entrelacé.
pub fn parse_format(s: &str) -> Option<Video> {
    let s = s.trim().to_ascii_lowercase();
    let (h, rest, interlaced) = if let Some((h, r)) = s.split_once('i') {
        (h, r, true)
    } else {
        let (h, r) = s.split_once('p')?;
        (h, r, false)
    };
    let height: u32 = h.parse().ok()?;
    let width = match height {
        480 | 576 => 720,
        720 => 1280,
        1080 => 1920,
        2160 => 3840,
        4320 => 7680,
        _ => return None,
    };
    let field_rate: f64 = rest.parse().ok()?;
    let frame_rate = if interlaced {
        field_rate / 2.0
    } else {
        field_rate
    };
    let rate = if (frame_rate - frame_rate.round()).abs() < 0.001 {
        (frame_rate.round() as u32, 1)
    } else {
        ((frame_rate.ceil() as u32) * 1000, 1001)
    };
    Some(Video {
        width,
        height,
        rate,
        interlaced,
    })
}

/// Le format d'un flux sans format : 1080 à la cadence interne du serveur (`house.rate` du Core,
/// qui ne compte que sans synchro externe), entrelacé à 25 et 29,97 ; 1080i50 sinon.
pub fn idle_video(internal: Option<(u64, u64)>) -> Video {
    let (n, d) = internal.unwrap_or((25, 1));
    let interlaced = matches!((n, d), (25, 1) | (30000, 1001));
    Video {
        width: 1920,
        height: 1080,
        rate: (n as u32, d as u32),
        interlaced,
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats() {
        let v = parse_format("1080i50").unwrap();
        assert_eq!(
            (v.width, v.height, v.rate, v.interlaced),
            (1920, 1080, (25, 1), true)
        );
        assert_eq!(format_name(&v), "1080i50");
        let v = parse_format("720p59.94").unwrap();
        assert_eq!(v.rate, (60000, 1001));
        assert_eq!(format_name(&v), "720p59.94");
        assert!(parse_format("1081p50").is_none());
        assert!(idle_video(None).interlaced);
        assert!(!idle_video(Some((50, 1))).interlaced);
    }
}
