//! ST 2110-21 (trafic des émetteurs vidéo), mesuré à la réception sur l'heure d'arrivée de chaque
//! paquet d'une image :
//! - modèle de compatibilité réseau : un seau vidé d'un paquet tous les
//!   `TDRAIN = TFRAME / NPACKETS / β` (β = 1,1), rempli d'un paquet à chaque arrivée ; `CMax` est
//!   son plus haut niveau sur l'image ;
//! - modèle du récepteur virtuel : le récepteur lit un paquet tous les `TRS` à partir de
//!   `TPR0 = N × TFRAME + TROdefault` (lecture « gapped » : `TRS = TFRAME × RACTIVE / NPACKETS` ;
//!   linéaire : `TRS = TFRAME / NPACKETS`) ; `VRX` est le nombre de paquets reçus non encore lus ;
//!   un paquet arrivé après sa lecture est un débordement par le bas (non conforme) ;
//! - TRO mesuré : arrivée du premier paquet moins le début de l'image (`N × TFRAME`) ;
//! - limites : étroit (N, NL) `CMAX = max(4, ⌊NPACKETS / (43200 × RACTIVE × TFRAME)⌋)`,
//!   `VRX_FULL = max(8, ⌊NPACKETS / (27000 × TFRAME)⌋)` ; large (W) `CMAX = max(16, ⌊NPACKETS /
//!   (21600 × TFRAME)⌋)`, `VRX_FULL = max(720, ⌊NPACKETS / (300 × TFRAME)⌋)`.
//!
//! Les mesures absolues (TRO, VRX ancré sur l'époque, écart RTP, latence) exigent une heure
//! d'arrivée rapportée au temps PTP (TAI) : sans verrouillage, VRX est mesuré en relatif (lecture
//! ancrée sur le premier paquet de l'image) et TRO, écart RTP, latence valent `None`.
use serde::Serialize;

pub const BETA: f64 = 1.1;

/// Le type d'émetteur (ST 2110-21 §6).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Sender {
    N,
    NL,
    W,
}

/// La trame : lignes actives, lignes totales, TROdefault en lignes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Raster {
    pub active: u32,
    pub total: u32,
    pub tro_lines: u32,
}

impl Raster {
    pub fn r_active(self) -> f64 {
        self.active as f64 / self.total as f64
    }
}

/// La trame d'un format par sa hauteur (1080 lignes : TROdefault = 43/1125 × TFRAME en
/// progressif, 22/1125 en entrelacé ; les autres hauteurs : même règle, à la proportion).
pub fn raster(height: u32, interlaced: bool) -> Option<Raster> {
    let (active, total, p, i) = match height {
        2160 => (2160, 2250, 86, 44),
        1080 => (1080, 1125, 43, 22),
        720 => (720, 750, 28, 14),
        576 => (576, 625, 26, 13),
        480 | 486 => (487, 525, 20, 10),
        _ => return None,
    };
    Some(Raster {
        active,
        total,
        tro_lines: if interlaced { i } else { p },
    })
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub cmax: u32,
    pub vrx_full: u32,
}

/// Les limites d'un flux de `n` paquets par image de `tframe_s` secondes.
pub fn limits(n: f64, tframe_s: f64, r_active: f64, narrow: bool) -> Limits {
    if narrow {
        Limits {
            cmax: 4u32.max((n / (43200.0 * r_active * tframe_s)).floor() as u32),
            vrx_full: 8u32.max((n / (27000.0 * tframe_s)).floor() as u32),
        }
    } else {
        Limits {
            cmax: 16u32.max((n / (21600.0 * tframe_s)).floor() as u32),
            vrx_full: 720u32.max((n / (300.0 * tframe_s)).floor() as u32),
        }
    }
}

/// Le plus haut niveau du seau de compatibilité réseau sur les arrivées d'une image (ns).
pub fn cmax(arrivals: &[u64], tframe_ns: f64) -> u32 {
    let n = arrivals.len();
    if n == 0 {
        return 0;
    }
    let tdrain = tframe_ns / n as f64 / BETA;
    let (mut level, mut peak, mut prev) = (0.0f64, 0u32, arrivals[0]);
    for &t in arrivals {
        level = (level - t.saturating_sub(prev) as f64 / tdrain).max(0.0) + 1.0;
        prev = t;
        peak = peak.max((level - 1e-9).ceil() as u32);
    }
    peak
}

