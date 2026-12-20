//! Cadences en fractions exactes : aucune dérive. Les instants se calculent depuis l'indice
//! (n × den / num), jamais en cumulant un pas arrondi. Même logique que rational.ts.
use super::{RateEntry, RateUnit, Scan};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rational {
    pub num: u64,
    pub den: u64,
}

fn gcd(mut a: u64, mut b: u64) -> u64 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

impl Rational {
    pub fn new(num: u64, den: u64) -> Option<Rational> {
        if num == 0 || den == 0 {
            return None;
        }
        let g = gcd(num, den);
        Some(Rational {
            num: num / g,
            den: den / g,
        })
    }
    /// self ≤ o, en entiers exacts.
    pub fn le(self, o: Rational) -> bool {
        (self.num as u128) * (o.den as u128) <= (o.num as u128) * (self.den as u128)
    }
    pub fn mul(self, k: u64) -> Rational {
        Rational::new(self.num * k, self.den).expect("non-zero")
    }
    pub fn div(self, k: u64) -> Rational {
        Rational::new(self.num, self.den * k).expect("non-zero")
    }
}

impl std::fmt::Display for Rational {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.num, self.den)
    }
}

fn digits(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.is_empty() || b[0] == b'0' || !b.iter().all(u8::is_ascii_digit) || b.len() > 15 {
        return None;
    }
    s.parse().ok()
}

/// « 60000/1001 », « 25 », ou un libellé publié (« 59.94 », « 23.976 ») trouvé dans les jeux.
pub fn parse_rate(s: &str, sets: &BTreeMap<String, Vec<RateEntry>>) -> Option<Rational> {
    let t = s.trim();
    if let Some((n, d)) = t.split_once('/') {
        return Rational::new(digits(n)?, digits(d)?);
    }
    if let Some(n) = digits(t) {
        return Rational::new(n, 1);
    }
    for list in sets.values() {
        for e in list {
            if e.labels.iter().any(|l| l == t) {
                return parse_rate(&e.rate, &BTreeMap::new());
            }
        }
    }
    None
}

/// Développe une liste de cadences (fractions ou noms de jeux : « F », « F5 »).
pub fn expand_rates(
    list: &[String],
    sets: &BTreeMap<String, Vec<RateEntry>>,
) -> Option<Vec<Rational>> {
    let mut out = Vec::new();
    for x in list {
        if let Some(set) = sets.get(x) {
            for e in set {
                out.push(parse_rate(&e.rate, &BTreeMap::new())?);
            }
        } else {
            out.push(parse_rate(x, &BTreeMap::new())?);
        }
    }
    Some(out)
}

/// Images par seconde. Entrelacé : un champ = une demi-image.
pub fn frame_rate(rate: Rational, unit: RateUnit, scan: Scan) -> Rational {
    if scan == Scan::Interlaced && unit == RateUnit::Fields {
        rate.div(2)
    } else {
        rate
    }
}

/// Champs par seconde d'un format entrelacé (ou segments PsF), images sinon.
pub fn field_rate(frame: Rational, scan: Scan) -> Rational {
    if scan == Scan::Progressive {
        frame
    } else {
        frame.mul(2)
    }
}

/// Instant de l'image n en nanosecondes, arrondi à l'entier inférieur, sans cumul.
pub fn frame_time_ns(n: u128, rate: Rational) -> u128 {
    n * rate.den as u128 * 1_000_000_000 / rate.num as u128
}

/// Horodatage RTP de l'image n (horloge en Hz), modulo 2^32.
pub fn rtp_timestamp(n: u128, rate: Rational, clock: u128) -> u32 {
    (n * rate.den as u128 * clock / rate.num as u128 % (1u128 << 32)) as u32
}

pub struct FormatLabel {
    pub height: u32,
    pub scan: Scan,
    pub frame: Rational,
    pub field: Rational,
}

/// « 1080i59.94 », « 1080p59.94 », « 1080PsF25 » : entrelacé, le nombre est la cadence de champs.
pub fn parse_format_label(
    label: &str,
    sets: &BTreeMap<String, Vec<RateEntry>>,
) -> Option<FormatLabel> {
    let t = label.trim();
    let split = t.find(|c: char| !c.is_ascii_digit())?;
    let (h, rest) = t.split_at(split);
    let lower = rest.to_ascii_lowercase();
    let (scan, rate) = if let Some(r) = lower.strip_prefix("psf") {
        (Scan::Psf, r)
    } else if let Some(r) = lower.strip_prefix('i') {
        (Scan::Interlaced, r)
    } else {
        (Scan::Progressive, lower.strip_prefix('p')?)
    };
    if h.is_empty()
        || rate.is_empty()
        || !rate
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.' || c == '/')
    {
        return None;
    }
    let r = parse_rate(rate, sets)?;
    let unit = if scan == Scan::Interlaced {
        RateUnit::Fields
    } else {
        RateUnit::Frames
    };
    let frame = frame_rate(r, unit, scan);
    Some(FormatLabel {
        height: h.parse().ok()?,
        scan,
        frame,
        field: field_rate(frame, scan),
    })
}
