//! Ce que Probe demande au Core, sur la machine (`STRATA_CORE_URL`) : les sources du serveur et
//! l'état de chacune (`/api/sources`), le matériel partagé (`/api/hardware/shared` : destinations
//! du générateur, timecode maison), et les destinations NDI ou réseau que Probe alimente.
//! Les réponses sont gardées un instant : plusieurs écrans ouverts ne multiplient pas les appels.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// Une source du serveur (`GET /api/sources`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Source {
    pub key: String,
    pub label: String,
    /// `sdi`, `2110`, `audio` (son seul), `stream`, `ndi`, `mxl`.
    pub kind: String,
    /// `in` (reçue), `out` (envoyée), `app` (écrite par une appli).
    pub way: String,
    /// Les noms des flux MXL (`strata_mxl::flow_id`), ou `uuid:<id>`.
    pub video: Option<String>,
    pub audio: Vec<String>,
    pub data: Option<String>,
    /// Reçue par le Core seulement quand on la regarde (NDI, AES67).
    pub on_demand: bool,
    /// Le logo donné à la source dans le Core (`data:image/…;base64,…`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo: Option<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct SourceList {
    pub sources: Vec<Source>,
    /// Le domaine MXL du serveur (null : pas de MXL).
    pub mxl: Option<String>,
}

type Cached<T> = Option<(Instant, Arc<T>)>;

#[derive(Default)]
struct Cache {
    sources: Cached<SourceList>,
    shared: Cached<Value>,
    status: HashMap<String, (Instant, Arc<Value>)>,
}

pub struct Core {
    base: String,
    agent: ureq::Agent,
    cache: Mutex<Cache>,
}

/// L'identifiant MXL d'un flux de source : son nom Strata, ou `uuid:<id>` (un flux d'appli).
pub fn flow_of(name: &str) -> strata_mxl::Uuid {
    name.strip_prefix("uuid:")
        .and_then(|u| u.parse().ok())
        .unwrap_or_else(|| strata_mxl::flow_id(name))
}

impl Core {
    pub fn new(base: &str) -> Core {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(4)))
            .build()
            .into();
        Core {
            base: base.trim_end_matches('/').to_string(),
            agent,
            cache: Mutex::new(Cache::default()),
        }
    }

    pub fn url(&self) -> &str {
        &self.base
    }

    fn get(&self, path: &str) -> Result<Value, String> {
        let url = format!("{}{path}", self.base);
        let mut res = self
            .agent
            .get(&url)
            .call()
            .map_err(|e| format!("Core {path}: {e}"))?;
        res.body_mut()
            .read_json::<Value>()
            .map_err(|e| format!("Core {path}: {e}"))
    }

    pub fn send_get(&self, path: &str) -> Result<Value, String> {
        self.get(path)
    }

    pub fn send(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        let url = format!("{}{path}", self.base);
        let res = match (method, body) {
            ("POST", Some(b)) => self.agent.post(&url).send_json(b),
            ("POST", None) => self.agent.post(&url).send_empty(),
            ("DELETE", _) => self.agent.delete(&url).call(),
            _ => return Err(format!("unsupported method {method}")),
        };
        let mut res = res.map_err(|e| format!("Core {path}: {e}"))?;
        Ok(res.body_mut().read_json::<Value>().unwrap_or(Value::Null))
    }

    /// Les sources du serveur (gardées 2 s).
    pub fn sources(&self) -> Result<Arc<SourceList>, String> {
        if let Some((t, v)) = &self.cache.lock().unwrap().sources {
            if t.elapsed() < Duration::from_secs(2) {
                return Ok(v.clone());
            }
        }
        let mut v: SourceList = serde_json::from_value(self.get("/api/sources")?)
            .map_err(|e| format!("Core /api/sources: {e}"))?;
        // Ce qui part vers une sortie vient d'une source, déjà sondée comme telle : les sorties ne
        // sont pas proposées.
        v.sources.retain(|s| s.way != "out");
        let v = Arc::new(v);
        self.cache.lock().unwrap().sources = Some((Instant::now(), v.clone()));
        Ok(v)
    }

    pub fn source(&self, key: &str) -> Result<Source, String> {
        self.sources()?
            .sources
            .iter()
            .find(|s| s.key == key)
            .cloned()
            .ok_or_else(|| "no such source".to_string())
    }

    /// Le matériel partagé du serveur (gardé 5 s).
    pub fn shared(&self) -> Result<Arc<Value>, String> {
        if let Some((t, v)) = &self.cache.lock().unwrap().shared {
            if t.elapsed() < Duration::from_secs(5) {
                return Ok(v.clone());
            }
        }
        let v = Arc::new(self.get("/api/hardware/shared")?);
        self.cache.lock().unwrap().shared = Some((Instant::now(), v.clone()));
        Ok(v)
    }

    /// L'état d'une source (gardé 0,8 s) : réception IP, PTP, flux réseau, timecode. Le demander
    /// garde aussi reçue une source à la demande (NDI, AES67).
    pub fn status(&self, key: &str) -> Result<Arc<Value>, String> {
        if let Some((t, v)) = self.cache.lock().unwrap().status.get(key) {
            if t.elapsed() < Duration::from_millis(800) {
                return Ok(v.clone());
            }
        }
        let path = format!("/api/sources/status?source={}", encode(key));
        let v = Arc::new(self.get(&path)?);
        let mut c = self.cache.lock().unwrap();
        c.status
            .retain(|_, (t, _)| t.elapsed() < Duration::from_secs(60));
        c.status
            .insert(key.to_string(), (Instant::now(), v.clone()));
        Ok(v)
    }
}

/// Encodage en pourcentage d'un paramètre d'adresse.
pub fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// La cadence interne du serveur, si elle compte (pas de synchro externe) : `(num, den)`.
pub fn internal_rate(shared: &Value) -> Option<(u64, u64)> {
    let clock = &shared["clock"];
    let external = clock["source"] == "ptp"
        || shared["sdi"]
            .as_array()
            .is_some_and(|c| c.iter().any(|c| c["genlock"].as_bool() == Some(true)));
    if external {
        return None;
    }
    let house: strata_core::timecode::HouseClock =
        serde_json::from_value(clock["house"].clone()).ok()?;
    let (n, d) = house.rate.ratio();
    Some((n, d))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn helpers() {
        assert_eq!(encode("2110in/retour"), "2110in/retour");
        assert_eq!(encode("ndi-in/RÉGIE (1)"), "ndi-in/R%C3%89GIE%20%281%29");
        assert_eq!(flow_of("2110/rvid"), strata_mxl::flow_id("2110/rvid"));
        let id = strata_mxl::flow_id("x");
        assert_eq!(flow_of(&format!("uuid:{id}")), id);
        let shared = json!({"clock": {"source": "ntp", "house": {"rate": "29.97"}}, "sdi": []});
        assert_eq!(internal_rate(&shared), Some((30000, 1001)));
        assert_eq!(
            internal_rate(&json!({"clock": {"source": "ptp", "house": {"rate": "50"}}})),
            None
        );
    }
}
