//! L'API des capacités :
//! - `GET /api/caps` : le catalogue, le profil actif, ses limites, ce que déclare ce serveur
//!   (provenance LIVE) et l'occupation des réservations ;
//! - `POST /api/caps/evaluate` : `evaluate_capability` sur le profil actif (ou un profil donné) ;
//! - `POST /api/caps/budget` : budgets de débit par chemin et au total ;
//! - `POST /api/caps/generator/validate` : paramètres d'émission validés avant tout démarrage
//!   (refus motivé, 422) ;
//! - `POST /api/caps/reservations`, `DELETE /api/caps/reservations/{id}` : réservations ;
//! - `PUT /api/caps/profile` : le profil actif (administrateurs), gardé dans les réglages ;
//! - `POST /api/caps/anc/decode` : le registre ANC (§6) sur un paquet ;
//! - `GET /api/caps/format?label=1080i59.94&n=…` : cadences exactes (images, champs) et instant
//!   de l'image n (ns, RTP 90 kHz) sans dérive ;
//! - `POST /api/caps/mix` : la matrice de mixage du navigateur (§5) d'une disposition à une autre.
use super::anc::{decode_anc, AncInput};
use super::budget::{check_budget, BudgetInput};
use super::evaluate::{evaluate_capability, CapabilityRequest};
use super::generator::{validate_generator, GeneratorPlan};
use super::mix::{mix_block, mix_matrix};
use super::reserve::{capacities_of, Demand, SharedPool};
use super::{catalog, CapabilityProfile, Implemented, Operation, Provenance, Runtime};
use crate::instrument::{machine, Machine};
use crate::{blocking, user::User, ApiResult, App};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, OnceLock};

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/api/caps", get(snapshot))
        .route("/api/caps/evaluate", post(evaluate))
        .route("/api/caps/budget", post(budget))
        .route("/api/caps/generator/validate", post(generator))
        .route("/api/caps/reservations", post(reserve))
        .route("/api/caps/reservations/{id}", delete(release))
        .route("/api/caps/profile", put(set_profile))
        .route("/api/caps/anc/decode", post(anc_decode))
        .route("/api/caps/mix", post(mix))
        .route("/api/caps/format", get(format))
}

/// Les opérations que ce serveur exécute réellement (le reste du catalogue est documenté, pas
/// implémenté ici) : les sources lues en MXL via le Core, l'écoute et la mesure du son PCM, les
/// sous-titres CEA-608/708 des données ANC, le mixage du navigateur ; et ce que l'analyseur passif
/// lit dans les paquets (`instrument::packets`) : l'analyse des flux (ST 2110-20/-22/-30/-31/-40/-41,
/// TR-07, TR-08), les paquets ANC décodés par le registre (SR Live : bruts, format non publié),
/// ST 337 (dont l'en-tête Dolby E), S-ADM ST 2116 et ST 2127. Pas d'émission ; le son Dolby
/// n'est pas décodé (licence).
pub fn implemented() -> Vec<Implemented> {
    let op = |operation, transports: &[&str], codecs: Option<&[&str]>| Implemented {
        operation,
        transports: (!transports.is_empty())
            .then(|| transports.iter().map(|s| s.to_string()).collect()),
        codecs: codecs.map(|c| c.iter().map(|s| s.to_string()).collect()),
    };
    vec![
        op(
            Operation::Detection,
            &[
                "ST2110-20",
                "ST2110-22",
                "ST2110-30",
                "AES67",
                "ST2110-31",
                "ST2110-40",
                "ST2110-41",
                "TR-07",
                "TR-08",
            ],
            None,
        ),
        op(
            Operation::Analysis,
            &[
                "ST2110-20",
                "ST2110-22",
                "ST2110-30",
                "AES67",
                "ST2110-31",
                "ST2110-40",
                "ST2110-41",
                "TR-07",
                "TR-08",
            ],
            None,
        ),
        op(Operation::Preview, &["ST2110-20"], Some(&["uncompressed"])),
        op(Operation::Listen, &["ST2110-30", "AES67"], Some(&["PCM"])),
        op(
            Operation::AudioMeasure,
            &["ST2110-30", "AES67"],
            Some(&["PCM"]),
        ),
        op(
            Operation::Decode,
            &["ST2110-40"],
            Some(&[
                "anc:cdp",
                "anc:cea608",
                "anc:atc",
                "anc:st352",
                "anc:scte104",
                "anc:afd",
                "anc:st2031",
                "anc:st2108",
                "anc:op47",
                "anc:edh",
                "anc:service_id",
                "anc:srlive",
            ]),
        ),
        op(
            Operation::Decode,
            &["ST2110-31", "ST2110-30", "AES67"],
            Some(&["anc:st337", "anc:st337a", "anc:sadm2116"]),
        ),
        op(Operation::Decode, &["ST2110-41"], Some(&["anc:sadm2127"])),
        op(Operation::Mix, &[], None),
    ]
}

