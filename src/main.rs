//! Strata Probe : la sonde (image, son, réseau, données) et le générateur de mire d'un serveur
//! Strata. Une appli derrière le Core (docs/APPLIS.md du Core) : elle écoute sur
//! `STRATA_APP_BIND`, le Core la relaie et dit qui est connecté ; elle lit les sources en MXL et
//! demande au Core leur liste et leur état.
mod analyze;
mod caps;
mod captions;
mod cc;
mod core;
mod generator;
mod instrument;
mod media;
mod strata;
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
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Les groupes qui peuvent changer les générateurs et les réglages (en plus des
    /// administrateurs des serveurs).
    pub editors: Vec<String>,
    /// L'ordre des sources dans la barre du bas et la mosaïque (les autres suivent, dans l'ordre du
    /// Core).
    pub pinned: Vec<String>,
    /// Les sources surveillées en continu, dont les alarmes partent au Core.
    pub alarms: Vec<String>,
    /// Le journal : une information (silence, image figée, noir) y entre après ce temps (s). Aucune ne
    /// change l'état de la source.
    pub silence_s: u32,
    pub frozen_s: u32,
    pub black_s: u32,
    /// Le décalage son / image toléré (ms).
    pub lipsync_ms: u32,
    /// La cible de sonie : `r128` (-23 ±1 LU) ou `a85` (-24 ±2 LU).
    pub loudness: String,
    /// Les alarmes des sources suivies envoyées aussi au Core (e-mail, webhook, SNMP).
    pub core_alerts: bool,
    /// L'atténuation du bouton DIM (dB, négative).
    pub dim_db: i32,
    /// La source où revient la mire du générateur.
    pub generator_return: String,
    /// Le profil de capacités actif (catalog/vb440.catalog.json) : document de référence et
    /// options. Défaut : la fiche, sans option.
    pub caps: caps::CapabilityProfile,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            editors: Vec::new(),
            pinned: Vec::new(),
            alarms: Vec::new(),
            silence_s: 10,
            frozen_s: 5,
            black_s: 5,
            lipsync_ms: 20,
            loudness: "r128".into(),
            core_alerts: true,
            dim_db: -20,
            generator_return: String::new(),
            caps: caps::CapabilityProfile::default(),
        }
    }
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

    /// Une installation d'avant : ses entrées (`inputs.json`, les sources reliées dans le Routage)
    /// étaient toutes surveillées, sauf celles « sans alarme » (`quiet`). Elles le restent, en tête
    /// de la barre ; le fichier est ensuite effacé.
    pub fn migrate(dir: &Path) {
        let file = dir.join("inputs.json");
        let Ok(text) = std::fs::read_to_string(&file) else {
            return;
        };
        let read = |s: &str| serde_json::from_str::<Value>(s).unwrap_or_default();
        let old: Vec<String> = read(&text)
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| e["source"].as_str())
            .filter(|k| !k.is_empty())
            .map(str::to_string)
            .collect();
        let quiet = std::fs::read_to_string(Self::file(dir))
            .map(|s| read(&s)["quiet"].clone())
            .unwrap_or_default();
        let is_quiet = |k: &String| {
            quiet
                .as_array()
                .is_some_and(|l| l.iter().any(|x| x.as_str() == Some(k)))
        };
        let mut set = Self::load(dir);
        set.alarms
            .extend(old.iter().filter(|k| !is_quiet(k)).cloned());
        set.pinned.extend(old);
        set.clamp();
        match set.save(dir).and_then(|_| std::fs::remove_file(&file)) {
            Ok(()) => tracing::info!("the linked sources are now watched sources"),
            Err(e) => tracing::warn!("{}: {e}", file.display()),
        }
    }

    /// Les valeurs dans leurs bornes.
    pub(crate) fn clamp(&mut self) {
        self.editors.retain(|g| !g.trim().is_empty());
        let mut seen = std::collections::HashSet::new();
        self.pinned
            .retain(|k| !k.trim().is_empty() && seen.insert(k.clone()));
        self.pinned.truncate(1000);
        let mut seen = std::collections::HashSet::new();
        self.alarms
            .retain(|k| !k.trim().is_empty() && seen.insert(k.clone()));
        self.alarms.truncate(64);
        self.silence_s = self.silence_s.clamp(1, 600);
        self.frozen_s = self.frozen_s.clamp(1, 600);
        self.black_s = self.black_s.clamp(1, 600);
        self.lipsync_ms = self.lipsync_ms.clamp(5, 500);
        if !["r128", "a85"].contains(&self.loudness.as_str()) {
            self.loudness = "r128".into();
        }
        self.dim_db = self.dim_db.clamp(-40, -6);
        self.caps.clamp(caps::catalog());
    }

    /// La cible de sonie et sa tolérance (LUFS, LU).
    pub fn loudness_target(&self) -> (f64, f64) {
        if self.loudness == "a85" {
            (-24.0, 2.0)
        } else {
            (-23.0, 1.0)
        }
    }

    pub(crate) fn save(&self, dir: &Path) -> std::io::Result<()> {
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
    /// La vue instrument en LIVE : mesures par flux et par chemin, captures.
    pub instruments: instrument::Instruments,
    /// Le générateur : la mire numérotée et son retour.
    pub generator: generator::Generator,
    /// Les réglages en mémoire (lus chaque seconde par l'analyse).
    settings: std::sync::RwLock<Settings>,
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

    /// Les réglages en cours.
    pub fn settings(&self) -> Settings {
        self.settings.read().unwrap().clone()
    }

    /// Garde de nouveaux réglages (bornés, enregistrés).
    pub fn set_settings(&self, mut v: Settings) -> std::io::Result<Settings> {
        v.clamp();
        v.save(&self.data_dir)?;
        *self.settings.write().unwrap() = v.clone();
        Ok(v)
    }

    /// Change une partie des réglages (relus, changés, bornés, enregistrés d'un coup) : rien de ce
    /// qu'un autre change en même temps n'est perdu.
    pub fn update_settings(&self, f: impl FnOnce(&mut Settings)) -> std::io::Result<Settings> {
        let mut cur = self.settings.write().unwrap();
        let mut v = cur.clone();
        f(&mut v);
        v.clamp();
        v.save(&self.data_dir)?;
        *cur = v.clone();
        Ok(v)
    }

    /// Changer les générateurs, les sources suivies et les réglages : les administrateurs des serveurs et les groupes
    /// réglés.
    pub fn can_edit(&self, u: &User) -> bool {
        // Avec le Core (il dit l'accès à l'appli, pas de droits à l'intérieur) : ses
        // administrateurs.
        if u.rights.is_some() {
            return u.admin;
        }
        u.admin || {
            let s = self.settings();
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
async fn me(State(s): State<Arc<App>>, headers: axum::http::HeaderMap, me: User) -> Json<Value> {
    let can = s.can_edit(&me);
    // The server's time zone (the Core's) and its clock: the top bar shows its time.
    let s2 = s.clone();
    let tz = blocking(move || {
        s2.core
            .shared()
            .ok()
            .and_then(|v| v["clock"]["timezone"].as_str().map(str::to_string))
    })
    .await
    .ok()
    .flatten();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Json(json!({
        "user": me,
        "canEdit": can,
        // Le générateur, d'après les accès du poste : le lancer, choisir son retour.
        "generator": { "run": can && me.drives(generator::CHANNEL), "source": can && me.takes(generator::RETURN) },
        "version": env!("CARGO_PKG_VERSION"),
        "server": std::env::var("STRATA_SERVER_NAME").unwrap_or_default(),
        "mxl": s.mxl().is_some(),
        // La source DEMO (celle de la maquette) : seulement pour les tests (STRATA_PROBE_DEMO=1).
        "demo": std::env::var("STRATA_PROBE_DEMO").is_ok_and(|v| v == "1"),
        "timezone": tz,
        "now": now,
        // Le Core, vu du navigateur : les réglages de Probe y sont.
        "cockpit": headers.get("x-strata-cockpit").and_then(|v| v.to_str().ok()),
    }))
}

async fn settings(State(s): State<Arc<App>>, _me: User) -> Json<Settings> {
    Json(s.settings())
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
    v.clamp();
    v.save(&s.data_dir)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    *s.settings.write().unwrap() = v.clone();
    Ok(Json(v))
}

/// Les groupes du Core (pour choisir ceux qui changent les générateurs) ; vide avec un Core qui
/// ne les donne pas encore.
async fn groups(State(s): State<Arc<App>>, _me: User) -> Json<Value> {
    let v = blocking(move || s.core.send_get("/api/people/shared").ok())
        .await
        .ok()
        .flatten();
    Json(json!({ "groups": v.map(|v| v["groups"].clone()).unwrap_or_else(|| json!([])) }))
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
    Settings::migrate(&data_dir);
    let core = core::Core::new(&core_url);
    let app = Arc::new(App {
        app_id,
        data_dir: data_dir.clone(),
        core,
        analyzer: analyze::Analyzer::default(),
        instruments: instrument::Instruments::new(&data_dir),
        generator: generator::Generator::default(),
        settings: std::sync::RwLock::new(Settings::load(&data_dir)),
        mxl: OnceLock::new(),
        failed: Mutex::new(None),
    });
    tracing::info!(
        "Strata Probe {} on {bind}, Core {core_url}",
        env!("CARGO_PKG_VERSION")
    );
    // Les alarmes des sources suivies, au Core.
    {
        let a = app.clone();
        std::thread::spawn(move || {
            let (mut sent, mut ours) = (std::collections::HashMap::new(), Vec::new());
            loop {
                std::thread::sleep(Duration::from_secs(5));
                analyze::alert_round(&a, &mut sent, &mut ours);
            }
        });
    }
    // Les sorties du générateur, reliées dans le Routage du Core.
    {
        let a = app.clone();
        std::thread::spawn(move || loop {
            a.generator.follow(&a);
            std::thread::sleep(Duration::from_secs(3));
        });
    }
    let router = Router::new()
        .route("/strata/access", get(access))
        .route("/api/me", get(me))
        .route("/api/settings", get(settings).put(save_settings))
        .merge(strata::routes())
        .route("/api/groups", get(groups))
        .merge(analyze::routes())
        .merge(instrument::routes())
        .merge(generator::routes())
        .merge(caps::api::routes())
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
    app.generator.stop();
    app.analyzer.stop_all();
    app.instruments.stop_all();
    tracing::info!("Strata Probe stopped");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_older_installation_keeps_its_watched_sources() {
        let dir = std::env::temp_dir().join(format!("probe-migrate-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("settings.json"),
            r#"{"pinned": ["b"], "quiet": ["c"], "blackS": 9}"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("inputs.json"),
            r#"[{"id":"1","source":"a"},{"id":"2","source":"b"},{"id":"3","source":"c"},{"id":"4","source":""}]"#,
        )
        .unwrap();
        Settings::migrate(&dir);
        let s = Settings::load(&dir);
        assert_eq!(s.alarms, ["a", "b"]);
        assert_eq!(s.pinned, ["b", "a", "c"]);
        assert_eq!(s.black_s, 9);
        assert!(!dir.join("inputs.json").exists());
        Settings::migrate(&dir);
        assert_eq!(Settings::load(&dir), s, "once");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn pins_bounded() {
        let mut s = Settings {
            pinned: vec!["a".into(), "b".into(), "a".into(), " ".into()],
            alarms: vec!["b".into(), "c".into()],
            ..Settings::default()
        };
        s.clamp();
        assert_eq!(s.pinned, ["a", "b"]);
        assert_eq!(s.alarms, ["b", "c"], "any source can be watched");
    }
}
