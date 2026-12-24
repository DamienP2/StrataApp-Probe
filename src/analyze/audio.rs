//! La mesure du son : crête et RMS par canal, sonie EBU R128 (ITU-R BS.1770-4 : pondération K,
//! momentanée 400 ms, court terme 3 s, intégrée avec ses deux portes, plage LRA), crête vraie
//! (suréchantillonnage ×4), corrélation de phase d'une paire.

/// Un biquad (forme directe II transposée).
#[derive(Clone, Copy, Default)]
struct Biquad {
    b: [f64; 3],
    a: [f64; 3],
    z: [f64; 2],
}

impl Biquad {
    fn new(b: [f64; 3], a: [f64; 3]) -> Biquad {
        Biquad { b, a, z: [0.0; 2] }
    }

    fn run(&mut self, x: f64) -> f64 {
        let y = self.b[0] * x + self.z[0];
        self.z[0] = self.b[1] * x - self.a[1] * y + self.z[1];
        self.z[1] = self.b[2] * x - self.a[2] * y;
        y
    }
}

/// La pondération K à 48 kHz (BS.1770-4, tableaux 1 et 2).
fn k_filter() -> [Biquad; 2] {
    [
        Biquad::new(
            [1.53512485958697, -2.69169618940638, 1.19839281085285],
            [1.0, -1.69065929318241, 0.73248077421585],
        ),
        Biquad::new([1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621]),
    ]
}

fn lufs(mean_square: f64) -> f64 {
    if mean_square <= 0.0 {
        f64::NEG_INFINITY
    } else {
        -0.691 + 10.0 * mean_square.log10()
    }
}

/// Le suréchantillonnage ×4 de la crête vraie : un filtre de 48 coefficients (sinus cardinal
/// fenêtré, coupure au quart), en 4 phases de 12.
struct TruePeak {
    h: [[f32; 12]; 4],
    hist: Vec<[f32; 12]>,
    peak: f32,
}

impl TruePeak {
    fn new(channels: usize) -> TruePeak {
        let mut h = [[0f32; 12]; 4];
        let n = 48;
        let mut sum = [0f64; 4];
        for (i, slot) in (0..n).map(|i| (i, i % 4)) {
            let t = i as f64 - (n as f64 - 1.0) / 2.0;
            let x = std::f64::consts::PI * t / 4.0;
            let sinc = if x.abs() < 1e-9 { 1.0 } else { x.sin() / x };
            let w = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / (n as f64 - 1.0)).cos();
            h[slot][i / 4] = (sinc * w) as f32;
            sum[slot] += sinc * w;
        }
        // Chaque phase a un gain de 1 (un signal continu ressort à son niveau).
        for (p, s) in sum.iter().enumerate() {
            for v in h[p].iter_mut() {
                *v /= *s as f32;
            }
        }
        TruePeak {
            h,
            hist: vec![[0.0; 12]; channels],
            peak: 0.0,
        }
    }

    fn push(&mut self, c: usize, x: f32) {
        let hist = &mut self.hist[c];
        hist.copy_within(0..11, 1);
        hist[0] = x;
        for ph in &self.h {
            let y: f32 = ph.iter().zip(hist.iter()).map(|(a, b)| a * b).sum();
            self.peak = self.peak.max(y.abs());
        }
    }
}

/// Les niveaux de tous les canaux sur 20 ms, datés : `end` est l'index MXL (48 kHz) qui suit le
/// dernier échantillon. Le navigateur montre celui du son qu'il joue, à l'échantillon près.
#[derive(Clone)]
pub struct LevelFrame {
    pub end: u64,
    /// Crête (dBFS) par canal.
    pub peak: Vec<f32>,
    /// Moyenne des carrés (linéaire) par canal : le RMS se fait sur plusieurs tranches.
    pub ms: Vec<f32>,
}

/// Les échantillons d'une tranche de niveaux (20 ms).
pub const FRAME: usize = 960;

/// Découpe le son en tranches de 20 ms et en rend les niveaux.
#[derive(Default)]
pub struct Framer {
    n: usize,
    peak: Vec<f32>,
    sq: Vec<f64>,
}

