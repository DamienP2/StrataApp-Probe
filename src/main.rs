//! Strata Probe : la sonde (image, son, réseau, données) et le générateur de mire d'un serveur
//! Strata. Une appli derrière le Core (docs/APPLIS.md du Core) : elle écoute sur
//! `STRATA_APP_BIND`, le Core la relaie et dit qui est connecté ; elle lit les sources en MXL et
//! demande au Core leur liste et leur état.
mod analyze;
mod captions;
mod core;
mod media;
mod testgen;
mod user;

use axum::{
    extract::State,
    http::{header, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use strata_mxl::Mxl;
use user::User;

pub type ApiResult<T> = Result<T, (StatusCode, String)>;

/// Du travail bloquant (MXL, appels au Core) hors des fils d'axum.
pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> ApiResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

/// Les réglages de Probe (`settings.json`).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Les groupes qui peuvent changer les générateurs et les réglages (en plus des
    /// administrateurs des serveurs).
    pub editors: Vec<String>,
    /// Les sources de la barre du bas, dans l'ordre.
    pub pinned: Vec<String>,
}

impl Settings {
    fn file(dir: &Path) -> PathBuf {
        dir.join("settings.json")
    }

    pub fn load(dir: &Path) -> Settings {
        std::fs::read_to_string(Self::file(dir))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn save(&self, dir: &Path) -> std::io::Result<()> {
        let tmp = Self::file(dir).with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).unwrap_or_default())?;
        std::fs::rename(tmp, Self::file(dir))
    }
}

pub struct App {
    pub app_id: String,
    pub data_dir: PathBuf,
    pub core: core::Core,
    pub analyzer: analyze::Analyzer,
    pub testgen: testgen::Engine,
    mxl: OnceLock<Mutex<Option<Arc<Mxl>>>>,
    /// Le domaine MXL déjà essayé sans succès (pour ne pas réessayer en boucle).
    failed: Mutex<Option<String>>,
}

impl App {
    /// MXL, ouvert au premier besoin sur le domaine que donne le Core (ou `STRATA_MXL_DOMAIN`).
    pub fn mxl(&self) -> Option<Arc<Mxl>> {
        let slot = self.mxl.get_or_init(|| Mutex::new(None));
        let mut m = slot.lock().unwrap();
        if m.is_none() {
            let domain = std::env::var("STRATA_MXL_DOMAIN")
                .ok()
                .filter(|d| !d.is_empty())
                .or_else(|| self.core.sources().ok().and_then(|l| l.mxl.clone()))?;
            if self.failed.lock().unwrap().as_deref() == Some(domain.as_str()) {
                return None;
            }
            match Mxl::open_at(Path::new(&domain)) {
                Ok(x) => {
                    tracing::info!("MXL {} on {domain}", x.version);
                    *m = Some(Arc::new(x));
                }
                Err(e) => {
                    tracing::warn!("MXL: {e}");
                    *self.failed.lock().unwrap() = Some(domain);
                }
            }
        }
        m.clone()
    }

    /// Changer les générateurs et les réglages : les administrateurs des serveurs et les groupes
    /// réglés.
    pub fn can_edit(&self, u: &User) -> bool {
        u.admin || {
            let s = Settings::load(&self.data_dir);
            u.groups.iter().any(|g| s.editors.contains(g))
        }
    }
}

#[derive(rust_embed::RustEmbed)]
#[folder = "web/dist"]
#[allow_missing = true]
struct Web;

/// L'interface : les fichiers construits (`web/dist`), `index.html` pour toute autre adresse.
async fn web(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let (file, path) = match Web::get(path) {
        Some(f) if !path.is_empty() => (f, path.to_string()),
        _ => match Web::get("index.html") {
            Some(f) => (f, "index.html".to_string()),
            None => {
                return (
                    StatusCode::NOT_FOUND,
                    "the interface is not built (web/dist)",
                )
                    .into_response()
            }
        },
    };
    let mime = mime_guess::from_path(&path).first_or_octet_stream();
    let cache = if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    (
        [
            (header::CONTENT_TYPE, mime.as_ref().to_string()),
            (header::CACHE_CONTROL, cache.to_string()),
        ],
        file.data,
    )
        .into_response()
}

/// Qui est connecté, ce qu'il peut faire, le serveur.
async fn me(State(s): State<Arc<App>>, me: User) -> Json<Value> {
    let can = s.can_edit(&me);
    Json(json!({
        "user": me,
        "canEdit": can,
        "version": env!("CARGO_PKG_VERSION"),
        "server": std::env::var("STRATA_SERVER_NAME").unwrap_or_default(),
        "mxl": s.mxl().is_some(),
    }))
}

async fn settings(State(s): State<Arc<App>>, _me: User) -> Json<Settings> {
    Json(Settings::load(&s.data_dir))
}

async fn save_settings(
    State(s): State<Arc<App>>,
    me: User,
    Json(mut v): Json<Settings>,
) -> ApiResult<Json<Settings>> {
    if !me.admin {
        return Err((
            StatusCode::FORBIDDEN,
            "only the server administrators".into(),
        ));
    }
    v.editors.retain(|g| !g.trim().is_empty());
    v.pinned.truncate(32);
    v.save(&s.data_dir)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(v))
}

/// Le cockpit demande si quelqu'un voit Probe : tous ceux que le Core laisse passer.
async fn access() -> Json<Value> {
    Json(json!({ "access": true }))
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_ansi(false)
        .init();
    if std::env::args().any(|a| a == "--version" || a == "-V") {
        println!("strata-probe {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let bind = std::env::var("STRATA_APP_BIND").unwrap_or_else(|_| "127.0.0.1:8130".into());
    let data_dir =
        PathBuf::from(std::env::var("STRATA_APP_DATA").unwrap_or_else(|_| "data".into()));
    let core_url =
        std::env::var("STRATA_CORE_URL").unwrap_or_else(|_| "http://127.0.0.1:8080".into());
    let app_id = std::env::var("STRATA_APP_ID").unwrap_or_else(|_| "probe".into());
    if let Err(e) = std::fs::create_dir_all(&data_dir) {
        tracing::error!("ERROR cannot create {}: {e}", data_dir.display());
    }
    let app = Arc::new(App {
        app_id,
        data_dir,
        core: core::Core::new(&core_url),
        analyzer: analyze::Analyzer::default(),
        testgen: testgen::Engine::default(),
        mxl: OnceLock::new(),
        failed: Mutex::new(None),
    });
    tracing::info!(
        "Strata Probe {} on {bind}, Core {core_url}",
        env!("CARGO_PKG_VERSION")
    );
    // Les générateurs, tenus en accord avec leurs réglages et le matériel du serveur.
    {
        let a = app.clone();
        std::thread::spawn(move || loop {
            testgen::reconcile(&a);
            std::thread::sleep(Duration::from_secs(10));
        });
    }
    let router = Router::new()
        .route("/strata/access", get(access))
        .route("/api/me", get(me))
        .route("/api/settings", get(settings).put(save_settings))
        .merge(analyze::routes())
        .merge(testgen::routes())
        .fallback(web)
        .with_state(app.clone());
    let listener = match tokio::net::TcpListener::bind(&bind).await {
        Ok(l) => l,
        Err(e) => {
            tracing::error!("ERROR cannot listen on {bind}: {e}");
            std::process::exit(1);
        }
    };
    let shutdown = async {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM");
        tokio::select! {
            _ = term.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    };
    let _ = axum::serve(listener, router)
        .with_graceful_shutdown(shutdown)
        .await;
    app.analyzer.stop_all();
    app.testgen.stop_all();
    tracing::info!("Strata Probe stopped");
}
