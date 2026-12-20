//! Validation des paramètres d'émission du générateur avant tout démarrage : chaque essence passe
//! par `evaluate_capability` (opération generate), puis les quotas de l'option. Prévisualisation
//! locale par défaut (`emit` = false). Même logique que generator.ts.
use super::evaluate::{
    evaluate_capability, AncRequest, AudioRequest, CapabilityRequest, CapabilityResult,
    VideoRequest,
};
use super::{
    CapabilityProfile, Catalog, Media, Operation, Provenance, Reason, Runtime, Severity, Status,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct EssenceSpec {
    #[serde(default)]
    pub transport: String,
    pub media: Option<Media>,
    pub video: Option<VideoRequest>,
    pub audio: Option<AudioRequest>,
    pub anc: Option<AncRequest>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct GeneratorSpec {
    pub id: String,
    #[serde(default)]
    pub redundant: Option<bool>,
    #[serde(default)]
    pub essences: Vec<EssenceSpec>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct GeneratorPlan {
    #[serde(default)]
    pub generators: Vec<GeneratorSpec>,
    #[serde(default)]
    pub emit: Option<bool>,
    #[serde(default)]
    pub accept_unconfirmed: Option<bool>,
}

#[derive(Serialize, Clone, Debug)]
pub struct EssenceCheck {
    pub generator: String,
    pub index: usize,
    pub media: String,
    pub result: CapabilityResult,
}

#[derive(Serialize, Clone, Debug)]
pub struct Quota {
    pub key: String,
    pub used: u32,
    pub limit: u32,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GeneratorCheck {
    pub params_ok: bool,
    pub emit_ok: bool,
    pub emit: bool,
    pub essences: Vec<EssenceCheck>,
    pub quota: Vec<Quota>,
    pub reasons: Vec<Reason>,
    pub demand: BTreeMap<String, i64>,
}

pub fn validate_generator(
    plan: &GeneratorPlan,
    profile: &CapabilityProfile,
    runtime: &Runtime,
    c: &Catalog,
) -> Result<GeneratorCheck, String> {
    let declared = if runtime.provenance == Provenance::Live {
        runtime.options.as_deref()
    } else {
        None
    };
    let lim = c.limits(profile, declared);
    let mut reasons = Vec::new();
    let mut essences = Vec::new();
    let (mut video, mut audio, mut anc) = (0u32, 0u32, 0u32);
    let mut ids = HashSet::new();
    for g in &plan.generators {
        if !ids.insert(g.id.clone()) {
            reasons.push(Reason::new("duplicate_generator", Severity::Block).field(&g.id));
        }
        if g.essences.is_empty() {
            reasons.push(Reason::new("empty_generator", Severity::Block).field(&g.id));
        }
        for (index, e) in g.essences.iter().enumerate() {
            let q = CapabilityRequest {
                operation: Operation::Generate,
                transport: e.transport.clone(),
                media: e.media,
                redundant: Some(g.redundant == Some(true)),
                video: e.video.clone(),
                audio: e.audio.clone(),
                anc: e.anc.clone(),
                mix: None,
            };
            let media = q.media.unwrap_or(if q.video.is_some() {
                Media::Video
            } else if q.audio.is_some() {
                Media::Audio
            } else if q.anc.is_some() {
                Media::Anc
            } else {
                Media::Any
            });
            match media {
                Media::Video => video += 1,
                Media::Audio => audio += 1,
                Media::Anc => anc += 1,
                Media::Any => {}
            }
            let name = serde_json::to_value(media)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            essences.push(EssenceCheck {
                generator: g.id.clone(),
                index,
                media: name,
                result: evaluate_capability(&q, profile, runtime, c)?,
            });
        }
    }
    let legs = plan
        .generators
        .iter()
        .filter(|g| g.redundant == Some(true))
        .count() as u32;
    let mut quota = vec![
        Quota {
            key: "generators".into(),
            used: plan.generators.len() as u32,
            limit: lim.generators,
        },
        Quota {
            key: "generator_video".into(),
            used: video,
            limit: lim.generator_video,
        },
        Quota {
            key: "generator_audio".into(),
            used: audio,
            limit: lim.generator_audio,
        },
        Quota {
            key: "generator_anc".into(),
            used: anc,
            limit: lim.generator_anc,
        },
        Quota {
            key: "generator_streams".into(),
            used: video + audio + anc,
            limit: lim.generator_streams,
        },
    ];
    if let Some(l) = lim.generator_redundant_legs {
        quota.push(Quota {
            key: "generator_legs".into(),
            used: legs,
            limit: l,
        });
    }
    for q in &quota {
        if q.used > q.limit {
            let code = if q.limit == 0 {
                "option_missing"
            } else {
                "quota_exceeded"
            };
            reasons.push(
                Reason::new(code, Severity::Block)
                    .field(&q.key)
                    .detail(format!("{}/{}", q.used, q.limit)),
            );
        }
    }
    let accept = plan.accept_unconfirmed == Some(true);
    let doc_ok = |r: &CapabilityResult| {
        r.documentary == Status::Admissible || (accept && r.documentary == Status::ToConfirm)
    };
    let params_blocked = essences
        .iter()
        .any(|e| !doc_ok(&e.result) || e.result.status == Status::OptionMissing);
    let params_ok = !params_blocked
        && !reasons.iter().any(|r| r.severity == Severity::Block)
        && !plan.generators.is_empty();
    for e in &essences {
        if !doc_ok(&e.result) {
            let status = serde_json::to_value(e.result.status)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            reasons.push(
                Reason::new("essence_refused", Severity::Block)
                    .field(&format!("{}#{}", e.generator, e.index))
                    .detail(status),
            );
        }
    }
    let emit_ok = params_ok
        && essences.iter().all(|e| {
            e.result.status == Status::Admissible
                || (accept && e.result.status == Status::ToConfirm)
        })
        && runtime.provenance == Provenance::Live
        && runtime.connected
        && runtime.fresh;
    let emit = plan.emit == Some(true);
    if emit && !emit_ok {
        reasons.push(Reason::new("emit_refused", Severity::Block));
    }
    let demand = quota
        .iter()
        .map(|q| (q.key.clone(), q.used as i64))
        .collect();
    Ok(GeneratorCheck {
        params_ok,
        emit_ok,
        emit,
        essences,
        quota,
        reasons,
        demand,
    })
}