impl Framer {
    /// `pcm` entrelacé à `channels` canaux, son premier échantillon à l'index `at`.
    pub fn push(
        &mut self,
        at: u64,
        pcm: &[f32],
        channels: usize,
        out: &mut impl FnMut(LevelFrame),
    ) {
        if channels == 0 {
            return;
        }
        if self.peak.len() != channels {
            *self = Framer {
                n: 0,
                peak: vec![0.0; channels],
                sq: vec![0.0; channels],
            };
        }
        for (k, s) in pcm.chunks_exact(channels).enumerate() {
            for (c, x) in s.iter().enumerate() {
                self.peak[c] = self.peak[c].max(x.abs());
                self.sq[c] += (*x as f64) * (*x as f64);
            }
            self.n += 1;
            if self.n == FRAME {
                out(LevelFrame {
                    end: at + k as u64 + 1,
                    peak: self.peak.iter().map(|p| db(*p)).collect(),
                    ms: self.sq.iter().map(|q| (q / FRAME as f64) as f32).collect(),
                });
                self.n = 0;
                self.peak.iter_mut().for_each(|p| *p = 0.0);
                self.sq.iter_mut().for_each(|q| *q = 0.0);
            }
        }
    }
}

/// Le niveau d'un canal sur le dernier intervalle.
#[derive(Clone, Copy, Default, serde::Serialize)]
pub struct Level {
    /// Crête (dBFS).
    pub peak: f32,
    /// RMS (dBFS).
    pub rms: f32,
}

#[derive(Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Loudness {
    pub momentary: Option<f64>,
    pub short_term: Option<f64>,
    pub integrated: Option<f64>,
    pub lra: Option<f64>,
    /// Crête vraie depuis la remise à zéro (dBTP).
    pub true_peak: Option<f64>,
    /// Les canaux mesurés (1 = le premier).
    pub channels: Vec<usize>,
}

fn db(x: f32) -> f32 {
    if x <= 1e-9 {
        -120.0
    } else {
        20.0 * x.log10()
    }
}

/// Le poids de chaque canal dans la sonie (BS.1770-4, tableau 3) : en 5.1 et 7.1 (L R C LFE Ls Rs
/// Lrs Rrs), le LFE ne compte pas et les côtés comptent 1,41 ; sinon tous à 1.
fn weights(group: &[usize]) -> Vec<f64> {
    let first = group.first().copied().unwrap_or(0);
    let bed = matches!(group.len(), 6 | 8)
        && first.is_multiple_of(8)
        && group.iter().enumerate().all(|(i, c)| *c == first + i);
    (0..group.len())
        .map(|i| match i {
            3 if bed => 0.0,
            4 | 5 if bed => 1.41,
            _ => 1.0,
        })
        .collect()
}

/// Un programme multicanal (5.1 ou 7.1) : sa sonie, et la corrélation de ses canaux voisins.
pub struct Programme {
    pub first: usize,
    pub meter: Meter,
    pairs: Vec<(usize, usize)>,
    /// xy, xx, yy de chaque paire depuis la dernière lecture.
    sums: Vec<[f64; 3]>,
    pub phases: Vec<Option<f64>>,
}

impl Programme {
    /// Les programmes de `total` canaux, rangés comme la page les montre.
    pub fn list(total: usize) -> Vec<Programme> {
        match total {
            16.. => vec![(0, 8), (8, 8)],
            8 => vec![(0, 8)],
            6 => vec![(0, 6)],
            _ => vec![],
        }
        .into_iter()
        .map(|(first, n)| Programme::new(total, first, n))
        .collect()
    }

    fn new(total: usize, first: usize, n: usize) -> Programme {
        // Le tour de la pièce (L C R, droite, arrière, gauche), puis L / R.
        let ring: &[usize] = if n == 8 {
            &[0, 2, 1, 5, 7, 6, 4]
        } else {
            &[0, 2, 1, 5, 4]
        };
        let mut pairs: Vec<(usize, usize)> = (0..ring.len())
            .map(|i| (first + ring[i], first + ring[(i + 1) % ring.len()]))
            .collect();
        pairs.push((first, first + 1));
        Programme {
            first,
            meter: Meter::new(total, (first..first + n).collect()),
            sums: vec![[0.0; 3]; pairs.len()],
            phases: vec![None; pairs.len()],
            pairs,
        }
    }

