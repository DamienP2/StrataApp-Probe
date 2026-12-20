//! Les entrées de Probe (`[inputs]` de sa fiche, `multiple = true`) : les sources du Core qu'on lui
//! a reliées dans Flux › Routage, autant qu'on veut. Probe ne montre et n'analyse qu'elles (le
//! filtre est dans `core::Core`). Gardées dans `inputs.json`.
//!
//! ```text
//! GET    /strata/inputs       → {"inputs": [{id, name, source, kinds, relay, busy, locked}]}
//! POST   /strata/inputs       {"source": "<clé>"} → {"id": "<id>"}  (déjà reliée : son entrée)
//! PUT    /strata/inputs/<id>  {"source": "<clé>" | "", "force": false}
//! DELETE /strata/inputs/<id>
//! ```
//!
//! Le Core les appelle avec l'identité de l'administrateur (`X-Strata-*`).
use axum::{
    extract::{Path as UrlPath, State},
    http::StatusCode,
    routing::{get, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
};

use crate::{blocking, user::User, ApiResult, App};

/// Une entrée : une source du Core.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Entry {
    pub id: String,
    pub source: String,
}

/// Au plus, comme les sessions d'analyse.
const MAX: usize = 64;

pub struct Inputs {
    file: PathBuf,
    list: RwLock<Vec<Entry>>,
}

impl Inputs {
    pub fn load(dir: &Path) -> Inputs {
        let file = dir.join("inputs.json");
        let list = std::fs::read_to_string(&file)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<Entry>>(&s).ok())
            .unwrap_or_default();
        Inputs {
            file,
            list: RwLock::new(list),
        }
    }

    pub fn list(&self) -> Vec<Entry> {
        self.list.read().unwrap().clone()
    }

    /// Les sources reliées, dans l'ordre des entrées, sans double ni vide.
    pub fn sources(&self) -> Vec<String> {
        sources_of(&self.list.read().unwrap())
    }

    /// Change la liste (enregistrée d'un coup) ; rend ce que `f` rend.
    fn update<T>(
        &self,
        f: impl FnOnce(&mut Vec<Entry>) -> Result<T, (StatusCode, String)>,
    ) -> Result<T, (StatusCode, String)> {
        let mut cur = self.list.write().unwrap();
        let mut v = cur.clone();
        let out = f(&mut v)?;
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&v).unwrap_or_default())
            .and_then(|_| std::fs::rename(&tmp, &self.file))
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        *cur = v;
        Ok(out)
    }
}

pub fn sources_of(l: &[Entry]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for e in l {
        if !e.source.is_empty() && !out.contains(&e.source) {
            out.push(e.source.clone());
        }
    }
    out
}

/// Ajoute une entrée sur `source` ; déjà reliée : son entrée. Rend son id.
pub fn add(l: &mut Vec<Entry>, source: &str) -> Result<String, (StatusCode, String)> {
    let source = source.trim();
    if source.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "a source".into()));
    }
    if let Some(e) = l.iter().find(|e| e.source == source) {
        return Ok(e.id.clone());
    }
    if l.len() >= MAX {
        return Err((StatusCode::BAD_REQUEST, format!("{MAX} sources at most")));
    }
    let n = l
        .iter()
        .filter_map(|e| e.id.parse::<u64>().ok())
        .max()
        .unwrap_or(0)
        + 1;
    l.push(Entry {
        id: n.to_string(),
        source: source.to_string(),
    });
    Ok(n.to_string())
}

fn admin(me: &User) -> ApiResult<()> {
    if me.admin {
        Ok(())
    } else {
        Err((
            StatusCode::FORBIDDEN,
            "only the server administrators".into(),
        ))
    }
}

/// La liste a changé : Probe ne montre plus que celles-ci.
fn changed(s: &App) {
    s.core.set_linked(s.inputs.sources());
}

/// Les entrées, chacune au nom de sa source (le libellé du Core ; sinon sa clé).
async fn list(State(s): State<Arc<App>>, me: User) -> ApiResult<Json<Value>> {
    admin(&me)?;
    let s2 = s.clone();
    let v = blocking(move || {
        let all = s2.core.all_sources().ok();
        let l: Vec<Value> = s2
            .inputs
            .list()
            .iter()
            .map(|e| {
                let name = all
                    .as_ref()
                    .and_then(|a| a.sources.iter().find(|x| x.key == e.source))
                    .map_or_else(|| e.source.clone(), |x| x.label.clone());
                json!({ "id": e.id, "name": name, "source": e.source, "kinds": [], "relay": false, "busy": false, "locked": false })
            })
            .collect();
        json!({ "inputs": l })
    })
    .await?;
    Ok(Json(v))
}

#[derive(Deserialize)]
struct Body {
    #[serde(default)]
    source: String,
}

async fn create(
    State(s): State<Arc<App>>,
    me: User,
    Json(b): Json<Body>,
) -> ApiResult<Json<Value>> {
    admin(&me)?;
    let id = s.inputs.update(|l| add(l, &b.source))?;
    changed(&s);
    tracing::info!("input {id} ← {:?} (by {})", b.source, me.name);
    Ok(Json(json!({ "id": id })))
}

async fn set(
    State(s): State<Arc<App>>,
    me: User,
    UrlPath(id): UrlPath<String>,
    Json(b): Json<Body>,
) -> ApiResult<Json<Value>> {
    admin(&me)?;
    s.inputs.update(|l| {
        let e = l
            .iter_mut()
            .find(|e| e.id == id)
            .ok_or((StatusCode::NOT_FOUND, "no such input".to_string()))?;
        e.source = b.source.trim().to_string();
        Ok(())
    })?;
    changed(&s);
    tracing::info!("input {id} ← {:?} (by {})", b.source, me.name);
    Ok(Json(json!({ "ok": true })))
}

async fn remove(
    State(s): State<Arc<App>>,
    me: User,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    admin(&me)?;
    s.inputs.update(|l| {
        let n = l.len();
        l.retain(|e| e.id != id);
        if l.len() == n {
            return Err((StatusCode::NOT_FOUND, "no such input".to_string()));
        }
        Ok(())
    })?;
    changed(&s);
    tracing::info!("input {id} removed (by {})", me.name);
    Ok(Json(json!({ "ok": true })))
}

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/strata/inputs", get(list).post(create))
        .route("/strata/inputs/{id}", put(set).delete(remove))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_input_per_source() {
        let mut l = Vec::new();
        assert_eq!(add(&mut l, "2110in/cam1").unwrap(), "1");
        assert_eq!(add(&mut l, " sdi/0/1 ").unwrap(), "2");
        assert_eq!(add(&mut l, "2110in/cam1").unwrap(), "1", "already linked");
        assert!(add(&mut l, "").is_err());
        l.retain(|e| e.id != "1");
        assert_eq!(add(&mut l, "ndi-in/GFX").unwrap(), "3");
        l.push(Entry {
            id: "9".into(),
            source: "sdi/0/1".into(),
        });
        l.push(Entry {
            id: "10".into(),
            source: String::new(),
        });
        assert_eq!(
            sources_of(&l),
            ["sdi/0/1", "ndi-in/GFX"],
            "in order, once, none empty"
        );
    }

    #[test]
    fn kept_on_disk() {
        let dir = std::env::temp_dir().join(format!("probe-inputs-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let i = Inputs::load(&dir);
        assert!(i.list().is_empty());
        i.update(|l| add(l, "2110in/cam1")).unwrap();
        assert_eq!(Inputs::load(&dir).sources(), ["2110in/cam1"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
