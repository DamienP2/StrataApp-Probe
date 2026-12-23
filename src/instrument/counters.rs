//! Les compteurs et les jauges des mesures LIVE, sans rien inventer :
//! - un compteur cumulé (paquets, pertes du Core) donne un total et l'écart de l'intervalle ; une
//!   lecture manquante donne un intervalle inconnu (`None`, jamais 0) ; un compteur revenu en
//!   arrière (flux rouvert) donne un intervalle inconnu et le drapeau `reset` ;
//! - une jauge (débit, délai) garde ses valeurs de la fenêtre glissante : moyenne, minimum et
//!   maximum sur les valeurs présentes ; une fenêtre sans valeur donne `None`. Un compteur cumulé
//!   n'est jamais moyenné : seuls ses intervalles le sont, divisés par leur durée.
use serde::Serialize;
use std::collections::VecDeque;

/// Un compteur lu à un instant : l'intervalle (depuis la lecture valide précédente) et le total.
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counter {
    pub interval: Option<u64>,
    pub total: Option<u64>,
    /// Dans les cinq dernières minutes (les pertes ; le total est alors celui depuis l'ouverture ou
    /// la remise à zéro, sans le branchement).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recent: Option<u64>,
    /// Le compteur est reparti de zéro (flux rouvert) : l'intervalle n'est pas connu.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub reset: bool,
}

/// Le suivi d'un compteur cumulé.
#[derive(Default, Clone, Debug)]
pub struct CounterTrack {
    prev: Option<u64>,
}

impl CounterTrack {
    /// La lecture `now` (None : pas lue). L'intervalle couvre le temps depuis la dernière lecture
    /// valide (le Core compte en continu : une lecture manquée ne perd rien, elle allonge
    /// l'intervalle suivant, dont la durée est donnée à part).
    pub fn read(&mut self, now: Option<u64>) -> Counter {
        let Some(n) = now else {
            return Counter::default();
        };
        let c = match self.prev {
            Some(p) if n >= p => Counter {
                interval: Some(n - p),
                total: Some(n),
                recent: None,
                reset: false,
            },
            Some(_) => Counter {
                interval: None,
                total: Some(n),
                recent: None,
                reset: true,
            },
            None => Counter {
                interval: None,
                total: Some(n),
                recent: None,
                reset: false,
            },
        };
        self.prev = Some(n);
        c
    }
}

/// Moyenne, minimum et maximum d'une jauge sur la fenêtre, et sa dernière valeur.
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq)]
pub struct Stats {
    pub last: Option<f64>,
    pub avg: Option<f64>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    /// Les valeurs présentes dans la fenêtre (le dénominateur de la moyenne).
    pub n: usize,
}

/// Une jauge sur une fenêtre glissante (en ms).
#[derive(Clone, Debug, Default)]
pub struct Gauge {
    samples: VecDeque<(i64, Option<f64>)>,
}

impl Gauge {
    pub fn push(&mut self, at_ms: i64, v: Option<f64>, keep_ms: i64) {
        self.samples.push_back((at_ms, v.filter(|x| x.is_finite())));
        while self
            .samples
            .front()
            .is_some_and(|(t, _)| at_ms - *t > keep_ms)
        {
            self.samples.pop_front();
        }
    }

    /// Les statistiques des `window_ms` dernières ms avant `now_ms`.
    pub fn stats(&self, now_ms: i64, window_ms: i64) -> Stats {
        let vals: Vec<f64> = self
            .samples
            .iter()
            .filter(|(t, _)| now_ms - *t < window_ms)
            .filter_map(|(_, v)| *v)
            .collect();
        let last = self.samples.back().and_then(|(_, v)| *v);
        if vals.is_empty() {
            return Stats {
                last,
                ..Stats::default()
            };
        }
        let n = vals.len();
        Stats {
            last,
            avg: Some(vals.iter().sum::<f64>() / n as f64),
            min: vals.iter().copied().reduce(f64::min),
            max: vals.iter().copied().reduce(f64::max),
            n,
        }
    }

    /// Les valeurs gardées (pour les courbes), les plus anciennes d'abord.
    pub fn series(&self, since_ms: i64) -> Vec<(i64, Option<f64>)> {
        self.samples
            .iter()
            .filter(|(t, _)| *t >= since_ms)
            .copied()
            .collect()
    }
}

/// Un débit d'intervalle : `n` évènements en `dt_ms` (None si l'un manque ou si la durée est nulle).
pub fn rate(n: Option<u64>, dt_ms: Option<i64>) -> Option<f64> {
    match (n, dt_ms) {
        (Some(n), Some(dt)) if dt > 0 => Some(n as f64 * 1000.0 / dt as f64),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interval_and_total() {
        let mut c = CounterTrack::default();
        // La première lecture : un total, pas d'intervalle (rien avant).
        assert_eq!(
            c.read(Some(10)),
            Counter {
                interval: None,
                total: Some(10),
                recent: None,
                reset: false
            }
        );
        assert_eq!(c.read(Some(15)).interval, Some(5));
        assert_eq!(c.read(Some(15)).interval, Some(0));
        // Une lecture manquée : rien d'inventé (ni 0 ni le total précédent)…
        assert_eq!(c.read(None), Counter::default());
        // … et l'intervalle suivant couvre le trou.
        let n = c.read(Some(22));
        assert_eq!((n.interval, n.total), (Some(7), Some(22)));
    }

    #[test]
    fn a_counter_that_restarts_is_not_a_negative_interval() {
        let mut c = CounterTrack::default();
        c.read(Some(1_000));
        let r = c.read(Some(3));
        assert_eq!(r.interval, None);
        assert!(r.reset);
        assert_eq!(r.total, Some(3));
        assert_eq!(c.read(Some(5)).interval, Some(2));
    }

    #[test]
    fn a_gauge_averages_values_not_a_cumulative_counter() {
        let mut g = Gauge::default();
        for (t, v) in [
            (0, Some(10.0)),
            (1000, None),
            (2000, Some(20.0)),
            (3000, Some(30.0)),
        ] {
            g.push(t, v, 60_000);
        }
        let s = g.stats(3000, 60_000);
        assert_eq!(s.n, 3);
        assert_eq!(s.avg, Some(20.0));
        assert_eq!((s.min, s.max), (Some(10.0), Some(30.0)));
        // Une fenêtre courte : seulement les dernières valeurs.
        assert_eq!(g.stats(3000, 1000).avg, Some(30.0));
        // Sans valeur : None, jamais 0.
        let mut e = Gauge::default();
        e.push(0, None, 60_000);
        assert_eq!(e.stats(0, 60_000), Stats::default());
        // Les intervalles d'un compteur, divisés par leur durée, sont une jauge.
        assert_eq!(rate(Some(500), Some(500)), Some(1000.0));
        assert_eq!(rate(None, Some(500)), None);
        assert_eq!(rate(Some(1), Some(0)), None);
    }

    #[test]
    fn a_gauge_forgets_beyond_what_it_keeps() {
        let mut g = Gauge::default();
        for t in 0..100 {
            g.push(t * 1000, Some(t as f64), 10_000);
        }
        assert!(g.series(0).len() <= 11);
        assert_eq!(g.stats(99_000, 60_000).min, Some(89.0));
    }
}