    pub fn push(&mut self, pcm: &[f32]) {
        self.meter.push(pcm);
        for f in pcm.chunks_exact(self.meter.channels) {
            for (s, (a, b)) in self.sums.iter_mut().zip(&self.pairs) {
                let (x, y) = (f[*a] as f64, f[*b] as f64);
                s[0] += x * y;
                s[1] += x * x;
                s[2] += y * y;
            }
        }
    }

    /// Les corrélations depuis la dernière lecture, lissées ; None : un des deux est muet.
    pub fn take(&mut self) {
        self.meter.take_levels();
        for (s, p) in self.sums.iter_mut().zip(self.phases.iter_mut()) {
            let [xy, xx, yy] = std::mem::take(s);
            *p = (xx > 1e-9 && yy > 1e-9).then(|| {
                let c = xy / (xx * yy).sqrt();
                p.map_or(c, |p| p * 0.6 + c * 0.4)
            });
        }
    }
}

/// La mesure d'un groupe de canaux.
pub struct Meter {
    pub channels: usize,
    // Crête et somme des carrés depuis la dernière lecture, par canal.
    peak: Vec<f32>,
    sq: Vec<f64>,
    n: u64,
    // Sonie : les canaux mesurés, leurs filtres, les blocs de 100 ms.
    group: Vec<usize>,
    weights: Vec<f64>,
    k: Vec<[Biquad; 2]>,
    block_sq: f64,
    block_n: usize,
    blocks: std::collections::VecDeque<f64>,
    /// Les blocs de 400 ms depuis la remise à zéro (intégrée).
    gated: Vec<f64>,
    /// Les valeurs court terme depuis la remise à zéro, une par seconde (LRA).
    short: Vec<f64>,
    since_short: usize,
    tp: TruePeak,
    tp_max: f32,
    /// Les derniers échantillons de la paire mesurée (spectre, goniomètre).
    pair: std::collections::VecDeque<(f32, f32)>,
    // Phase de la paire 1-2.
    lr: f64,
    ll: f64,
    rr: f64,
    pub phase: Option<f64>,
}

impl Meter {
    pub fn new(channels: usize, group: Vec<usize>) -> Meter {
        let group: Vec<usize> = group.into_iter().filter(|c| *c < channels).collect();
        Meter {
            channels,
            peak: vec![0.0; channels],
            sq: vec![0.0; channels],
            n: 0,
            k: group.iter().map(|_| k_filter()).collect(),
            tp: TruePeak::new(group.len()),
            weights: weights(&group),
            group,
            block_sq: 0.0,
            block_n: 0,
            blocks: Default::default(),
            gated: Vec::new(),
            short: Vec::new(),
            since_short: 0,
            tp_max: 0.0,
            pair: Default::default(),
            lr: 0.0,
            ll: 0.0,
            rr: 0.0,
            phase: None,
        }
    }

    pub fn channels(&self) -> usize {
        self.channels
    }

    /// Les canaux mesurés (sonie, crête vraie, spectre, goniomètre), 0 = le premier.
    pub fn group(&self) -> &[usize] {
        &self.group
    }

    /// D'autres canaux mesurés : la sonie repart de zéro.
    pub fn set_group(&mut self, group: Vec<usize>) {
        let channels = self.channels;
        *self = Meter::new(channels, group);
    }

