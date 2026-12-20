//! Ancillary › Widgets : l'API des widgets intégrables. Probe sert un petit module JavaScript
//! (`/jsapi/jsapi.mjs`, classe `Widget`) et ses données, authentifiées comme le reste de Probe
//! (la session du Core) :
//! - `GET /api/instrument/widgets` : les services (sources) intégrables ;
//! - `GET /api/instrument/widgets/data?source=` : format, niveaux par canal, sonie, timecode ;
//! - l'image : `GET /api/analyze/preview.jpg?source=` (existant).
use crate::{blocking, user::User, ApiResult, App};
use axum::{
    extract::{Query, State},
    http::{header, StatusCode},
    response::IntoResponse,
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub const MODULE: &str = include_str!("jsapi.mjs");

/// Le module (public : il ne porte aucune donnée ; les données demandent une session).
pub async fn module() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        MODULE,
    )
}

pub async fn services(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let v = blocking(move || {
        let l = s.core.sources().map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
        let list: Vec<Value> = l
            .sources
            .iter()
            .map(|x| json!({ "key": x.key, "label": x.label, "video": x.video.is_some(), "audio": !x.audio.is_empty() }))
            .collect();
        Ok::<_, (StatusCode, String)>(json!({ "services": list, "module": "jsapi/jsapi.mjs", "version": 1 }))
    })
    .await??;
    Ok(Json(v))
}

#[derive(Deserialize)]
pub struct Pick {
    source: String,
}

pub async fn data(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<Pick>,
) -> ApiResult<Json<Value>> {
    let v = blocking(move || crate::analyze::glance(&s, &q.source)).await??;
    Ok(Json(v))
}

#[cfg(test)]
mod tests {
    #[test]
    fn module_exports_the_widget_class() {
        assert!(super::MODULE.contains("export class Widget"));
        assert!(super::MODULE.contains("export function services"));
    }
}
