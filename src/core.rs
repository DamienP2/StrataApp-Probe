//! Ce que Probe demande au Core, sur la machine (`STRATA_CORE_URL`) : les sources du serveur et
//! l'état de chacune (`/api/sources`), le matériel partagé (`/api/hardware/shared` : destinations
//! du générateur, timecode maison), et les destinations NDI ou réseau que Probe alimente.
//! Les réponses sont gardées un instant : plusieurs écrans ouverts ne multiplient pas les appels.
//! Toutes les sources du serveur y sont, même en veille ou coupées : demander l'état d'une source en
//! veille la réveille (le Core la reçoit tant qu'on la lit, puis l'arrête environ 30 s après).
use crate::generator::FLOW;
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
    /// Le logo donné à la source dans le Core (`data:image/…;base64,…`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo: Option<String>,
    /// ST 2110 reçu : le nom de l'émetteur et sa norme (« CAM 1 (2110-20) »).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<String>,
    /// Écrite par une appli (`way` = `app`) : le nom de l'appli ; le libellé est alors
    /// « <appli> · <flux> ».
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    /// Le relais du flux encodé (`tcp://127.0.0.1:<port>`, MPEG-TS) : le flux d'origine d'un
    /// flux réseau, que l'analyse de transport lit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
    /// Le flux d'origine d'une entrée UDP ou RTP multicast, octet pour octet (le relais est un
    /// nouveau multiplex) : ce que l'analyse du transport lit d'abord.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
}

/// Ce que le Core dit d'une source en ce moment. À part de `Source` : une source qui se réveille
/// reste la même (son analyse ne repart pas).
#[derive(Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Now {
    /// `active`, `standby` (en veille), `warming` (elle part), `fault`, `off` (coupée).
    pub state: String,
    /// Un récepteur 2110 que le contrôleur NMOS a débranché.
    pub disconnected: bool,
    /// Un flux réseau : `srt`, `hls`, `udp`…
    pub protocol: String,
}

impl Now {
    /// Coupée dans le Core : la lire ne la rallume pas.
    pub fn cut(&self) -> bool {
        self.state == "off" && !self.disconnected
    }

    /// Rien à y écouter : coupée dans le Core, ou débranchée par NMOS.
    pub fn closed(&self) -> bool {
        self.cut() || self.disconnected
    }
}

impl SourceList {
    /// Cette source (ou un seul de ses chemins) est coupée ou débranchée.
    pub fn closed(&self, key: &str) -> bool {
        let (key, _) = crate::analyze::path::split(key);
        self.now.get(key).is_some_and(Now::closed)
    }
}

#[derive(Clone, Debug, Default)]
pub struct SourceList {
    pub sources: Vec<Source>,
    /// L'état de chacune, par clé.
    pub now: HashMap<String, Now>,
    /// Le domaine MXL du serveur (null : pas de MXL).
    pub mxl: Option<String>,
}