    /// Le spectre de la paire mesurée : 31 bandes d'un tiers d'octave (20 Hz à 20 kHz), en dB
    /// sous un sinus à pleine échelle.
    pub fn spectrum(&self) -> Vec<f32> {
        const N: usize = 2048;
        if self.pair.len() < N {
            return Vec::new();
        }
        let (mut re, mut im) = (Vec::with_capacity(N), Vec::with_capacity(N));
        for (i, (l, r)) in self.pair.iter().skip(self.pair.len() - N).enumerate() {
            let w = 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (N - 1) as f32).cos();
            re.push(l * w);
            im.push(r * w);
        }
        // Les deux canaux d'un coup (gauche réelle, droite imaginaire) : la moyenne de leurs
        // puissances, que leur phase ne change pas.
        fft(&mut re, &mut im);
        let full = (N as f32 / 4.0).powi(2) * 1.5;
        (0..31)
            .map(|k| {
                let fc = 1000.0 * 2f32.powf((k as f32 - 17.0) / 3.0);
                let (lo, hi) = (fc / 2f32.powf(1.0 / 6.0), fc * 2f32.powf(1.0 / 6.0));
                let (a, b) = (
                    ((lo * N as f32 / 48_000.0).floor() as usize).max(1),
                    ((hi * N as f32 / 48_000.0).ceil() as usize).min(N / 2),
                );
                let p: f32 = (a..b.max(a + 1))
                    .flat_map(|i| [i, N - i])
                    .map(|i| (re[i] * re[i] + im[i] * im[i]) / 4.0)
                    .sum();
                (10.0 * (p / full).max(1e-12).log10()).max(-90.0)
            })
            .collect()
    }

    /// Le goniomètre : 256 instants de la paire mesurée (gauche, droite).
    pub fn gonio(&self) -> Vec<[f32; 2]> {
        let step = (self.pair.len() / 256).max(1);
        self.pair
            .iter()
            .step_by(step)
            .map(|(l, r)| [(l * 1000.0).round() / 1000.0, (r * 1000.0).round() / 1000.0])
            .collect()
    }

    /// Remet la sonie intégrée, la plage et la crête vraie à zéro.
    pub fn reset(&mut self) {
        self.gated.clear();
        self.short.clear();
        self.tp_max = 0.0;
    }

    /// Des échantillons entrelacés (`channels` par instant).
    pub fn push(&mut self, pcm: &[f32]) {
        let ch = self.channels.max(1);
        for frame in pcm.chunks_exact(ch) {
            for (c, x) in frame.iter().enumerate() {
                self.peak[c] = self.peak[c].max(x.abs());
                self.sq[c] += (*x as f64) * (*x as f64);
            }
            self.n += 1;
            // Sonie : somme des carrés pondérés K, chaque canal à son poids.
            let mut s = 0.0;
            for (i, &c) in self.group.iter().enumerate() {
                let x = frame[c] as f64;
                let [k0, k1] = &mut self.k[i];
                let y = k1.run(k0.run(x));
                s += self.weights[i] * y * y;
                self.tp.push(i, frame[c]);
            }
            self.block_sq += s;
            self.block_n += 1;
            if self.block_n == 4_800 {
                self.close_block();
            }
            // La paire mesurée (un seul canal : aux deux côtés).
            let (pl, pr) = match self.group.as_slice() {
                [] => (frame[0], frame[0]),
                [a] => (frame[*a], frame[*a]),
                [a, b, ..] => (frame[*a], frame[*b]),
            };
            self.pair.push_back((pl, pr));
            if self.pair.len() > 4096 {
                self.pair.pop_front();
            }
            if ch >= 2 {
                let (l, r) = (frame[0] as f64, frame[1] as f64);
                self.lr += l * r;
                self.ll += l * l;
                self.rr += r * r;
            }
        }
    }

    fn close_block(&mut self) {
        self.blocks.push_back(self.block_sq / self.block_n as f64);
        self.block_sq = 0.0;
        self.block_n = 0;
        while self.blocks.len() > 30 {
            self.blocks.pop_front();
        }
        if self.blocks.len() >= 4 {
            let m: f64 = self.blocks.iter().rev().take(4).sum::<f64>() / 4.0;
            self.gated.push(m);
            if self.gated.len() > 36_000 {
                self.gated.remove(0);
            }
        }
        self.since_short += 1;
        if self.blocks.len() >= 30 && self.since_short >= 10 {
            self.since_short = 0;
            self.short
                .push(lufs(self.blocks.iter().sum::<f64>() / 30.0));
        }
        self.tp_max = self.tp_max.max(self.tp.peak);
        self.tp.peak = 0.0;
    }

    /// Les niveaux depuis la dernière lecture (puis remis à zéro).
    pub fn take_levels(&mut self) -> Vec<Level> {
        let n = self.n.max(1) as f64;
        let v = (0..self.channels)
            .map(|c| Level {
                peak: db(self.peak[c]),
                rms: db((self.sq[c] / n).sqrt() as f32),
            })
            .collect();
        self.peak.iter_mut().for_each(|p| *p = 0.0);
        self.sq.iter_mut().for_each(|s| *s = 0.0);
        self.n = 0;
        if self.ll > 0.0 && self.rr > 0.0 {
            let c = self.lr / (self.ll * self.rr).sqrt();
            self.phase = Some(match self.phase {
                Some(p) => p * 0.6 + c * 0.4,
                None => c,
            });
        }
        (self.lr, self.ll, self.rr) = (0.0, 0.0, 0.0);
        v
    }

    pub fn loudness(&self) -> Loudness {
        let last = |k: usize| {
            (self.blocks.len() >= k)
                .then(|| lufs(self.blocks.iter().rev().take(k).sum::<f64>() / k as f64))
        };
        // Intégrée : porte absolue −70 LUFS, puis relative −10 LU sous la moyenne des blocs gardés.
        let abs: Vec<f64> = self
            .gated
            .iter()
            .copied()
            .filter(|m| lufs(*m) > -70.0)
            .collect();
        let integrated = (!abs.is_empty()).then(|| {
            let rel = lufs(abs.iter().sum::<f64>() / abs.len() as f64) - 10.0;
            let kept: Vec<f64> = abs.iter().copied().filter(|m| lufs(*m) > rel).collect();
            lufs(kept.iter().sum::<f64>() / kept.len().max(1) as f64)
        });
        // LRA : valeurs court terme, porte absolue −70, relative −20 LU ; du 10e au 95e centile.
        let mut st: Vec<f64> = self.short.iter().copied().filter(|l| *l > -70.0).collect();
        let lra = (st.len() >= 2).then(|| {
            let mean = 10.0
                * (st.iter().map(|l| 10f64.powf(l / 10.0)).sum::<f64>() / st.len() as f64).log10();
            st.retain(|l| *l > mean - 20.0);
            st.sort_by(|a, b| a.total_cmp(b));
            let at = |p: f64| st[((st.len() - 1) as f64 * p).round() as usize];
            at(0.95) - at(0.10)
        });
        Loudness {
            momentary: last(4).filter(|v| v.is_finite()),
            short_term: last(30).filter(|v| v.is_finite()),
            integrated: integrated.filter(|v| v.is_finite()),
            lra,
            true_peak: (self.tp_max > 0.0).then(|| 20.0 * (self.tp_max as f64).log10()),
            channels: self.group.iter().map(|c| c + 1).collect(),
        }
    }
}

