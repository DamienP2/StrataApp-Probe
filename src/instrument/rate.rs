//! Les cadences exactes (fractions) : 60000/1001 images/s n'est pas 59,94. Un nombre d'images ou
//! une période se calcule en entiers (u128) : pas de dérive sur une longue durée. Un format
//! entrelacé a deux trames par image : 1080i59.94 = 30000/1001 images/s, 60000/1001 trames/s.
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Rate {
    pub num: u64,
    pub den: u64,
}

impl Rate {
    pub fn new(num: u64, den: u64) -> Option<Rate> {
        (num > 0 && den > 0).then(|| {
            let g = gcd(num, den);
            Rate {
                num: num / g,
                den: den / g,
            }
        })
    }

    #[cfg_attr(not(test), allow(dead_code))]
    /// Le nombre entier d'images (ou de trames) commencées dans `ns` nanosecondes depuis l'origine.
    pub fn count_in(self, ns: u64) -> u64 {
        (ns as u128 * self.num as u128 / (self.den as u128 * 1_000_000_000)) as u64
    }

    #[cfg_attr(not(test), allow(dead_code))]
    /// L'instant (ns) de l'image `n` depuis l'origine, arrondi à la nanoseconde inférieure.
    pub fn time_of(self, n: u64) -> u64 {
        (n as u128 * self.den as u128 * 1_000_000_000 / self.num as u128) as u64
    }

    /// La cadence × 2 (les trames d'un format entrelacé).
    pub fn doubled(self) -> Rate {
        Rate::new(self.num * 2, self.den).unwrap_or(self)
    }

    pub fn as_f64(self) -> f64 {
        self.num as f64 / self.den as f64
    }

    /// Le libellé des fiches : 23.98, 29.97, 47.95, 59.94 ; 25, 50 sans décimale.
    pub fn label(self) -> String {
        if self.den == 1 {
            return self.num.to_string();
        }
        // 24000/1001 = 23.976… : la fiche dit 23.98.
        format!("{:.2}", (self.as_f64() * 100.0).round() / 100.0)
    }
}

fn gcd(a: u64, b: u64) -> u64 {
    if b == 0 {
        a
    } else {
        gcd(b, a % b)
    }
}

/// La cadence d'un flux vidéo : images/s et, entrelacé, trames/s.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoRate {
    pub frames: Rate,
    pub fields: Option<Rate>,
    pub interlaced: bool,
}

impl VideoRate {
    /// Depuis la cadence d'images MXL (num, den) et le balayage.
    pub fn of(rate: (u32, u32), interlaced: bool) -> Option<VideoRate> {
        let frames = Rate::new(rate.0 as u64, rate.1 as u64)?;
        Some(VideoRate {
            frames,
            fields: interlaced.then(|| frames.doubled()),
            interlaced,
        })
    }

    /// Le nom du format : `1080i59.94` (la cadence des trames en entrelacé), `1080p59.94`.
    pub fn format(self, height: u32) -> String {
        let r = self.fields.unwrap_or(self.frames);
        format!(
            "{height}{}{}",
            if self.interlaced { 'i' } else { 'p' },
            r.label()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fractional_rates_are_exact() {
        let r = Rate::new(60000, 1001).unwrap();
        assert_eq!(r.label(), "59.94");
        assert_eq!(Rate::new(24000, 1001).unwrap().label(), "23.98");
        assert_eq!(Rate::new(48000, 1001).unwrap().label(), "47.95");
        assert_eq!(Rate::new(30000, 1001).unwrap().label(), "29.97");
        assert_eq!(Rate::new(50, 1).unwrap().label(), "50");
        assert_eq!(Rate::new(100, 4).unwrap(), Rate { num: 25, den: 1 });
        assert!(Rate::new(0, 1).is_none());
    }

    #[test]
    fn interlaced_counts_fields_and_frames() {
        let i = VideoRate::of((30000, 1001), true).unwrap();
        assert_eq!(
            i.fields,
            Some(Rate {
                num: 60000,
                den: 1001
            })
        );
        assert_eq!(
            i.frames,
            Rate {
                num: 30000,
                den: 1001
            }
        );
        assert_eq!(i.format(1080), "1080i59.94");
        let p = VideoRate::of((60000, 1001), false).unwrap();
        assert_eq!(
            p.frames,
            Rate {
                num: 60000,
                den: 1001
            }
        );
        assert_eq!(p.fields, None);
        assert_eq!(p.format(1080), "1080p59.94");
    }

    #[test]
    fn no_drift_over_a_long_sequence() {
        let r = Rate::new(60000, 1001).unwrap();
        // 24 h : 86400 × 60000 / 1001 = 5 178 821,17… images.
        let day = 86_400_000_000_000u64;
        assert_eq!(r.count_in(day), 5_178_821);
        // 1001 s font exactement 60000 images, à chaque fois.
        for k in 1..=1000u64 {
            assert_eq!(r.count_in(k * 1001 * 1_000_000_000), k * 60_000);
            assert_eq!(r.time_of(k * 60_000), k * 1001 * 1_000_000_000);
        }
        // 59.94 arrondi dériverait de 86 ms par jour : la fraction exacte, de rien.
        let rounded = (day as f64 / 1e9 * 59.94) as u64;
        assert_ne!(rounded, r.count_in(day));
        assert!(r.time_of(5_178_821) <= day && r.time_of(5_178_822) > day);
    }
}