/// Ce que déclare ce serveur : LIVE, connecté (il répond), frais (maintenant), ses options
/// (le profil configuré : les options sont des profils de capacité, sans serveur de licences),
/// son matériel (la machine : `core`, `mxl`, `capture` ; plus `STRATA_PROBE_FEATURES`, liste
/// séparée par des virgules) et ses opérations.
pub fn server_runtime(profile: &CapabilityProfile, m: Option<&Machine>) -> Runtime {
    let mut features: Vec<String> = std::env::var("STRATA_PROBE_FEATURES")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    // La machine (comme GET /api/instrument/runtime) : Core, MXL, capture brute.
    if let Some(m) = m {
        let packets = m.packets.is_none();
        for (on, f) in [
            (m.core, "core"),
            (m.mxl, "mxl"),
            (m.raw, "capture"),
            (packets, "packet_timestamps"),
        ] {
            if on {
                features.push(f.into());
            }
        }
    }
    Runtime {
        provenance: Provenance::Live,
        connected: true,
        fresh: true,
        options: Some(catalog().effective_options(profile, None)),
        features: Some(features),
        implemented: Some(implemented()),
    }
}

/// Le runtime réel : la machine interrogée hors des fils d'axum.
async fn live_runtime(s: &Arc<App>, active: &CapabilityProfile) -> ApiResult<Runtime> {
    let s2 = s.clone();
    let m = blocking(move || machine(&s2)).await?;
    Ok(server_runtime(active, Some(&m)))
}

fn pool() -> &'static SharedPool {
    static P: OnceLock<SharedPool> = OnceLock::new();
    P.get_or_init(SharedPool::default)
}