/// Une FFT complexe en place (radix 2, `re.len()` puissance de deux).
pub fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * std::f32::consts::PI / len as f32;
        let (wr, wi) = (ang.cos(), ang.sin());
        for start in (0..n).step_by(len) {
            let (mut cr, mut ci) = (1f32, 0f32);
            for k in 0..len / 2 {
                let (a, b) = (start + k, start + k + len / 2);
                let (tr, ti) = (re[b] * cr - im[b] * ci, re[b] * ci + im[b] * cr);
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                (cr, ci) = (cr * wr - ci * wi, cr * wi + ci * wr);
            }
        }
        len <<= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(n: usize, f: f64, amp: f64, ch: usize) -> Vec<f32> {
        (0..n)
            .flat_map(|k| {
                std::iter::repeat_n(
                    (amp * (2.0 * std::f64::consts::PI * f * k as f64 / 48_000.0).sin()) as f32,
                    ch,
                )
            })
            .collect()
    }

    #[test]
    fn levels_and_phase() {
        let mut m = Meter::new(2, vec![0, 1]);
        m.push(&sine(4_800, 1000.0, 0.125_892_54, 2));
        let l = m.take_levels();
        assert!((l[0].peak + 18.0).abs() < 0.05, "{}", l[0].peak);
        assert!((l[0].rms + 21.01).abs() < 0.1, "{}", l[0].rms);
        assert!((m.phase.unwrap() - 1.0).abs() < 1e-6);
    }

    #[test]
    fn loudness_of_a_reference_tone() {
        // BS.1770 : un sinus 1 kHz à −18 dBFS sur un canal donne −18 + 0,69 − 3,01 ≈ −21 LUFS ;
        // sur deux canaux, 3 dB de plus.
        let mut m = Meter::new(2, vec![0, 1]);
        m.push(&sine(48_000 * 4, 1000.0, 0.125_892_54, 2));
        let l = m.loudness();
        let i = l.integrated.unwrap();
        assert!((i + 18.0).abs() < 0.2, "{i}");
        assert!((l.momentary.unwrap() + 18.0).abs() < 0.2);
        let tp = l.true_peak.unwrap();
        assert!((tp + 18.0).abs() < 0.3, "{tp}");
        m.reset();
        assert!(m.loudness().integrated.is_none());
    }

    #[test]
    fn spectrum_of_a_tone() {
        let mut m = Meter::new(2, vec![0, 1]);
        m.push(&sine(4_096, 1000.0, 1.0, 2));
        let sp = m.spectrum();
        assert_eq!(sp.len(), 31);
        // La bande de 1 kHz (la 18e) près de 0 dB, les autres bien plus bas.
        assert!(sp[17] > -2.0 && sp[17] < 1.0, "{}", sp[17]);
        assert!(sp[5] < -40.0 && sp[28] < -40.0, "{:?}", sp);
        assert_eq!(m.gonio().len(), 256);
        // Gauche et droite opposées : le même spectre.
        let mut o = Meter::new(2, vec![0, 1]);
        let mut x = sine(4_096, 1000.0, 1.0, 2);
        x.iter_mut().skip(1).step_by(2).for_each(|v| *v = -*v);
        o.push(&x);
        assert!((o.spectrum()[17] - sp[17]).abs() < 0.01);
    }

    /// La sonie intégrée d'un sinus 1 kHz de crête `a` sur les canaux `on`, parmi `total`.
    fn tone(total: usize, on: &[usize], a: f32) -> (Vec<Programme>, Vec<f32>) {
        let pcm: Vec<f32> = (0..48_000 * 4)
            .flat_map(|k| {
                let x = a * (k as f32 * 1000.0 * std::f32::consts::TAU / 48_000.0).sin();
                (0..total).map(move |c| if on.contains(&c) { x } else { 0.0 })
            })
            .collect();
        let mut l = Programme::list(total);
        for p in &mut l {
            p.push(&pcm);
            p.take();
        }
        (l, pcm)
    }

    #[test]
    fn surround_weights() {
        // −20 dBFS sur un canal : −23,0 LUFS à l'avant, +1,5 dB sur les côtés, rien au LFE.
        let of = |c: usize| tone(6, &[c], 0.1).0[0].meter.loudness().integrated;
        assert!((of(2).unwrap() + 23.0).abs() < 0.1, "{:?}", of(2));
        assert!((of(4).unwrap() + 21.5).abs() < 0.1, "{:?}", of(4));
        assert_eq!(of(3), None);
        // L'arrière du 7.1 compte 1 ; le second programme de 16 canaux est mesuré à part.
        let (l, _) = tone(16, &[14], 0.1);
        assert_eq!(l[0].meter.loudness().integrated, None);
        assert!((l[1].meter.loudness().integrated.unwrap() + 23.0).abs() < 0.1);
        // Deux canaux choisis à la main restent à 1.
        assert_eq!(weights(&[4, 5]), vec![1.0, 1.0]);
    }

    #[test]
    fn neighbour_phases() {
        let (l, _) = tone(6, &[0, 2, 1], 0.1);
        // L-C, C-R, R-Rs, Rs-Ls, Ls-L, L-R.
        let p: Vec<_> = l[0].phases.iter().map(|x| x.map(|v| v.round())).collect();
        assert_eq!(p, vec![Some(1.0), Some(1.0), None, None, None, Some(1.0)]);
    }
}
