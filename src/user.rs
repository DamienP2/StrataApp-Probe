//! Qui fait la requête : le Core l'a vérifié et le dit par ses en-têtes (`X-Strata-*`) ; Probe
//! n'a ni page de connexion ni comptes. Sans ces en-têtes (Probe lancé à part, en développement
//! avec `STRATA_PROBE_DEV=1`), un administrateur local.
use axum::{extract::FromRequestParts, http::request::Parts, http::StatusCode};
use serde::Serialize;

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: String,
    /// Le nom d'utilisateur.
    pub name: String,
    /// Le nom affiché.
    pub display: String,
    /// Administrateur des serveurs.
    pub admin: bool,
    pub groups: Vec<String>,
    pub lang: String,
    pub theme: String,
    /// Ses droits dans Probe, donnés par le Core (`X-Strata-Rights`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rights: Option<Vec<String>>,
    /// Les entrées et les canaux que son poste peut prendre et commander (`X-Strata-Station-*`,
    /// Core › Postes) ; None : tout.
    #[serde(skip)]
    pub inputs: Option<Vec<String>>,
    #[serde(skip)]
    pub outputs: Option<Vec<String>>,
}

/// Un en-tête encodé en pourcentage.
fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Les droits de Probe (`[[rights]]` de la fiche), vérifiés ici geste par geste.
pub const LISTEN: &str = "probe.listen";
pub const RESET: &str = "probe.reset";
pub const PINS: &str = "probe.pins";
pub const CAPTURE: &str = "probe.capture";
pub const CAPTURE_FILE: &str = "probe.capture.file";
pub const CAPTURE_DELETE: &str = "probe.capture.delete";
pub const GENERATOR: &str = "probe.generator";

impl User {
    /// A-t-il ce droit ? Donné par le Core à ses groupes ; un administrateur les a tous.
    pub fn can(&self, right: &str) -> bool {
        self.admin
            || self
                .rights
                .as_ref()
                .is_some_and(|l| l.iter().any(|x| x == right))
    }

    /// Refuse le geste sans ce droit.
    pub fn need(&self, right: &str) -> Result<(), (StatusCode, String)> {
        if self.can(right) {
            Ok(())
        } else {
            Err((StatusCode::FORBIDDEN, "not allowed".into()))
        }
    }

    /// Son poste a-t-il accès à cette entrée ?
    pub fn takes(&self, input: &str) -> bool {
        self.inputs
            .as_ref()
            .is_none_or(|l| l.iter().any(|x| x == input))
    }

    /// Son poste a-t-il accès à ce canal ?
    pub fn drives(&self, output: &str) -> bool {
        self.outputs
            .as_ref()
            .is_none_or(|l| l.iter().any(|x| x == output))
    }

    pub fn from_headers(h: &axum::http::HeaderMap) -> Option<User> {
        let get = |k: &str| h.get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
        let id = get("x-strata-user-id")?;
        let list = |k: &str| -> Option<Vec<String>> {
            get(k).filter(|v| v.trim() != "*").map(|v| {
                v.split(',')
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(decode)
                    .collect()
            })
        };
        Some(User {
            id,
            name: decode(&get("x-strata-user").unwrap_or_default()),
            display: decode(&get("x-strata-user-name").unwrap_or_default()),
            admin: get("x-strata-admin").as_deref() == Some("1"),
            groups: get("x-strata-groups")
                .unwrap_or_default()
                .split(',')
                .filter(|g| !g.is_empty())
                .map(str::to_string)
                .collect(),
            lang: get("x-strata-lang").unwrap_or_default(),
            theme: get("x-strata-theme").unwrap_or_default(),
            rights: get("x-strata-rights").map(|v| {
                v.split(',')
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(str::to_string)
                    .collect()
            }),
            inputs: list("x-strata-station-inputs"),
            outputs: list("x-strata-station-outputs"),
        })
    }

    fn dev() -> User {
        User {
            id: "dev".into(),
            name: "dev".into(),
            display: "Développement".into(),
            admin: true,
            ..User::default()
        }
    }
}

impl<S: Send + Sync> FromRequestParts<S> for User {
    type Rejection = (StatusCode, String);

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        if let Some(u) = User::from_headers(&parts.headers) {
            return Ok(u);
        }
        if std::env::var("STRATA_PROBE_DEV").is_ok_and(|v| v == "1") {
            return Ok(User::dev());
        }
        Err((
            StatusCode::UNAUTHORIZED,
            "open Probe from Strata Core".into(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headers() {
        let mut h = axum::http::HeaderMap::new();
        assert!(User::from_headers(&h).is_none());
        h.insert("x-strata-user-id", "u1".parse().unwrap());
        h.insert("x-strata-user-name", "Ann%20L%C3%A9vy".parse().unwrap());
        h.insert("x-strata-admin", "1".parse().unwrap());
        h.insert("x-strata-groups", "g1,g2".parse().unwrap());
        let u = User::from_headers(&h).unwrap();
        assert_eq!(
            (u.display.as_str(), u.admin, u.groups.len()),
            ("Ann Lévy", true, 2)
        );
        assert_eq!(decode("100%"), "100%");
    }

    #[test]
    fn rights() {
        let all = [
            LISTEN,
            RESET,
            PINS,
            CAPTURE,
            CAPTURE_FILE,
            CAPTURE_DELETE,
            GENERATOR,
        ];
        // Ceux de la fiche, ni plus ni moins.
        let ids: Vec<&str> = include_str!("../strata-app.toml")
            .split("[[rights]]")
            .skip(1)
            .filter_map(|b| b.split("id = \"").nth(1)?.split('"').next())
            .collect();
        assert_eq!(ids, all);
        let mut h = axum::http::HeaderMap::new();
        h.insert("x-strata-user-id", "u1".parse().unwrap());
        let none = User::from_headers(&h).unwrap();
        assert!(!all.iter().any(|r| none.can(r)));
        h.insert(
            "x-strata-rights",
            "probe.listen,probe.capture".parse().unwrap(),
        );
        let u = User::from_headers(&h).unwrap();
        assert!(u.can(LISTEN) && u.need(CAPTURE).is_ok());
        assert_eq!(u.need(CAPTURE_DELETE).unwrap_err().0, StatusCode::FORBIDDEN);
        h.insert("x-strata-admin", "1".parse().unwrap());
        let admin = User::from_headers(&h).unwrap();
        assert!(all.iter().all(|r| admin.can(r)));
    }
}
