//! Réservations de ressources (sessions, flux JPEG XS, générateurs, budget par chemin) : tout ou
//! rien sous un verrou, libération explicite. Même logique que reserve.ts.
use super::Limits;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Mutex;

pub type Demand = BTreeMap<String, i64>;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ReserveError {
    pub key: String,
    pub requested: i64,
    pub available: i64,
    pub capacity: i64,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ReserveCode {
    Duplicate,
    UnknownResource,
    Exceeded,
    Invalid,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Refused {
    pub code: ReserveCode,
    pub errors: Vec<ReserveError>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Usage {
    pub used: i64,
    pub capacity: i64,
}

/// Les capacités qu'ouvre un profil. Chemins en Mbit/s : min(budget d'analyse, lien négocié).
pub fn capacities_of(lim: &Limits, interfaces: &[(String, f64)]) -> BTreeMap<String, i64> {
    let mut caps = BTreeMap::new();
    caps.insert("iv_users".into(), lim.iv_users as i64);
    caps.insert("jpegxs_flows".into(), lim.jpegxs_flows as i64);
    caps.insert("generators".into(), lim.generators as i64);
    caps.insert("generator_video".into(), lim.generator_video as i64);
    caps.insert("generator_audio".into(), lim.generator_audio as i64);
    caps.insert("generator_anc".into(), lim.generator_anc as i64);
    caps.insert("generator_streams".into(), lim.generator_streams as i64);
    caps.insert("total_mbps".into(), lim.total_analysis_gbps as i64 * 1000);
    if let Some(l) = lim.generator_redundant_legs {
        caps.insert("generator_legs".into(), l as i64);
    }
    for (id, link) in interfaces {
        let link = (link * 1000.0).round() as i64;
        caps.insert(
            format!("path:{id}"),
            (lim.path_analysis_gbps as i64 * 1000).min(link),
        );
    }
    caps
}

#[derive(Default, Debug)]
pub struct Pool {
    caps: BTreeMap<String, i64>,
    held: BTreeMap<String, Demand>,
}

impl Pool {
    #[cfg(test)]
    pub fn new(caps: BTreeMap<String, i64>) -> Pool {
        Pool {
            caps,
            held: BTreeMap::new(),
        }
    }

    pub fn used(&self, key: &str) -> i64 {
        self.held.values().filter_map(|d| d.get(key)).sum()
    }

    pub fn reserve(&mut self, id: &str, demand: &Demand) -> Result<(), Refused> {
        if self.held.contains_key(id) {
            return Err(Refused {
                code: ReserveCode::Duplicate,
                errors: Vec::new(),
            });
        }
        let mut errors = Vec::new();
        for (key, &n) in demand {
            let one = |code| Refused {
                code,
                errors: vec![ReserveError {
                    key: key.clone(),
                    requested: n,
                    available: 0,
                    capacity: 0,
                }],
            };
            if n < 0 {
                return Err(one(ReserveCode::Invalid));
            }
            let Some(&cap) = self.caps.get(key) else {
                return Err(one(ReserveCode::UnknownResource));
            };
            let available = cap - self.used(key);
            if n > available {
                errors.push(ReserveError {
                    key: key.clone(),
                    requested: n,
                    available: available.max(0),
                    capacity: cap,
                });
            }
        }
        if !errors.is_empty() {
            errors.sort_by(|a, b| a.key.cmp(&b.key));
            return Err(Refused {
                code: ReserveCode::Exceeded,
                errors,
            });
        }
        self.held.insert(id.into(), demand.clone());
        Ok(())
    }

    pub fn release(&mut self, id: &str) -> bool {
        self.held.remove(id).is_some()
    }

    /// Nouvelles capacités (profil changé) : les réservations restent, les dépassements sont
    /// signalés.
    pub fn set_capacities(&mut self, caps: BTreeMap<String, i64>) -> Vec<String> {
        self.caps = caps;
        self.caps
            .iter()
            .filter(|(k, &c)| self.used(k) > c)
            .map(|(k, _)| k.clone())
            .collect()
    }

    pub fn usage(&self) -> BTreeMap<String, Usage> {
        self.caps
            .iter()
            .map(|(k, &c)| {
                (
                    k.clone(),
                    Usage {
                        used: self.used(k),
                        capacity: c,
                    },
                )
            })
            .collect()
    }
}

/// Le pool partagé du serveur : chaque opération sous le même verrou (pas de course entre deux
/// réservations concurrentes).
#[derive(Default, Debug)]
pub struct SharedPool(pub Mutex<Pool>);

impl SharedPool {
    pub fn reserve(&self, id: &str, demand: &Demand) -> Result<(), Refused> {
        self.0.lock().unwrap().reserve(id, demand)
    }
    pub fn release(&self, id: &str) -> bool {
        self.0.lock().unwrap().release(id)
    }
}