/// Le profil d'une requête : celui donné (borné au catalogue), sinon le profil actif.
fn profile_of(s: &App, given: Option<CapabilityProfile>) -> CapabilityProfile {
    match given {
        Some(mut p) => {
            p.clamp(catalog());
            p
        }
        None => s.settings().caps,
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sync_pool(active: &CapabilityProfile) {
    let lim = catalog().limits(active, None);
    let mut p = pool().0.lock().unwrap();
    let over = p.set_capacities(capacities_of(&lim, &[]));
    if !over.is_empty() {
        tracing::warn!(
            "caps: reservations above the new capacity: {}",
            over.join(", ")
        );
    }
}

async fn snapshot(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let active = s.settings().caps;
    sync_pool(&active);
    let c = catalog();
    let runtime = live_runtime(&s, &active).await?;
    Ok(Json(json!({
        "catalogVersion": c.catalog_version,
        "catalog": serde_json::from_str::<Value>(super::CATALOG_JSON).unwrap_or(Value::Null),
        "active": active,
        "limits": c.limits(&active, None),
        "runtime": runtime,
        "generatedAtMs": now_ms(),
        "reservations": pool().0.lock().unwrap().usage(),
    })))
}

#[derive(Deserialize)]
struct EvaluateBody {
    request: CapabilityRequest,
    profile: Option<CapabilityProfile>,
}

async fn evaluate(
    State(s): State<Arc<App>>,
    _me: User,
    Json(b): Json<EvaluateBody>,
) -> ApiResult<Json<Value>> {
    let active = s.settings().caps;
    let p = profile_of(&s, b.profile);
    let rt = live_runtime(&s, &active).await?;
    let r = evaluate_capability(&b.request, &p, &rt, catalog())
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok(Json(serde_json::to_value(r).unwrap_or_default()))
}

#[derive(Deserialize)]
struct BudgetBody {
    #[serde(flatten)]
    input: BudgetInput,
    profile: Option<CapabilityProfile>,
}

async fn budget(State(s): State<Arc<App>>, _me: User, Json(b): Json<BudgetBody>) -> Json<Value> {
    let active = s.settings().caps;
    let p = profile_of(&s, b.profile);
    let declared = catalog().effective_options(&active, None);
    let r = check_budget(&b.input, &p, Some(&declared), catalog());
    Json(serde_json::to_value(r).unwrap_or_default())
}

#[derive(Deserialize)]
struct GeneratorBody {
    #[serde(flatten)]
    plan: GeneratorPlan,
    profile: Option<CapabilityProfile>,
}

/// Valide un plan de générateurs. 200 : paramètres admissibles (et émission possible si
/// demandée) ; 422 : refus motivé. Rien n'est émis ici.
async fn generator(
    State(s): State<Arc<App>>,
    _me: User,
    Json(b): Json<GeneratorBody>,
) -> ApiResult<Response> {
    let active = s.settings().caps;
    let p = profile_of(&s, b.profile);
    let rt = live_runtime(&s, &active).await?;
    let r = validate_generator(&b.plan, &p, &rt, catalog())
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let code = if r.params_ok && (!r.emit || r.emit_ok) {
        StatusCode::OK
    } else {
        StatusCode::UNPROCESSABLE_ENTITY
    };
    Ok((code, Json(serde_json::to_value(r).unwrap_or_default())).into_response())
}

#[derive(Deserialize)]
struct ReserveBody {
    id: String,
    demand: Demand,
}

async fn reserve(State(s): State<Arc<App>>, _me: User, Json(b): Json<ReserveBody>) -> Response {
    sync_pool(&s.settings().caps);
    if b.id.trim().is_empty() {
        return (StatusCode::BAD_REQUEST, "empty id").into_response();
    }
    match pool().reserve(&b.id, &b.demand) {
        Ok(()) => {
            Json(json!({ "ok": true, "usage": pool().0.lock().unwrap().usage() })).into_response()
        }
        Err(e) => (
            StatusCode::CONFLICT,
            Json(json!({ "ok": false, "code": e.code, "errors": e.errors })),
        )
            .into_response(),
    }
}

async fn release(Path(id): Path<String>, _me: User) -> StatusCode {
    if pool().release(&id) {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    }
}

async fn set_profile(
    State(s): State<Arc<App>>,
    me: User,
    Json(p): Json<CapabilityProfile>,
) -> ApiResult<Json<CapabilityProfile>> {
    if !me.admin {
        return Err((
            StatusCode::FORBIDDEN,
            "only the server administrators".into(),
        ));
    }
    let v = s
        .update_settings(|c| c.caps = p)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    sync_pool(&v.caps);
    tracing::info!("capability profile changed by {}", me.name);
    Ok(Json(v.caps))
}

#[derive(Deserialize)]
struct AncBody {
    #[serde(flatten)]
    input: AncInput,
    profile: Option<String>,
}

async fn anc_decode(State(s): State<Arc<App>>, _me: User, Json(b): Json<AncBody>) -> Json<Value> {
    let doc = b.profile.unwrap_or_else(|| s.settings().caps.document);
    Json(serde_json::to_value(decode_anc(&b.input, &doc, catalog())).unwrap_or_default())
}

#[derive(Deserialize)]
struct MixBody {
    from: String,
    to: String,
    /// Un bloc à mixer (un vecteur par canal d'entrée), facultatif.
    input: Option<Vec<Vec<f32>>>,
}

async fn mix(_me: User, Json(b): Json<MixBody>) -> ApiResult<Json<Value>> {
    let m = mix_matrix(&b.from, &b.to, catalog()).ok_or((
        StatusCode::NOT_FOUND,
        format!("no mixing rule {} -> {}", b.from, b.to),
    ))?;
    let output = match &b.input {
        Some(i) => Some(
            mix_block(i, &b.from, &b.to, catalog()).map_err(|e| (StatusCode::BAD_REQUEST, e))?,
        ),
        None => None,
    };
    Ok(Json(
        json!({ "from": b.from, "to": b.to, "inputs": m.inputs, "outputs": m.outputs, "m": m.m, "output": output }),
    ))
}

#[derive(Deserialize)]
struct FormatQuery {
    label: String,
    n: Option<String>,
}

async fn format(
    _me: User,
    axum::extract::Query(q): axum::extract::Query<FormatQuery>,
) -> ApiResult<Json<Value>> {
    use super::rational::{frame_time_ns, parse_format_label, rtp_timestamp};
    let f = parse_format_label(&q.label, &catalog().rate_sets).ok_or((
        StatusCode::BAD_REQUEST,
        format!("unknown format {}", q.label),
    ))?;
    let n: Option<u128> = match &q.n {
        Some(n) => Some(
            n.parse()
                .map_err(|_| (StatusCode::BAD_REQUEST, "bad n".to_string()))?,
        ),
        None => None,
    };
    Ok(Json(json!({
        "height": f.height,
        "scan": f.scan,
        "frameRate": f.frame.to_string(),
        "fieldRate": f.field.to_string(),
        "timeNs": n.map(|n| frame_time_ns(n, f.frame).to_string()),
        "rtp90k": n.map(|n| rtp_timestamp(n, f.frame, 90_000)),
    })))
}
