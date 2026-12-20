//! `evaluate_capability` : statut documentaire (le catalogue), puis disponibilité effective
//! (options, matériel, implémentation, provenance des données). Même logique que
//! web/src/probe/caps/evaluate.ts, vérifiée sur catalog/fixtures/evaluate.json.
use super::rational::{expand_rates, frame_rate, parse_rate, Rational};
use super::{
    CapabilityProfile, Catalog, Media, Operation, Proof, Provenance, RateUnit, Reason, Rule,
    Runtime, Scan, Severity, Status,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct VideoRequest {
    pub codec: Option<String>,
    pub width: i64,
    pub height: i64,
    pub scan: Option<Scan>,
    pub rate: String,
    pub rate_unit: Option<RateUnit>,
    pub sampling: Option<String>,
    pub bit_depth: Option<u32>,
    pub primaries: Option<String>,
    pub transfer: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AudioRequest {
    pub codec: Option<String>,
    pub bit_depth: Option<u32>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u32>,
    pub layout: Option<String>,
    pub representation: Option<String>,
    pub signalled_by: Option<String>,
    pub target: Option<String>,
    pub channel_status_valid: Option<bool>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AncRequest {
    pub standard: String,
    pub sd: Option<bool>,
    pub timecode_source: Option<String>,
    pub time_zone: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct MixRequest {
    pub from: String,
    pub to: String,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityRequest {
    pub operation: Operation,
    #[serde(default)]
    pub transport: String,
    pub media: Option<Media>,
    #[serde(default)]
    pub redundant: Option<bool>,
    pub video: Option<VideoRequest>,
    pub audio: Option<AudioRequest>,
    pub anc: Option<AncRequest>,
    pub mix: Option<MixRequest>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Evidence {
    pub rule: String,
    pub profile: String,
    pub doc: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub proof: Proof,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Availability {
    Live,
    Replay,
    Demo,
    Stale,
    Offline,
    Unavailable,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityResult {
    pub status: Status,
    pub documentary: Status,
    pub availability: Availability,
    pub live: bool,
    pub observe_only: bool,
    pub reasons: Vec<Reason>,
    pub evidence: Vec<Evidence>,
}

pub(crate) fn doc_rank(s: Status) -> u8 {
    match s {
        Status::Admissible => 0,
        Status::ToConfirm => 1,
        Status::OutOfProfile => 2,
        _ => 3,
    }
}

fn worse(a: Status, b: Status) -> Status {
    if doc_rank(a) >= doc_rank(b) {
        a
    } else {
        b
    }
}

fn proof_status(p: Proof, reasons: &mut Vec<Reason>) -> Status {
    match p {
        Proof::Documented => Status::Admissible,
        Proof::OnRequest => {
            reasons.push(Reason::new("on_request", Severity::Block));
            Status::OutOfProfile
        }
        Proof::ToConfirm => {
            reasons.push(Reason::new("to_confirm", Severity::Warn));
            Status::ToConfirm
        }
        Proof::Experimental => {
            reasons.push(Reason::new("experimental", Severity::Warn));
            Status::ToConfirm
        }
    }
}

fn req_media(q: &CapabilityRequest) -> Option<Media> {
    q.media.or(if q.video.is_some() {
        Some(Media::Video)
    } else if q.audio.is_some() {
        Some(Media::Audio)
    } else if q.anc.is_some() {
        Some(Media::Anc)
    } else {
        None
    })
}

fn codec_key(q: &CapabilityRequest) -> Option<String> {
    if let Some(v) = &q.video {
        Some(v.codec.clone().unwrap_or_else(|| "uncompressed".into()))
    } else {
        q.audio
            .as_ref()
            .map(|a| a.codec.clone().unwrap_or_else(|| "PCM".into()))
    }
}

/// Un fuseau IANA connu (même forme que le contrôle de l'interface).
pub fn valid_time_zone(tz: &str) -> bool {
    let mut parts = tz.split('/');
    let first = parts.next().unwrap_or("");
    if first.is_empty() || !first.chars().all(|c| c.is_ascii_alphabetic() || c == '_') {
        return false;
    }
    if !parts.all(|p| {
        !p.is_empty()
            && p.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '+' || c == '-')
    }) {
        return false;
    }
    jiff::tz::TimeZone::get(tz).is_ok()
}

fn contains<T: PartialEq>(list: &Option<Vec<T>>, v: &T) -> bool {
    list.as_ref().is_some_and(|l| l.contains(v))
}

fn raster_matches(c: &Catalog, id: &str, w: i64, h: i64) -> bool {
    c.rasters.iter().any(|r| {
        r.id == id
            && ((r.width as i64 == w && r.height as i64 == h)
                || r.alt.iter().any(|a| a[0] as i64 == w && a[1] as i64 == h))
    })
}

struct Check<'a> {
    rule: &'a Rule,
    doc: Status,
    reasons: Vec<Reason>,
}

impl Check<'_> {
    fn miss(&mut self, code: &str, field: &str, explicit: bool) {
        self.reasons
            .push(Reason::new(code, Severity::Block).field(field));
        self.doc = worse(
            self.doc,
            if explicit {
                Status::OutOfProfile
            } else {
                Status::Undocumented
            },
        );
    }
    fn closed(&self, f: &str) -> bool {
        self.rule
            .closed
            .as_ref()
            .is_some_and(|c| c.iter().any(|x| x == f))
    }
}

fn check_rule<'a>(
    r: &'a Rule,
    q: &CapabilityRequest,
    c: &Catalog,
    frame: Option<Rational>,
) -> Check<'a> {
    let mut k = Check {
        rule: r,
        doc: Status::Admissible,
        reasons: Vec::new(),
    };
    if q.redundant == Some(true)
        && matches!(
            r.operation,
            Operation::Detection | Operation::Analysis | Operation::Generate
        )
        && !contains(&r.redundancy, &"2022-7".to_string())
    {
        k.miss("redundancy_not_listed", "redundant", false);
    }
    let agnostic = r.format_agnostic == Some(true);

    if let (Some(qv), false) = (&q.video, agnostic) {
        match &r.video {
            None => k.miss("format_not_documented", "video", false),
            Some(v) => {
                let (w, h) = (qv.width, qv.height);
                let scan = qv.scan.unwrap_or(Scan::Progressive);
                let codec = qv.codec.clone().unwrap_or_else(|| "uncompressed".into());
                if v.codecs.is_some() && !contains(&v.codecs, &codec) {
                    let e = k.closed("codec");
                    k.miss("codec_not_listed", "codec", e);
                }
                if let (Some(s), Some(_)) = (&qv.sampling, &v.sampling) {
                    if !contains(&v.sampling, s) {
                        let e = k.closed("sampling");
                        k.miss("sampling_not_listed", "sampling", e);
                    }
                }
                if let (Some(b), Some(_)) = (qv.bit_depth, &v.bit_depths) {
                    if !contains(&v.bit_depths, &b) {
                        let e = k.closed("bitDepth");
                        k.miss("bit_depth_not_listed", "bitDepth", e);
                    }
                }
                if let (Some(formats), Some(frame)) = (&v.formats, frame) {
                    let scanned: Vec<_> = formats
                        .iter()
                        .filter(|f| f.scan == scan && raster_matches(c, &f.raster, w, h))
                        .collect();
                    let ok = scanned.iter().any(|f| {
                        expand_rates(&f.rates, &c.rate_sets)
                            .unwrap_or_default()
                            .into_iter()
                            .any(|x| frame_rate(x, f.unit, f.scan) == frame)
                    });
                    if !ok {
                        let e = k.closed("format");
                        let code = if scanned.is_empty() {
                            "format_not_listed"
                        } else {
                            "rate_not_listed"
                        };
                        k.miss(code, "format", e);
                    }
                }
                if let (Some(envs), Some(frame)) = (&v.envelopes, frame) {
                    let fits: Vec<_> = envs
                        .iter()
                        .filter(|e| {
                            let (mw, mh) = (e.max_width as i64, e.max_height as i64);
                            let dims = (w <= mw && h <= mh) || (e.rotatable && w <= mh && h <= mw);
                            dims && e.max_rate.as_ref().is_none_or(|m| {
                                parse_rate(m, &BTreeMap::new()).is_some_and(|m| frame.le(m))
                            })
                        })
                        .collect();
                    if fits.is_empty() {
                        k.miss("exceeds_envelope", "format", true);
                    } else if !fits.iter().any(|e| e.proof == Proof::Documented) {
                        let p = if fits.iter().any(|e| e.proof == Proof::ToConfirm) {
                            Proof::ToConfirm
                        } else {
                            fits[0].proof
                        };
                        let s = proof_status(p, &mut k.reasons);
                        k.doc = worse(k.doc, s);
                    }
                }
                if let (Some(max), Some(frame)) = (v.max_pixel_rate, frame) {
                    if (w as u128) * (h as u128) * frame.num as u128
                        > max as u128 * frame.den as u128
                    {
                        k.miss("exceeds_pixel_rate", "format", true);
                    }
                }
                if let (Some(t), Some(_)) = (&qv.transfer, &v.transfers) {
                    if !contains(&v.transfers, t) {
                        k.miss("transfer_not_listed", "transfer", false);
                    }
                }
                if r.operation == Operation::Preview {
                    if let Some(col) = c.colour.get(&r.profile) {
                        if let Some(p) = &qv.primaries {
                            if !col.primaries.contains(p) {
                                k.miss("primaries_not_listed", "primaries", false);
                            }
                        }
                        if let Some(t) = &qv.transfer {
                            if v.transfers.is_none() && !col.transfers.contains(t) {
                                k.miss("transfer_not_listed", "transfer", false);
                            }
                        }
                    }
                }
            }
        }
    }

    if let (Some(qa), false) = (&q.audio, agnostic) {
        match &r.audio {
            None => k.miss("format_not_documented", "audio", false),
            Some(a) => {
                let codec = qa.codec.clone().unwrap_or_else(|| "PCM".into());
                if a.codecs.is_some() {
                    if !contains(&a.codecs, &codec) {
                        let e = k.closed("codec");
                        k.miss("codec_not_listed", "codec", e);
                    }
                    let rule_rep = a.representation.as_deref().unwrap_or("pcm");
                    let req_rep = qa.representation.as_deref().unwrap_or("pcm");
                    if rule_rep != req_rep {
                        k.miss("representation_mismatch", "representation", false);
                    }
                } else if a.layouts.is_some() && qa.layout.is_none() {
                    k.miss("layout_missing", "layout", false);
                }
                if let (Some(b), Some(_)) = (qa.bit_depth, &a.bit_depths) {
                    if !contains(&a.bit_depths, &b) {
                        let e = k.closed("bitDepth");
                        k.miss("bit_depth_not_listed", "bitDepth", e);
                    }
                }
                if let (Some(sr), Some(_)) = (qa.sample_rate, &a.sample_rates) {
                    if contains(&a.sample_rates, &sr) {
                        if contains(&r.unconfirmed, &"sampleRate".to_string()) {
                            k.reasons.push(
                                Reason::new("field_to_confirm", Severity::Warn).field("sampleRate"),
                            );
                            k.doc = worse(k.doc, Status::ToConfirm);
                        }
                    } else if contains(&a.non_standard_rates, &sr) {
                        k.reasons.push(
                            Reason::new("non_standard_rate", Severity::Info).field("sampleRate"),
                        );
                    } else {
                        k.miss("sample_rate_not_listed", "sampleRate", false);
                    }
                }
                if let (Some(ch), Some(n)) = (&a.channels, qa.channels) {
                    if n < ch.min || n > ch.max {
                        k.miss("channels_out_of_range", "channels", true);
                    } else if (n - ch.min) % ch.step != 0 {
                        k.miss("channel_step", "channels", true);
                    } else if let Some(lim) = a
                        .channels_by_rate
                        .iter()
                        .flatten()
                        .find(|x| Some(x.sample_rate) == qa.sample_rate)
                    {
                        if n > lim.max {
                            k.miss("channels_out_of_range", "channels", true);
                        }
                    }
                }
                let layout_listed = match (&a.layouts, &qa.layout) {
                    (None, _) => true,
                    (Some(l), Some(x)) => l.contains(x),
                    (Some(_), None) => false,
                };
                if a.layouts.is_some() && qa.layout.is_some() && !layout_listed {
                    k.miss("layout_not_listed", "layout", false);
                }
                if let Some(sig) = &a.signalled_by {
                    if layout_listed && !qa.signalled_by.as_ref().is_some_and(|s| sig.contains(s)) {
                        k.miss("signalling_required", "signalledBy", true);
                    }
                }
                if let Some(targets) = &a.targets {
                    if !qa.target.as_ref().is_some_and(|t| targets.contains(t)) {
                        k.miss("target_not_listed", "target", false);
                    }
                }
                if a.require_channel_status == Some(true) && qa.channel_status_valid != Some(true) {
                    let e = k.closed("channelStatus");
                    k.miss("channel_status_invalid", "channelStatusValid", e);
                }
            }
        }
    }

    if let (Some(qn), false) = (&q.anc, agnostic) {
        match &r.anc {
            None => k.miss("format_not_documented", "anc", false),
            Some(n) => {
                if !n.standards.contains(&qn.standard) {
                    let e = k.closed("ancStandard");
                    k.miss("anc_standard_not_listed", "standard", e);
                }
                if let Some(sources) = &n.timecode_sources {
                    match &qn.timecode_source {
                        Some(s) if sources.contains(s) => {
                            if s == "local" && !qn.time_zone.as_deref().is_some_and(valid_time_zone)
                            {
                                k.miss("invalid_time_zone", "timeZone", true);
                            }
                        }
                        _ => {
                            let e = k.closed("timecodeSource");
                            k.miss("timecode_source_not_listed", "timecodeSource", e);
                        }
                    }
                }
            }
        }
    }

    if matches!(k.doc, Status::Admissible | Status::ToConfirm) {
        let s = proof_status(r.proof, &mut k.reasons);
        k.doc = worse(k.doc, s);
    }
    k
}

fn implemented_has(rt: &Runtime, op: Operation, transport: &str, codec: Option<&str>) -> bool {
    rt.implemented.iter().flatten().any(|e| {
        e.operation == op
            && e.transports
                .as_ref()
                .is_none_or(|t| t.iter().any(|x| x == transport))
            && (e.codecs.is_none()
                || codec.is_none()
                || e.codecs
                    .as_ref()
                    .is_some_and(|c| c.iter().any(|x| Some(x.as_str()) == codec)))
    })
}

#[derive(Default)]
struct Gate {
    option: Option<String>,
    requires: Vec<String>,
    depends_on: Vec<Operation>,
    codec: Option<String>,
}

pub fn evaluate_capability(
    q: &CapabilityRequest,
    profile: &CapabilityProfile,
    runtime: &Runtime,
    c: &Catalog,
) -> Result<CapabilityResult, String> {
    if c.profile(&profile.document).is_none() {
        return Err(format!("unknown profile {}", profile.document));
    }
    let doc_id = profile.document.as_str();
    let mut reasons: Vec<Reason> = Vec::new();
    let mut evidence: Vec<Evidence> = Vec::new();
    let mut doc = Status::Undocumented;
    let mut gate: Option<Gate> = None;

    let mut frame = None;
    let mut invalid = false;
    if q.operation != Operation::Mix && !c.transports.iter().any(|t| t.id == q.transport) {
        reasons.push(Reason::new("unknown_transport", Severity::Block).field("transport"));
        invalid = true;
    }
    if let Some(v) = &q.video {
        let r = parse_rate(&v.rate, &c.rate_sets);
        if v.width <= 0 || v.height <= 0 || v.width > 1 << 31 || v.height > 1 << 31 {
            reasons.push(Reason::new("invalid_dimensions", Severity::Block).field("video"));
            invalid = true;
        } else if let Some(r) = r {
            frame = Some(frame_rate(
                r,
                v.rate_unit.unwrap_or(RateUnit::Frames),
                v.scan.unwrap_or(Scan::Progressive),
            ));
        } else {
            reasons.push(Reason::new("invalid_rate", Severity::Block).field("rate"));
            invalid = true;
        }
    }

    if invalid {
        // Rien d'autre : la requête ne décrit pas un flux.
    } else if q.operation == Operation::Mix {
        let m = q.mix.as_ref().and_then(|m| {
            c.audio_mix
                .iter()
                .find(|x| x.from == m.from && x.to == m.to)
        });
        match m.and_then(|m| m.sources.get(doc_id).map(|s| (m, s))) {
            None => reasons.push(Reason::new("mix_not_listed", Severity::Block).field("mix")),
            Some((m, s)) => {
                doc = proof_status(s.proof, &mut reasons);
                evidence.push(Evidence {
                    rule: format!("mix:{}>{}", m.from, m.to),
                    profile: doc_id.into(),
                    doc: s.doc.clone(),
                    reference: s.reference.clone(),
                    proof: s.proof,
                });
                gate = Some(Gate::default());
            }
        }
    } else if let (Operation::Decode, Some(qa)) = (q.operation, &q.anc) {
        let found: Vec<_> = c
            .anc_decoders
            .iter()
            .filter(|d| d.standards.contains(&qa.standard))
            .collect();
        if found.is_empty() {
            reasons.push(Reason::new("no_decoder", Severity::Block).field("standard"));
        }
        let mut best: Option<(Status, Vec<Reason>, Option<Evidence>, String)> = None;
        for d in found {
            let p = d.profiles.get(doc_id);
            let mut rs = Vec::new();
            let st = match p {
                None => {
                    rs.push(Reason::new("not_in_profile", Severity::Block));
                    Status::Undocumented
                }
                Some(p) if !p.transports.contains(&q.transport) => {
                    rs.push(
                        Reason::new("transport_not_listed", Severity::Block).field("transport"),
                    );
                    Status::Undocumented
                }
                Some(_) if d.scope == "sd" && qa.sd == Some(false) => {
                    rs.push(Reason::new("scope_sd_only", Severity::Block));
                    Status::OutOfProfile
                }
                Some(_) if d.scope == "hd" && qa.sd == Some(true) => {
                    rs.push(Reason::new("scope_hd_only", Severity::Block));
                    Status::OutOfProfile
                }
                Some(p) => proof_status(p.proof, &mut rs),
            };
            let ev = p.map(|p| Evidence {
                rule: format!("anc:{}", d.id),
                profile: doc_id.into(),
                doc: p.doc.clone(),
                reference: p.reference.clone(),
                proof: p.proof,
            });
            if best.as_ref().is_none_or(|b| doc_rank(st) < doc_rank(b.0)) {
                best = Some((st, rs, ev, d.id.clone()));
            }
        }
        if let Some((st, rs, ev, id)) = best {
            doc = st;
            reasons.extend(rs);
            evidence.extend(ev);
            gate = Some(Gate {
                codec: Some(format!("anc:{id}")),
                ..Gate::default()
            });
        }
    } else {
        let media = req_media(q);
        let candidates: Vec<&Rule> = c
            .rules
            .iter()
            .filter(|r| {
                r.profile == doc_id
                    && r.operation == q.operation
                    && r.transports.contains(&q.transport)
                    && (r.media == Media::Any || media.is_none() || Some(r.media) == media)
            })
            .collect();
        if candidates.is_empty() {
            reasons.push(Reason::new("no_rule", Severity::Block));
        } else {
            let outcomes: Vec<Check> = candidates
                .iter()
                .map(|r| check_rule(r, q, c, frame))
                .collect();
            let best_rank = outcomes.iter().map(|o| doc_rank(o.doc)).min().unwrap_or(3);
            let best: Vec<&Check> = outcomes
                .iter()
                .filter(|o| doc_rank(o.doc) == best_rank)
                .collect();
            doc = best[0].doc;
            let mut seen = HashSet::new();
            for o in &best {
                evidence.push(Evidence {
                    rule: o.rule.id.clone(),
                    profile: o.rule.profile.clone(),
                    doc: o.rule.source.doc.clone(),
                    reference: o.rule.source.reference.clone(),
                    proof: o.rule.proof,
                });
                for rs in &o.reasons {
                    let key = format!("{}|{}", rs.code, rs.field.as_deref().unwrap_or(""));
                    if seen.insert(key) {
                        reasons.push(rs.clone());
                    }
                }
            }
            let r = best[0].rule;
            gate = Some(Gate {
                option: r.option.clone(),
                requires: r.requires.clone().unwrap_or_default(),
                depends_on: r.depends_on.clone().unwrap_or_default(),
                codec: codec_key(q),
            });
        }
    }

    // Disponibilité effective : options, matériel, implémentation.
    let mut status = doc;
    if let (Status::Admissible | Status::ToConfirm, Some(g)) = (doc, &gate) {
        let mut blocks = Vec::new();
        if let Some(opt) = &g.option {
            if !profile.options.contains(opt) {
                reasons.push(Reason::new("option_missing", Severity::Block).detail(opt.clone()));
                blocks.push(Status::OptionMissing);
            } else if runtime.provenance == Provenance::Live
                && runtime.options.as_ref().is_some_and(|o| !o.contains(opt))
            {
                reasons
                    .push(Reason::new("option_not_declared", Severity::Block).detail(opt.clone()));
                blocks.push(Status::OptionMissing);
            }
        }
        if !g.requires.is_empty() {
            match &runtime.features {
                None => reasons.push(Reason::new("hardware_not_declared", Severity::Info)),
                Some(f) => {
                    for x in &g.requires {
                        if !f.contains(x) {
                            reasons.push(
                                Reason::new("hardware_missing", Severity::Block).detail(x.clone()),
                            );
                            blocks.push(Status::HardwareMissing);
                        }
                    }
                }
            }
        }
        if runtime.implemented.is_none() {
            reasons.push(Reason::new("implementation_not_declared", Severity::Info));
        } else {
            let codec = g.codec.as_deref();
            if !implemented_has(runtime, q.operation, &q.transport, codec) {
                reasons.push(
                    Reason::new("not_implemented", Severity::Block).detail(op_name(q.operation)),
                );
                blocks.push(Status::NotImplemented);
            }
            for d in &g.depends_on {
                if !implemented_has(runtime, *d, &q.transport, codec) {
                    reasons.push(
                        Reason::new("dependency_not_implemented", Severity::Block)
                            .detail(op_name(*d)),
                    );
                    blocks.push(Status::NotImplemented);
                }
            }
        }
        for s in [
            Status::OptionMissing,
            Status::HardwareMissing,
            Status::NotImplemented,
        ] {
            if blocks.contains(&s) {
                status = s;
                break;
            }
        }
    }

    // Provenance : aucun succès LIVE sans backend connecté et frais.
    match runtime.provenance {
        Provenance::Live => {
            if !runtime.connected {
                reasons.push(Reason::new("backend_disconnected", Severity::Warn));
            } else if !runtime.fresh {
                reasons.push(Reason::new("stale", Severity::Warn));
            }
        }
        Provenance::Demo => reasons.push(Reason::new("provenance_demo", Severity::Info)),
        Provenance::Replay => reasons.push(Reason::new("provenance_replay", Severity::Info)),
        Provenance::None => reasons.push(Reason::new("no_source", Severity::Info)),
    }
    let availability = if status != Status::Admissible {
        Availability::Unavailable
    } else {
        match runtime.provenance {
            Provenance::Live if !runtime.connected => Availability::Offline,
            Provenance::Live if !runtime.fresh => Availability::Stale,
            Provenance::Live => Availability::Live,
            Provenance::Demo => Availability::Demo,
            Provenance::Replay => Availability::Replay,
            Provenance::None => Availability::Offline,
        }
    };
    let observable = c.rules.iter().any(|r| {
        r.profile == doc_id
            && r.operation == Operation::Detection
            && r.transports.contains(&q.transport)
    });
    let observe_only = status == Status::Undocumented
        && !invalid
        && !matches!(
            q.operation,
            Operation::Generate | Operation::Detection | Operation::Mix
        )
        && observable;
    if observe_only {
        reasons.push(Reason::new("observe_only", Severity::Info));
    }
    Ok(CapabilityResult {
        status,
        documentary: doc,
        availability,
        live: availability == Availability::Live,
        observe_only,
        reasons,
        evidence,
    })
}

pub fn op_name(op: Operation) -> String {
    serde_json::to_value(op)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}
