//! Ce que Probe dit au Core de ses réglages propres (Strata Core › Probe) : les sections, leurs
//! champs et leurs valeurs (`GET /strata/settings`), les valeurs changées (`PUT`) ; et le Core qui
//! dit que ses réglages pour Probe ont changé (`POST /strata/changed`). Probe n'a plus de page de
//! réglages : tout est dans le Core (docs/APPLIS.md du Core).
use axum::{
    extract::State,
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;

use crate::{user::User, ApiResult, App};

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/strata/settings", get(get_settings).put(put_settings))
        .route("/strata/changed", post(changed))
}

async fn changed() -> StatusCode {
    StatusCode::NO_CONTENT
}

fn w(fr: bool, en: &'static str, fr_text: &'static str) -> &'static str {
    if fr {
        fr_text
    } else {
        en
    }
}

fn after(fr: bool, list: &[u32], unit: &str) -> Value {
    Value::Array(list.iter().map(|n| json!({ "value": n.to_string(), "label": if fr { format!("après {n} {unit}") } else { format!("after {n} {unit}") } })).collect())
}

fn doc(s: &App, fr: bool) -> Value {
    let c = s.settings();
    let lip: Vec<Value> = [10, 20, 40, 80]
        .iter()
        .map(|n| json!({ "value": n.to_string(), "label": format!("± {n} ms") }))
        .collect();
    let dim: Vec<Value> = [-6i32, -10, -12, -20, -30, -40]
        .iter()
        .map(|n| json!({ "value": n.to_string(), "label": format!("−{} dB", n.abs()) }))
        .collect();
    json!({ "sections": [
        {
            "id": "alarmes",
            "name": w(fr, "Alarms", "Alarmes"),
            "icon": "activity",
            "description": w(fr, "The watched sources are analysed all the time: their alarms are raised even when nobody is looking.", "Les sources suivies sont analysées en permanence : leurs alarmes partent même quand personne ne regarde."),
            "cards": [{
                "title": w(fr, "Alarms", "Alarmes"),
                "icon": "activity",
                "fields": [
                    { "key": "coreAlerts", "type": "switch", "label": w(fr, "The alarms of the watched sources sent to the Core (e-mail, webhook, SNMP)", "Les alarmes des sources suivies envoyées au Core (e-mail, webhook, SNMP)"), "value": c.core_alerts },
                ],
            }, {
                // Des informations du journal : aucune ne change l'état de la source.
                "title": w(fr, "Event log", "Journal"),
                "icon": "activity",
                "fields": [
                    { "key": "silenceS", "type": "select", "label": w(fr, "Silence (under −60 dBFS)", "Silence (sous −60 dBFS)"), "value": c.silence_s.to_string(), "options": after(fr, &[5, 10, 20, 30, 60], "s") },
                    { "key": "frozenS", "type": "select", "label": w(fr, "Frozen picture", "Image figée"), "value": c.frozen_s.to_string(), "options": after(fr, &[2, 5, 10, 20, 30], "s") },
                    { "key": "blackS", "type": "select", "label": w(fr, "Black picture", "Image noire"), "value": c.black_s.to_string(), "options": after(fr, &[2, 5, 10, 20, 30], "s") },
                    { "key": "lipsyncMs", "type": "select", "label": w(fr, "Lip sync", "Synchro labiale"), "value": c.lipsync_ms.to_string(),
                      "options": lip },
                    { "key": "loudness", "type": "select", "label": w(fr, "Loudness", "Sonie"), "value": c.loudness,
                      "options": [{ "value": "r128", "label": "EBU R128 (−23 LUFS ±1)" }, { "value": "a85", "label": "ATSC A/85 (−24 LKFS ±2)" }] },
                ],
            }],
        },
        {
            "id": "ecoute",
            "name": w(fr, "Listening", "Écoute"),
            "icon": "radio",
            "cards": [{
                "title": w(fr, "Listening", "Écoute"),
                "icon": "radio",
                "fields": [
                    { "key": "dimDb", "type": "select", "label": w(fr, "DIM attenuation", "Atténuation DIM"), "value": c.dim_db.to_string(),
                      "options": dim },
                ],
            }],
        },
        caps_section(&c.caps, fr),
    ]})
}