/// La liste du Core. Ce qui part vers une sortie vient d'une source, déjà sondée comme telle : les
/// sorties ne sont pas proposées, ni la mire du générateur (elle se regarde dans le générateur).
fn list_of(v: Value) -> Result<SourceList, String> {
    #[derive(Deserialize)]
    struct One {
        #[serde(flatten)]
        source: Source,
        #[serde(flatten)]
        now: Now,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct List {
        sources: Vec<One>,
        mxl: Option<String>,
    }
    let l: List = serde_json::from_value(v).map_err(|e| format!("Core /api/sources: {e}"))?;
    let mut out = SourceList {
        mxl: l.mxl,
        ..SourceList::default()
    };
    let test = [flow_of(FLOW), flow_of(&format!("{FLOW}/audio"))];
    let ours = |s: &Source| {
        let mut flows = s.video.iter().chain(&s.audio);
        flows.any(|f| test.contains(&flow_of(f)))
    };
    for x in l
        .sources
        .into_iter()
        .filter(|x| x.source.way != "out" && !ours(&x.source))
    {
        out.now.insert(x.source.key.clone(), x.now);
        out.sources.push(x.source);
    }
    Ok(out)
}

type Cached<T> = Option<(Instant, Arc<T>)>;

/// L'en-tête qui nomme l'appli auprès du Core (ses quotas de sources s'appliquent alors).
const APP_HEADER: &str = "X-Strata-App";

/// L'identifiant de l'appli (`STRATA_APP_ID`, donné par le Core).
fn app_id() -> &'static str {
    static ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ID.get_or_init(|| std::env::var("STRATA_APP_ID").unwrap_or_default())
}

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
            .header(APP_HEADER, app_id())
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
            ("POST", Some(b)) => self
                .agent
                .post(&url)
                .header(APP_HEADER, app_id())
                .send_json(b),
            ("POST", None) => self
                .agent
                .post(&url)
                .header(APP_HEADER, app_id())
                .send_empty(),
            ("DELETE", _) => self.agent.delete(&url).header(APP_HEADER, app_id()).call(),
            _ => return Err(format!("unsupported method {method}")),
        };
        let mut res = res.map_err(|e| format!("Core {path}: {e}"))?;
        Ok(res.body_mut().read_json::<Value>().unwrap_or(Value::Null))
    }

    /// Les sorties que Probe a prises, avec le canal qui les a (`GET /api/apps/<id>/destinations`).
    pub fn destinations(&self) -> Result<Vec<Value>, String> {
        let v = self.get(&format!("/api/apps/{}/destinations", encode(app_id())))?;
        Ok(v["destinations"].as_array().cloned().unwrap_or_default())
    }

    /// Envoie un flux MXL de Probe vers une sortie, ou la rend (None).
    pub fn feed_destination(&self, dest: &str, flow: Option<&str>) -> Result<(), String> {
        let (verb, body) = match flow {
            Some(f) => ("start", serde_json::json!({ "source": f })),
            None => ("stop", serde_json::json!({})),
        };
        let path = format!(
            "/api/apps/{}/destinations/{}/{verb}",
            encode(app_id()),
            encode(dest).replace('/', "%2F")
        );
        self.send("POST", &path, Some(&body)).map(|_| ())
    }

    /// Toutes les sources du serveur, inactives comprises (gardées 2 s). La demander ne réveille
    /// rien.
    pub fn sources(&self) -> Result<Arc<SourceList>, String> {
        if let Some((t, v)) = &self.cache.lock().unwrap().sources {
            if t.elapsed() < Duration::from_secs(2) {
                return Ok(v.clone());
            }
        }
        let v = Arc::new(list_of(self.get("/api/sources?all=1")?)?);
        self.cache.lock().unwrap().sources = Some((Instant::now(), v.clone()));
        Ok(v)
    }

    /// Coupée ou débranchée, d'après la liste du Core ; sans sa réponse, on ne le dit pas.
    pub fn closed(&self, key: &str) -> bool {
        self.sources().is_ok_and(|l| l.closed(key))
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
    /// garde aussi reçue une source en veille ou à la demande : seulement pour une source affichée
    /// ou surveillée.
    pub fn status(&self, key: &str) -> Result<Arc<Value>, String> {
        // Un seul chemin d'une source : l'état est celui de la source.
        let (key, _) = crate::analyze::path::split(key);
        if let Some((t, v)) = self.cache.lock().unwrap().status.get(key) {
            if t.elapsed() < Duration::from_millis(800) {
                return Ok(v.clone());
            }
        }
        let path = format!("/api/sources/status?all=1&source={}", encode(key));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers() {
        assert_eq!(encode("2110in/retour"), "2110in/retour");
        assert_eq!(encode("ndi-in/RÉGIE (1)"), "ndi-in/R%C3%89GIE%20%281%29");
        assert_eq!(flow_of("2110/rvid"), strata_mxl::flow_id("2110/rvid"));
        let id = strata_mxl::flow_id("x");
        assert_eq!(flow_of(&format!("uuid:{id}")), id);
    }

    #[test]
    fn the_test_pattern_stays_in_the_generator() {
        let id = strata_mxl::flow_id(FLOW);
        let l = list_of(serde_json::json!({ "sources": [
            { "key": "mxl/probe", "way": "app", "video": FLOW, "audio": [format!("{FLOW}/audio")] },
            { "key": "mxl/id", "way": "app", "video": format!("uuid:{id}") },
            { "key": "mxl/sound", "way": "app", "audio": [format!("{FLOW}/audio")] },
            { "key": "mxl/air", "way": "app", "video": "air/a", "audio": ["air/a/audio"] },
            { "key": "2110in/1", "way": "in", "video": "2110in/1" },
        ] }))
        .unwrap();
        let keys: Vec<&str> = l.sources.iter().map(|s| s.key.as_str()).collect();
        assert_eq!(keys, ["mxl/air", "2110in/1"]);
        assert_eq!(l.now.len(), 2);
    }

    #[test]
    fn every_source_with_its_state() {
        let l = list_of(serde_json::json!({ "mxl": "/dev/shm/mxl", "sources": [
            { "key": "a", "way": "in", "state": "active", "onDemand": false },
            { "key": "b", "way": "in", "state": "standby", "standby": true, "onDemand": true, "protocol": "srt" },
            { "key": "c", "way": "in", "state": "off", "enabled": false },
            { "key": "d", "way": "in", "state": "off", "disconnected": true },
            { "key": "e", "way": "out", "state": "active" },
        ] }))
        .unwrap();
        let keys: Vec<&str> = l.sources.iter().map(|s| s.key.as_str()).collect();
        assert_eq!(
            keys,
            ["a", "b", "c", "d"],
            "inactive ones too, not the outputs"
        );
        assert_eq!(
            (l.now["b"].state.as_str(), l.now["b"].protocol.as_str()),
            ("standby", "srt")
        );
        assert!(l.closed("c") && l.closed("c~1") && l.closed("d") && l.closed("d~2"));
        assert!(!l.closed("b") && !l.closed("zz"));
        assert!(l.now["c"].cut() && !l.now["d"].cut() && !l.now["b"].cut());
        assert_eq!(l.mxl.as_deref(), Some("/dev/shm/mxl"));
        // Réveillée : la même source, son analyse ne repart pas.
        let woken = list_of(serde_json::json!({ "sources": [{ "key": "b", "way": "in", "state": "active", "standby": false, "onDemand": false, "protocol": "srt" }] })).unwrap();
        assert_eq!(woken.sources[0], l.sources[1]);
    }
}
