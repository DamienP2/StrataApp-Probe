//! Video › Canvas : les dispositions de la multivue, gardées par utilisateur sur le serveur
//! (`GET` / `PUT /api/instrument/canvas`). Une disposition : nom, grille (colonnes × rangées),
//! cases (instrument, source, position, taille, mode). Vérifiées et bornées avant d'être écrites.
use crate::{user::User, ApiResult, App};
use axum::{extract::State, http::StatusCode, Json};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

pub const MAX_BYTES: usize = 256 * 1024;
const KINDS: [&str; 6] = [
    "preview",
    "waveform",
    "vectorscope",
    "diamond",
    "cie",
    "audio",
];

pub struct Store {
    dir: PathBuf,
    lock: Mutex<()>,
}

/// Le fichier d'un utilisateur : son identifiant, en caractères sûrs.
fn file_name(id: &str) -> String {
    let s: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(96)
        .collect();
    format!("{}.json", if s.is_empty() { "_" } else { &s })
}

/// Une disposition valide (sinon le motif).
pub fn validate(v: &Value) -> Result<(), String> {
    let layouts = v["layouts"].as_array().ok_or("layouts must be an array")?;
    if layouts.len() > 32 {
        return Err("at most 32 layouts".into());
    }
    let s = |x: &Value, max: usize| x.as_str().is_some_and(|s| !s.is_empty() && s.len() <= max);
    for l in layouts {
        if !s(&l["id"], 64) || !s(&l["name"], 80) {
            return Err("a layout needs an id and a name".into());
        }
        let (cols, rows) = (
            l["cols"].as_u64().unwrap_or(0),
            l["rows"].as_u64().unwrap_or(0),
        );
        if !(1..=64).contains(&cols) || !(1..=64).contains(&rows) {
            return Err("grid between 1 and 64".into());
        }
        let tiles = l["tiles"].as_array().ok_or("tiles must be an array")?;
        if tiles.len() > 128 {
            return Err("at most 128 tiles".into());
        }
        for t in tiles {
            let kind = t["kind"].as_str().unwrap_or("");
            if !s(&t["id"], 64) || !KINDS.contains(&kind) || !s(&t["svc"], 200) {
                return Err("a tile needs an id, an instrument and a source".into());
            }
            let n = |k: &str| t[k].as_u64();
            match (n("x"), n("y"), n("w"), n("h")) {
                (Some(x), Some(y), Some(w), Some(h))
                    if w > 0 && h > 0 && x + w <= cols && y + h <= rows => {}
                _ => return Err("a tile is outside its grid".into()),
            }
        }
    }
    if !v["active"].is_null() && !s(&v["active"], 64) {
        return Err("bad active layout".into());
    }
    Ok(())
}

impl Store {
    pub fn new(data_dir: &Path) -> Store {
        Store {
            dir: data_dir.join("canvas"),
            lock: Mutex::new(()),
        }
    }

    pub fn get(&self, user: &str) -> Value {
        std::fs::read(self.dir.join(file_name(user)))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_else(|| json!({ "layouts": null }))
    }

    pub fn put(&self, user: &str, v: &Value) -> Result<(), String> {
        validate(v)?;
        let body = serde_json::to_vec(v).map_err(|e| e.to_string())?;
        if body.len() > MAX_BYTES {
            return Err("layouts too large".into());
        }
        let _g = self.lock.lock().unwrap();
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let f = self.dir.join(file_name(user));
        let tmp = f.with_extension("json.tmp");
        std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
        std::fs::rename(tmp, f).map_err(|e| e.to_string())
    }
}

/// Les dispositions de l'utilisateur ; `layouts: null` s'il n'en a pas encore enregistré.
pub async fn get_layouts(State(s): State<Arc<App>>, me: User) -> Json<Value> {
    let mut v = s.instruments.canvas.get(&me.id);
    v["user"] = json!(me.name);
    Json(v)
}

pub async fn put_layouts(
    State(s): State<Arc<App>>,
    me: User,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    let keep = json!({ "layouts": v["layouts"], "active": v["active"] });
    s.instruments
        .canvas
        .put(&me.id, &keep)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok(Json(keep))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout() -> Value {
        json!({ "layouts": [{ "id": "quad", "name": "2 × 2", "cols": 2, "rows": 2, "tiles": [
            { "id": "t1", "kind": "preview", "svc": "2110/cam1", "x": 0, "y": 0, "w": 1, "h": 1 },
            { "id": "t2", "kind": "audio", "svc": "2110/cam2", "x": 1, "y": 1, "w": 1, "h": 1 }
        ] }], "active": "quad" })
    }

    #[test]
    fn layouts_are_kept_per_user_and_checked() {
        let dir = std::env::temp_dir().join(format!("probe-canvas-{}", std::process::id()));
        let st = Store::new(&dir);
        assert!(st.get("u1")["layouts"].is_null());
        st.put("u1", &layout()).unwrap();
        assert_eq!(st.get("u1")["layouts"][0]["tiles"][1]["svc"], "2110/cam2");
        assert!(st.get("u2")["layouts"].is_null());
        // Hors de la grille, instrument inconnu : refusés.
        let mut bad = layout();
        bad["layouts"][0]["tiles"][0]["x"] = json!(2);
        assert!(st.put("u1", &bad).is_err());
        let mut bad = layout();
        bad["layouts"][0]["tiles"][0]["kind"] = json!("script");
        assert!(st.put("u1", &bad).is_err());
        // Un identifiant d'utilisateur ne sort pas du répertoire.
        assert_eq!(file_name("../../etc/passwd"), "______etc_passwd.json");
        let _ = std::fs::remove_dir_all(dir);
    }
}