/// Le plus haut VRX (paquets reçus non lus) avec une lecture à partir de `tpr0` tous les `trs`
/// (ns, relatifs à `base`), et si un paquet est arrivé après sa lecture.
pub fn vrx(arrivals: &[u64], base: u64, tpr0: f64, trs: f64) -> (i64, bool) {
    let n = arrivals.len() as i64;
    let (mut peak, mut under) = (0i64, false);
    for (j, &t) in arrivals.iter().enumerate() {
        let t = (t as i64 - base as i64) as f64;
        // Les lectures faites strictement avant l'arrivée (1 ns de tolérance : les instants
        // sont entiers).
        let read = if t - tpr0 <= 1.0 {
            0
        } else {
            (((t - tpr0 - 1.0) / trs).ceil() as i64).min(n)
        };
        let v = j as i64 + 1 - read;
        if v <= 0 {
            under = true;
        }
        peak = peak.max(v);
    }
    (peak, under)
}

/// Ce qu'une image dit du trafic de l'émetteur.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameResult {
    pub packets: u32,
    pub cmax: u32,
    pub vrx_gapped: i64,
    pub vrx_linear: i64,
    pub under_gapped: bool,
    pub under_linear: bool,
    /// Lecture ancrée sur l'époque PTP (sinon sur le premier paquet).
    pub absolute: bool,
    pub tro_ns: Option<i64>,
    pub rtp_offset_ns: Option<i64>,
    pub latency_ns: Option<i64>,
    /// Le blanc avant l'image (ns) : un émetteur « gapped » se tait pendant le retour trame.
    pub gap_ns: Option<u64>,
}

/// Une image reçue : arrivées (ns, TAI si `locked`), horodatage RTP (90 kHz), cadence exacte
/// (images ou trames par seconde, `num / den`).
pub struct Frame<'a> {
    pub arrivals: &'a [u64],
    pub rtp: u32,
    pub rate: (u64, u64),
    pub raster: Raster,
    pub locked: bool,
    pub prev_last: Option<u64>,
}

const RTP_HZ: u128 = 90_000;
const NS: u128 = 1_000_000_000;

/// La période (ns) d'une cadence `num / den`.
pub fn period_ns(rate: (u64, u64)) -> f64 {
    rate.1 as f64 * 1e9 / rate.0 as f64
}

/// Le compte RTP complet (sans bouclage) le plus proche de l'instant `t_ns`, à `hz`.
pub fn unwrap_rtp(rtp: u32, t_ns: u64, hz: u128) -> u128 {
    let now = t_ns as u128 * hz / NS;
    let w = 1u128 << 32;
    let base = now - now % w + rtp as u128;
    // Le plus proche des trois candidats (cycle précédent, courant, suivant).
    [base.saturating_sub(w), base, base + w]
        .into_iter()
        .min_by_key(|c| c.abs_diff(now))
        .unwrap_or(base)
}

pub fn measure(f: &Frame) -> Option<FrameResult> {
    let a = f.arrivals;
    let first = *a.first()?;
    let n = a.len() as f64;
    let ra = f.raster.r_active();
    let tf = period_ns(f.rate);
    let tro_default = tf * f.raster.tro_lines as f64 / f.raster.total as f64;
    let (num, den) = (f.rate.0 as i128, f.rate.1 as i128);
    // Le début de l'image : la frontière d'image la plus proche de (premier paquet − TROdefault),
    // en entiers (les instants TAI dépassent la précision d'un f64).
    let unit = den * NS as i128;
    let k = ((first as i128 - tro_default as i128) * num + unit / 2) / unit;
    let epoch = k * unit / num;
    let tpr0 = if f.locked {
        (epoch - first as i128) as f64 + tro_default
    } else {
        0.0
    };
    let (vg, ug) = vrx(a, first, tpr0, tf * ra / n);
    let (vl, ul) = vrx(a, first, tpr0, tf / n);
    let (tro, rtp_off, lat) = if f.locked {
        let expected = (epoch as u128 * RTP_HZ / NS) as u64 & 0xffff_ffff;
        let d = (f.rtp as i64 - expected as i64) as i32 as i64;
        let full = unwrap_rtp(f.rtp, first, RTP_HZ);
        (
            Some((first as i128 - epoch) as i64),
            Some(d * NS as i64 / RTP_HZ as i64),
            Some((first as i128 - (full * NS / RTP_HZ) as i128) as i64),
        )
    } else {
        (None, None, None)
    };
    Some(FrameResult {
        packets: a.len() as u32,
        cmax: cmax(a, tf),
        vrx_gapped: vg,
        vrx_linear: vl,
        under_gapped: ug,
        under_linear: ul,
        absolute: f.locked,
        tro_ns: tro,
        rtp_offset_ns: rtp_off,
        latency_ns: lat,
        gap_ns: f.prev_last.map(|p| first.saturating_sub(p)),
    })
}