/// Le profil de capacités : document de référence, options, sessions.
fn caps_section(p: &crate::caps::CapabilityProfile, fr: bool) -> Value {
    let cat = crate::caps::catalog();
    let docs: Vec<Value> = cat
        .profiles
        .iter()
        .map(|x| json!({ "value": x.id, "label": x.label }))
        .collect();
    let mut fields = vec![
        json!({ "key": "capsDocument", "type": "select", "label": w(fr, "Reference", "Référence"), "value": p.document, "options": docs }),
    ];
    for o in cat.options.iter().filter(|o| !o.base) {
        fields.push(json!({ "key": format!("capsOpt:{}", o.id), "type": "switch", "label": o.label, "value": p.options.contains(&o.id) }));
    }
    let seats: Vec<Value> = (3..=8)
        .map(|n: u32| json!({ "value": n.to_string(), "label": n.to_string() }))
        .collect();
    fields.push(json!({ "key": "capsIvUsers", "type": "select", "label": w(fr, "Sessions", "Sessions"), "value": p.iv_users.unwrap_or(8).to_string(), "options": seats }));
    json!({
        "id": "capacites",
        "name": w(fr, "Capabilities", "Capacités"),
        "icon": "gauge",
        "cards": [{ "title": w(fr, "Capabilities", "Capacités"), "icon": "gauge", "fields": fields }],
    })
}

pub fn speaks_french(me: &User) -> bool {
    me.lang.is_empty() || me.lang.starts_with("fr")
}

async fn get_settings(State(s): State<Arc<App>>, me: User) -> ApiResult<Json<Value>> {
    if !me.admin {
        return Err((
            StatusCode::FORBIDDEN,
            "only the server administrators".into(),
        ));
    }
    Ok(Json(doc(&s, speaks_french(&me))))
}

#[derive(Deserialize)]
struct Put {
    #[serde(default)]
    values: Map<String, Value>,
}

async fn put_settings(
    State(s): State<Arc<App>>,
    me: User,
    Json(b): Json<Put>,
) -> ApiResult<Json<Value>> {
    if !me.admin {
        return Err((
            StatusCode::FORBIDDEN,
            "only the server administrators".into(),
        ));
    }
    let mut c = s.settings();
    let num = |v: &Value| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|x| x.parse().ok()))
    };
    for (k, v) in &b.values {
        match k.as_str() {
            "silenceS" => c.silence_s = num(v).unwrap_or(c.silence_s as i64) as u32,
            "frozenS" => c.frozen_s = num(v).unwrap_or(c.frozen_s as i64) as u32,
            "blackS" => c.black_s = num(v).unwrap_or(c.black_s as i64) as u32,
            "lipsyncMs" => c.lipsync_ms = num(v).unwrap_or(c.lipsync_ms as i64) as u32,
            "loudness" => c.loudness = v.as_str().unwrap_or("r128").to_string(),
            "coreAlerts" => c.core_alerts = v.as_bool().unwrap_or(c.core_alerts),
            "dimDb" => c.dim_db = num(v).unwrap_or(c.dim_db as i64) as i32,
            "capsDocument" => {
                if let Some(d) = v.as_str() {
                    c.caps.document = d.to_string();
                }
            }
            "capsIvUsers" => c.caps.iv_users = num(v).map(|n| n.clamp(3, 8) as u32),
            k if k.starts_with("capsOpt:") => {
                let id = &k["capsOpt:".len()..];
                c.caps.options.retain(|o| o != id);
                if v.as_bool().unwrap_or(false) {
                    c.caps.options.push(id.to_string());
                }
            }
            _ => {}
        }
    }
    s.set_settings(c)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    tracing::info!("settings changed by {} (in the Core)", me.name);
    Ok(Json(doc(&s, speaks_french(&me))))
}
