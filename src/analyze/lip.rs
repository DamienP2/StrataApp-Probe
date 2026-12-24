//! Le son autour de l'éclair de la mire : ce que la page AV Sync dessine face à l'image.
use std::collections::VecDeque;

/// De 60 ms avant l'éclair à 140 ms après, par tranches de 0,5 ms.
pub const BEFORE_MS: u64 = 60;
pub const AFTER_MS: u64 = 140;
const SLOT: usize = 24;
const SLOTS: usize = ((BEFORE_MS + AFTER_MS) as usize * 48) / SLOT;
/// Le son gardé : de quoi revenir à l'éclair quand son repère est connu (400 ms après).
const KEPT: usize = 48_000;

/// Le son récent, tous canaux, par son index.
#[derive(Default)]
pub struct Around {
    buf: VecDeque<f32>,
    channels: usize,
    /// L'index qui suit le dernier échantillon gardé.
    end: u64,
}

impl Around {
    pub fn push(&mut self, at: u64, pcm: &[f32], channels: usize) {
        if channels == 0 {
            return;
        }
        // Un trou ou un autre format : on repart.
        if at != self.end || channels != self.channels {
            self.buf.clear();
            self.channels = channels;
        }
        self.buf.extend(pcm);
        self.end = at + (pcm.len() / channels) as u64;
        let extra = self.buf.len().saturating_sub(KEPT * channels);
        self.buf.drain(..extra);
    }

    pub fn clear(&mut self) {
        self.buf.clear();
    }

    /// L'enveloppe de chaque paire de canaux autour de `flash` : le plus bas et le plus haut de
    /// chaque tranche, en millièmes. Vide si ce son n'est plus (ou pas encore) là.
    pub fn shape(&self, flash: u64) -> Vec<Vec<i16>> {
        let ch = self.channels.max(1);
        let have = (self.buf.len() / ch) as u64;
        let (start, from) = (self.end - have, flash.saturating_sub(BEFORE_MS * 48));
        if from < start || from + (SLOTS * SLOT) as u64 > self.end {
            return Vec::new();
        }
        let first = (from - start) as usize;
        (0..ch)
            .step_by(2)
            .map(|c| {
                let both = c..(c + 2).min(ch);
                let mut out = Vec::with_capacity(SLOTS * 2);
                for slot in 0..SLOTS {
                    let (mut lo, mut hi) = (0f32, 0f32);
                    for k in 0..SLOT {
                        for c in both.clone() {
                            let x = self.buf[(first + slot * SLOT + k) * ch + c];
                            (lo, hi) = (lo.min(x), hi.max(x));
                        }
                    }
                    out.extend([lo, hi].map(|x| (x.clamp(-1.0, 1.0) * 1000.0) as i16));
                }
                out
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_beep_is_drawn_where_it_is() {
        let mut a = Around::default();
        // 3 canaux ; un bip à +10 ms de l'éclair (index 20 000) sur le deuxième.
        for block in 0..50u64 {
            let at = 1_000 + block * 960;
            let pcm: Vec<f32> = (0..960)
                .flat_map(|k| {
                    let t = at + k;
                    let on = (20_480..22_400).contains(&t);
                    let x = if !on {
                        0.0
                    } else if t % 2 == 0 {
                        0.5
                    } else {
                        -0.5
                    };
                    [0.0, x, 0.0]
                })
                .collect();
            a.push(at, &pcm, 3);
        }
        let s = a.shape(20_000);
        assert_eq!((s.len(), s[0].len()), (2, SLOTS * 2));
        let first = s[0].chunks(2).position(|p| p[1] > 100).unwrap();
        assert_eq!(first, (BEFORE_MS as usize + 10) * 2);
        assert_eq!(s[0][first * 2..][..2], [-500, 500]);
        assert!(s[1].iter().all(|x| *x == 0));
        // Plus gardé, ou pas encore reçu : rien.
        assert!(a.shape(1_500).is_empty() && a.shape(48_900).is_empty());
        // Un trou : le son d'avant ne sert plus.
        a.push(100_000, &[0.0; 30], 3);
        assert!(a.shape(20_000).is_empty());
    }
}