/// Le verdict d'une fenêtre d'images (pics de la fenêtre).
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verdict {
    /// Le type d'émetteur conforme le plus strict ; None : non conforme (ou pas mesuré).
    pub compliant: Option<Sender>,
    pub gapped: Option<bool>,
    pub cmax_peak: u32,
    pub vrx_peak: i64,
    pub narrow: Limits,
    pub wide: Limits,
    pub underflow: bool,
}

/// Le verdict sur des images (`n` : paquets par image moyen).
pub fn verdict(frames: &[FrameResult], tframe_ns: f64, raster: Raster) -> Option<Verdict> {
    if frames.is_empty() {
        return None;
    }
    let n = frames.iter().map(|f| f.packets as f64).sum::<f64>() / frames.len() as f64;
    let ts = tframe_ns / 1e9;
    let ra = raster.r_active();
    let narrow = limits(n, ts, ra, true);
    let wide = limits(n, ts, ra, false);
    let gaps: Vec<u64> = frames.iter().filter_map(|f| f.gap_ns).collect();
    let gapped = (!gaps.is_empty()).then(|| {
        let g = gaps.iter().sum::<u64>() as f64 / gaps.len() as f64;
        g > 0.5 * (1.0 - ra) * tframe_ns
    });
    let cm = frames.iter().map(|f| f.cmax).max().unwrap_or(0);
    let g = gapped.unwrap_or(true);
    let (vrx_peak, under) = if g {
        (
            frames.iter().map(|f| f.vrx_gapped).max().unwrap_or(0),
            frames.iter().any(|f| f.under_gapped),
        )
    } else {
        (
            frames.iter().map(|f| f.vrx_linear).max().unwrap_or(0),
            frames.iter().any(|f| f.under_linear),
        )
    };
    let compliant = if cm <= narrow.cmax && vrx_peak <= narrow.vrx_full as i64 && !under {
        Some(if g { Sender::N } else { Sender::NL })
    } else if cm <= wide.cmax && vrx_peak <= wide.vrx_full as i64 && !under {
        Some(Sender::W)
    } else {
        None
    };
    Some(Verdict {
        compliant,
        gapped,
        cmax_peak: cm,
        vrx_peak,
        narrow,
        wide,
        underflow: under,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const TF: u64 = 20_000_000; // 1080p50
    const R50: (u64, u64) = (50, 1);
    const N: usize = 4320;
    /// Une image proche de maintenant (les instants TAI dépassent un f64).
    const K: u64 = 88_300_000_000;

    fn r1080() -> Raster {
        raster(1080, false).unwrap()
    }

    /// Un émetteur « gapped » idéal : N paquets régulièrement espacés sur la partie active,
    /// le premier à TROdefault après le début de l'image `k`.
    fn gapped_train(k: u64, n: usize) -> Vec<u64> {
        let tro = TF as f64 * 43.0 / 1125.0;
        let trs = TF as f64 * r1080().r_active() / n as f64;
        (0..n)
            .map(|j| k * TF + (tro + j as f64 * trs) as u64)
            .collect()
    }

    fn frame(a: &[u64], rtp: u32, locked: bool, prev_last: Option<u64>) -> FrameResult {
        measure(&Frame {
            arrivals: a,
            rtp,
            rate: R50,
            raster: r1080(),
            locked,
            prev_last,
        })
        .unwrap()
    }

    #[test]
    fn limits_of_1080p50() {
        // 4320 paquets / 20 ms : étroit CMAX = max(4, ⌊4320 / (43200 × 0,96 × 0,02)⌋) = 5.
        let l = limits(N as f64, 0.02, 1080.0 / 1125.0, true);
        assert_eq!(
            l,
            Limits {
                cmax: 5,
                vrx_full: 8
            }
        );
        let w = limits(N as f64, 0.02, 1080.0 / 1125.0, false);
        assert_eq!(
            w,
            Limits {
                cmax: 16,
                vrx_full: 720
            }
        );
    }

    #[test]
    fn a_compliant_gapped_sender_is_narrow() {
        let a = gapped_train(K, N);
        let prev_last = K * TF - TF * 45 / 1125;
        let rtp = ((K as u128 * TF as u128 * 90_000 / 1_000_000_000) as u64 & 0xffff_ffff) as u32;
        let f = frame(&a, rtp, true, Some(prev_last));
        assert_eq!(f.cmax, 1);
        assert!(f.vrx_gapped <= 1 && !f.under_gapped, "{f:?}");
        let tro = f.tro_ns.unwrap();
        assert!((tro - 764_444).abs() < 10, "tro {tro}");
        assert_eq!(f.rtp_offset_ns, Some(0));
        assert!(f.latency_ns.unwrap().abs() < 1_000_000);
        let v = verdict(&[f], TF as f64, r1080()).unwrap();
        assert_eq!(v.compliant, Some(Sender::N));
        assert_eq!(v.gapped, Some(true));
    }

    #[test]
    fn bursts_break_narrow_then_wide() {
        // Des rafales de 12 paquets dos à dos : CMax 12 > 5 (étroit), ≤ 16 (large).
        let base = gapped_train(K, N);
        let burst = |len: usize, step: u64| -> Vec<u64> {
            base.chunks(len)
                .flat_map(|c| (0..c.len()).map(move |i| c[0] + i as u64 * step))
                .collect()
        };
        let f = frame(&burst(12, 100), 0, false, None);
        assert_eq!(f.cmax, 12);
        assert!(f.tro_ns.is_none() && f.latency_ns.is_none());
        let v = verdict(&[f], TF as f64, r1080()).unwrap();
        assert_eq!(v.compliant, Some(Sender::W));
        // Des rafales de 40 : plus rien.
        let f = frame(&burst(40, 50), 0, false, None);
        assert!(f.cmax >= 40);
        assert_eq!(verdict(&[f], TF as f64, r1080()).unwrap().compliant, None);
    }

    #[test]
    fn late_packets_underflow_the_virtual_receiver() {
        // Toute l'image décalée de 2 ms après TPR0 : les lectures précèdent les arrivées.
        let a: Vec<u64> = gapped_train(K, N).iter().map(|t| t + 2_000_000).collect();
        let f = frame(&a, 0, true, None);
        assert!(f.under_gapped);
        assert_eq!(verdict(&[f], TF as f64, r1080()).unwrap().compliant, None);
    }

    #[test]
    fn a_linear_sender_is_nl() {
        let tro = TF as f64 * 43.0 / 1125.0;
        let a: Vec<u64> = (0..N)
            .map(|j| K * TF + (tro + j as f64 * TF as f64 / N as f64) as u64)
            .collect();
        let prev = Some(a[0] - TF / N as u64);
        let f = frame(&a, 0, true, prev);
        let v = verdict(&[f], TF as f64, r1080()).unwrap();
        assert_eq!(v.gapped, Some(false));
        assert_eq!(v.compliant, Some(Sender::NL));
    }

    #[test]
    fn fractional_rates_keep_the_epoch() {
        // 1080p59.94 : la frontière d'image calculée en entiers retombe sur le premier paquet.
        let rate = (60000u64, 1001u64);
        let k = 105_000_000_000u128;
        let epoch = (k * 1001 * 1_000_000_000 / 60000) as u64;
        let tro = (period_ns(rate) * 43.0 / 1125.0) as u64;
        let a = [epoch + tro, epoch + tro + 3800];
        let f = measure(&Frame {
            arrivals: &a,
            rtp: 0,
            rate,
            raster: r1080(),
            locked: true,
            prev_last: None,
        })
        .unwrap();
        assert!(
            (f.tro_ns.unwrap() - tro as i64).abs() <= 1,
            "{:?}",
            f.tro_ns
        );
    }

    #[test]
    fn rtp_unwraps_near_the_arrival() {
        let t = 1_766_000_000_123_456_789u64;
        let full = t as u128 * 90_000 / 1_000_000_000;
        let rtp = (full & 0xffff_ffff) as u32;
        assert_eq!(unwrap_rtp(rtp, t, 90_000), full);
        // Un horodatage un peu en avance, de l'autre côté d'un bouclage.
        assert_eq!(unwrap_rtp(rtp.wrapping_add(10), t, 90_000), full + 10);
    }
}
