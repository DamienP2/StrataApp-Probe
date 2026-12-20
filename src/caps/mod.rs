//! Le catalogue de capacités (catalog/vb440.catalog.json) : profils documentaires, options,
//! opérations et limites. Même source que l'interface (web/src/probe/caps) ; même logique
//! d'évaluation, vérifiée sur les mêmes fixtures (catalog/fixtures).
pub mod anc;
pub mod api;
pub mod budget;
pub mod evaluate;
pub mod generator;
pub mod mix;
pub mod rational;
pub mod reserve;
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

/// Le catalogue, tel qu'il est versionné dans le dépôt.
pub const CATALOG_JSON: &str = include_str!("../../catalog/vb440.catalog.json");

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Source {
    pub doc: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub proof: Proof,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct RuleSource {
    pub doc: String,
    #[serde(rename = "ref")]
    pub reference: String,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Proof {
    Documented,
    ToConfirm,
    Experimental,
    OnRequest,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    Detection,
    Analysis,
    Decode,
    Preview,
    Listen,
    AudioMeasure,
    Mix,
    Render,
    Generate,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Media {
    Video,
    Audio,
    Anc,
    Any,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Scan {
    Progressive,
    Interlaced,
    Psf,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RateUnit {
    Frames,
    Fields,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DocumentInfo {
    pub kind: String,
    pub title: String,
    pub url: Option<String>,
    pub date: String,
    pub retrieved: Option<String>,
    pub version: Option<String>,
    pub pages: Option<u32>,
    pub sha256: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProfileLimits {
    pub data_interfaces: u32,
    pub link_speeds_gbps: Vec<u32>,
    pub jpegxs_redundant_pair_counts_as: u32,
    pub generator_redundant_legs: Option<u32>,
    pub generator_audio_senders: Option<u32>,
    pub max_path_differential_ms: Option<u32>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub label: String,
    pub date: String,
    pub document: String,
    pub default: bool,
    pub limits: ProfileLimits,
    pub limit_sources: BTreeMap<String, Source>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Grants {
    pub path_analysis_gbps: Option<u32>,
    pub total_analysis_gbps: Option<u32>,
    pub iv_users: Option<u32>,
    pub jpegxs_flows: Option<u32>,
    pub generators: Option<u32>,
    pub generator_video: Option<u32>,
    pub generator_audio: Option<u32>,
    pub generator_anc: Option<u32>,
    pub generator_streams: Option<u32>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct Configurable {
    pub key: String,
    pub min: u32,
    pub max: u32,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct OptionDef {
    pub id: String,
    pub label: String,
    pub base: bool,
    pub grants: Grants,
    pub configurable: Option<Configurable>,
    pub source: Source,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct Transport {
    pub id: String,
    pub label: String,
    pub role: String,
    pub media: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct IpmxPart {
    pub part: u32,
    pub id: String,
    pub scope: String,
    pub reference_version: String,
    pub depends_on: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct RateEntry {
    pub rate: String,
    pub labels: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct Raster {
    pub id: String,
    pub label: String,
    pub width: u32,
    pub height: u32,
    pub alt: Vec<[u32; 2]>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct Colour {
    pub primaries: Vec<String>,
    pub transfers: Vec<String>,
    pub source: Source,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct MixEntry {
    pub from: String,
    pub to: String,
    pub matrix: Option<BTreeMap<String, BTreeMap<String, f64>>>,
    pub passthrough: Option<bool>,
    pub via: Option<String>,
    pub sources: BTreeMap<String, Source>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct VideoFormat {
    pub raster: String,
    pub scan: Scan,
    pub rates: Vec<String>,
    pub unit: RateUnit,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Envelope {
    pub max_width: u32,
    pub max_height: u32,
    pub max_rate: Option<String>,
    pub rotatable: bool,
    pub proof: Proof,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct VideoRule {
    pub codecs: Option<Vec<String>>,
    pub sampling: Option<Vec<String>>,
    pub bit_depths: Option<Vec<u32>>,
    pub formats: Option<Vec<VideoFormat>>,
    pub envelopes: Option<Vec<Envelope>>,
    pub max_pixel_rate: Option<u64>,
    pub transfers: Option<Vec<String>>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct ChannelRange {
    pub min: u32,
    pub max: u32,
    pub step: u32,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ChannelsByRate {
    pub sample_rate: u32,
    pub max: u32,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AudioRule {
    pub codecs: Option<Vec<String>>,
    pub bit_depths: Option<Vec<u32>>,
    pub sample_rates: Option<Vec<u32>>,
    pub non_standard_rates: Option<Vec<u32>>,
    pub representation: Option<String>,
    pub channels: Option<ChannelRange>,
    pub channels_by_rate: Option<Vec<ChannelsByRate>>,
    pub layouts: Option<Vec<String>>,
    pub signalled_by: Option<Vec<String>>,
    pub targets: Option<Vec<String>>,
    pub require_channel_status: Option<bool>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AncRule {
    pub standards: Vec<String>,
    pub timecode_sources: Option<Vec<String>>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Rule {
    pub id: String,
    pub profile: String,
    pub operation: Operation,
    pub media: Media,
    pub transports: Vec<String>,
    pub option: Option<String>,
    pub depends_on: Option<Vec<Operation>>,
    pub requires: Option<Vec<String>>,
    pub redundancy: Option<Vec<String>>,
    pub format_agnostic: Option<bool>,
    pub closed: Option<Vec<String>>,
    pub unconfirmed: Option<Vec<String>>,
    pub video: Option<VideoRule>,
    pub audio: Option<AudioRule>,
    pub anc: Option<AncRule>,
    pub proof: Proof,
    pub source: RuleSource,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct AncProfile {
    pub transports: Vec<String>,
    pub doc: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub proof: Proof,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AncDecoderDef {
    pub id: String,
    pub family: String,
    pub standards: Vec<String>,
    pub kind: String,
    pub did: Option<u8>,
    pub sdid: Option<u8>,
    pub type1_dids: Option<Vec<u8>>,
    pub min_udw: Option<usize>,
    pub scope: String,
    pub profiles: BTreeMap<String, AncProfile>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct St337Type {
    #[serde(rename = "type")]
    pub data_type: u8,
    pub name: String,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Catalog {
    #[serde(rename = "$schema")]
    pub schema: Option<String>,
    pub id: String,
    pub catalog_version: String,
    pub updated: String,
    pub documents: BTreeMap<String, DocumentInfo>,
    pub profiles: Vec<Profile>,
    pub options: Vec<OptionDef>,
    pub transports: Vec<Transport>,
    pub ipmx_parts: Vec<IpmxPart>,
    pub rate_sets: BTreeMap<String, Vec<RateEntry>>,
    pub rasters: Vec<Raster>,
    pub colour: BTreeMap<String, Colour>,
    pub layouts: BTreeMap<String, Vec<String>>,
    pub audio_mix: Vec<MixEntry>,
    pub rules: Vec<Rule>,
    pub anc_decoders: Vec<AncDecoderDef>,
    #[serde(rename = "st337DataTypes")]
    pub st337_data_types: Vec<St337Type>,
}

impl Catalog {
    pub fn parse(text: &str) -> Result<Catalog, String> {
        let c: Catalog = serde_json::from_str(text).map_err(|e| format!("catalog: {e}"))?;
        let errors = c.check();
        if errors.is_empty() {
            Ok(c)
        } else {
            Err(format!("catalog is inconsistent: {}", errors.join("; ")))
        }
    }

    /// Contrôles de cohérence (identifiants uniques, renvois résolus) : les mêmes que
    /// `checkCatalog` côté interface.
    pub fn check(&self) -> Vec<String> {
        let mut errors = Vec::new();
        let profiles: HashSet<&str> = self.profiles.iter().map(|p| p.id.as_str()).collect();
        let options: HashSet<&str> = self.options.iter().map(|o| o.id.as_str()).collect();
        let transports: HashSet<&str> = self.transports.iter().map(|t| t.id.as_str()).collect();
        let rasters: HashSet<&str> = self.rasters.iter().map(|r| r.id.as_str()).collect();
        let mut dup = |what: &str, ids: Vec<&str>| {
            let mut seen = HashSet::new();
            for id in ids {
                if !seen.insert(id) {
                    errors.push(format!("duplicate {what} {id}"));
                }
            }
        };
        dup(
            "profile",
            self.profiles.iter().map(|p| p.id.as_str()).collect(),
        );
        dup(
            "option",
            self.options.iter().map(|o| o.id.as_str()).collect(),
        );
        dup("rule", self.rules.iter().map(|r| r.id.as_str()).collect());
        dup(
            "anc decoder",
            self.anc_decoders.iter().map(|d| d.id.as_str()).collect(),
        );
        if self.profiles.iter().filter(|p| p.default).count() != 1 {
            errors.push("exactly one default profile".into());
        }
        if self.options.iter().filter(|o| o.base).count() != 1 {
            errors.push("exactly one base option".into());
        }
        for set in self.rate_sets.values() {
            for e in set {
                if rational::parse_rate(&e.rate, &BTreeMap::new()).is_none() {
                    errors.push(format!("bad rate {}", e.rate));
                }
            }
        }
        for r in &self.rules {
            if !profiles.contains(r.profile.as_str()) {
                errors.push(format!("{}: unknown profile", r.id));
            }
            if let Some(o) = &r.option {
                if !options.contains(o.as_str()) {
                    errors.push(format!("{}: unknown option {o}", r.id));
                }
            }
            for t in &r.transports {
                if !transports.contains(t.as_str()) {
                    errors.push(format!("{}: unknown transport {t}", r.id));
                }
            }
            if let Some(v) = &r.video {
                for f in v.formats.iter().flatten() {
                    if !rasters.contains(f.raster.as_str()) {
                        errors.push(format!("{}: unknown raster {}", r.id, f.raster));
                    }
                    if rational::expand_rates(&f.rates, &self.rate_sets).is_none() {
                        errors.push(format!("{}: bad rates", r.id));
                    }
                }
                for e in v.envelopes.iter().flatten() {
                    if let Some(m) = &e.max_rate {
                        if rational::parse_rate(m, &BTreeMap::new()).is_none() {
                            errors.push(format!("{}: bad maxRate", r.id));
                        }
                    }
                }
            }
            let prefix = if r.profile == "TECH_SPECS" {
                "TS."
            } else {
                "FW."
            };
            if !r.id.starts_with(prefix) {
                errors.push(format!("{}: id must start with {prefix}", r.id));
            }
        }
        for m in &self.audio_mix {
            let kinds = [
                m.matrix.is_some(),
                m.passthrough == Some(true),
                m.via.is_some(),
            ]
            .iter()
            .filter(|x| **x)
            .count();
            if kinds != 1 {
                errors.push(format!("mix {}->{}: exactly one kind", m.from, m.to));
            }
            if !self.layouts.contains_key(&m.from) || !self.layouts.contains_key(&m.to) {
                errors.push(format!("mix {}->{}: unknown layout", m.from, m.to));
            }
        }
        for d in &self.anc_decoders {
            for (p, x) in &d.profiles {
                if !profiles.contains(p.as_str()) {
                    errors.push(format!("anc {}: unknown profile {p}", d.id));
                }
                for t in &x.transports {
                    if !transports.contains(t.as_str()) {
                        errors.push(format!("anc {}: unknown transport {t}", d.id));
                    }
                }
            }
        }
        errors
    }

    pub fn profile(&self, id: &str) -> Option<&Profile> {
        self.profiles.iter().find(|p| p.id == id)
    }

    pub fn default_profile(&self) -> CapabilityProfile {
        CapabilityProfile {
            document: self
                .profiles
                .iter()
                .find(|p| p.default)
                .map(|p| p.id.clone())
                .unwrap_or_default(),
            options: Vec::new(),
            iv_users: None,
        }
    }

    /// Options effectives : la base, plus celles du profil (et déclarées par le backend LIVE).
    pub fn effective_options(
        &self,
        profile: &CapabilityProfile,
        declared: Option<&[String]>,
    ) -> Vec<String> {
        let mut out = Vec::new();
        for o in &self.options {
            if o.base
                || (profile.options.contains(&o.id) && declared.is_none_or(|d| d.contains(&o.id)))
            {
                out.push(o.id.clone());
            }
        }
        out
    }

    /// Les limites d'un profil : le maximum de ce qu'accordent la base et les options actives.
    pub fn limits(&self, profile: &CapabilityProfile, declared: Option<&[String]>) -> Limits {
        let opts = self.effective_options(profile, declared);
        let mut l = Limits::default();
        for o in self.options.iter().filter(|o| opts.contains(&o.id)) {
            let g = &o.grants;
            let up = |slot: &mut u32, v: Option<u32>| {
                if let Some(v) = v {
                    *slot = (*slot).max(v);
                }
            };
            up(&mut l.path_analysis_gbps, g.path_analysis_gbps);
            up(&mut l.total_analysis_gbps, g.total_analysis_gbps);
            let iv = match (&o.configurable, profile.iv_users, g.iv_users) {
                (Some(c), Some(n), Some(_)) if c.key == "ivUsers" => Some(n.clamp(c.min, c.max)),
                (_, _, v) => v,
            };
            up(&mut l.iv_users, iv);
            up(&mut l.jpegxs_flows, g.jpegxs_flows);
            up(&mut l.generators, g.generators);
            up(&mut l.generator_video, g.generator_video);
            up(&mut l.generator_audio, g.generator_audio);
            up(&mut l.generator_anc, g.generator_anc);
            up(&mut l.generator_streams, g.generator_streams);
        }
        if let Some(p) = self.profile(&profile.document) {
            l.link_speeds_gbps = p.limits.link_speeds_gbps.clone();
            l.data_interfaces = p.limits.data_interfaces;
            l.jpegxs_redundant_pair_counts_as = p.limits.jpegxs_redundant_pair_counts_as;
            l.generator_redundant_legs = p.limits.generator_redundant_legs;
            l.generator_audio_senders = p.limits.generator_audio_senders;
        }
        l
    }
}

/// Le catalogue chargé et vérifié une fois (une erreur ici est une erreur de construction : les
/// tests la rattrapent).
pub fn catalog() -> &'static Catalog {
    static C: OnceLock<Catalog> = OnceLock::new();
    C.get_or_init(|| Catalog::parse(CATALOG_JSON).expect("catalog/vb440.catalog.json"))
}

/// Le profil de capacités actif : le document de référence et les options activées.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityProfile {
    pub document: String,
    #[serde(default)]
    pub options: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iv_users: Option<u32>,
}

impl Default for CapabilityProfile {
    fn default() -> Self {
        catalog().default_profile()
    }
}

impl CapabilityProfile {
    /// Borné au catalogue : document connu, options connues (hors base), sessions 3 à 8.
    pub fn clamp(&mut self, c: &Catalog) {
        if c.profile(&self.document).is_none() {
            self.document = c.default_profile().document;
        }
        let mut seen = HashSet::new();
        self.options
            .retain(|o| c.options.iter().any(|x| &x.id == o && !x.base) && seen.insert(o.clone()));
        if let Some(n) = self.iv_users {
            self.iv_users = Some(n.clamp(3, 8));
        }
    }
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub path_analysis_gbps: u32,
    pub total_analysis_gbps: u32,
    pub iv_users: u32,
    pub jpegxs_flows: u32,
    pub generators: u32,
    pub generator_video: u32,
    pub generator_audio: u32,
    pub generator_anc: u32,
    pub generator_streams: u32,
    pub link_speeds_gbps: Vec<u32>,
    pub data_interfaces: u32,
    pub jpegxs_redundant_pair_counts_as: u32,
    pub generator_redundant_legs: Option<u32>,
    pub generator_audio_senders: Option<u32>,
}

/// Ce que déclare la source de données.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Runtime {
    pub provenance: Provenance,
    pub connected: bool,
    pub fresh: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub features: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub implemented: Option<Vec<Implemented>>,
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Implemented {
    pub operation: Operation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transports: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codecs: Option<Vec<String>>,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum Provenance {
    Live,
    Replay,
    Demo,
    None,
}

/// Un motif : code stable (le même en TypeScript), gravité, champ et détail éventuels.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Reason {
    pub code: String,
    pub severity: Severity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Block,
    Warn,
    Info,
}

impl Reason {
    pub fn new(code: &str, severity: Severity) -> Reason {
        Reason {
            code: code.into(),
            severity,
            field: None,
            detail: None,
        }
    }
    pub fn field(mut self, f: &str) -> Reason {
        self.field = Some(f.into());
        self
    }
    pub fn detail(mut self, d: impl Into<String>) -> Reason {
        self.detail = Some(d.into());
        self
    }
}

/// Statut documentaire et statut effectif. L'ordre de déclaration n'a pas de sens : voir
/// `evaluate::doc_rank`.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Admissible,
    ToConfirm,
    OutOfProfile,
    Undocumented,
    OptionMissing,
    HardwareMissing,
    NotImplemented,
}
