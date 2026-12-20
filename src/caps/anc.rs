//! Registre des décodeurs ANC et métadonnées par transport (§6), tiré du catalogue. Chaque
//! résultat garde l'identifiant brut, le résultat, le diagnostic et l'horodatage (ns, entier en
//! texte). Même logique que anc.ts, vérifiée sur catalog/fixtures/anc.json.
use super::{AncDecoderDef, Catalog, Proof};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AncKind {
    Anc,
    Vbi,
    St337,
    Sadm,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AncInput {
    pub transport: String,
    pub kind: AncKind,
    pub did: Option<u32>,
    pub sdid: Option<u32>,
    #[serde(default)]
    pub data: Vec<u32>,
    pub sd: Option<bool>,
    pub line: Option<u32>,
    pub word_length: Option<u32>,
    pub timestamp_ns: String,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AncOutcome {
    Ok,
    Truncated,
    Error,
    Unknown,
    Unsupported,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Raw {
    pub did: Option<u32>,
    pub sdid: Option<u32>,
    pub line: Option<u32>,
    pub length: usize,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AncResult {
    pub raw: Raw,
    pub decoder: Option<String>,
    pub family: Option<String>,
    pub proof: Option<Proof>,
    pub result: AncOutcome,
    pub diagnostic: String,
    pub timestamp_ns: String,
    pub decoded: Map<String, Value>,
}

const PCM_TRANSPORTS: [&str; 3] = ["AES67", "ST2110-30", "TR-10-3"];

fn find<'a>(c: &'a Catalog, i: &AncInput) -> Option<&'a AncDecoderDef> {
    let ds = &c.anc_decoders;
    match i.kind {
        AncKind::Anc => {
            let did = i.did?;
            match i.sdid {
                None => ds.iter().find(|d| {
                    d.type1_dids
                        .as_ref()
                        .is_some_and(|l| l.iter().any(|&x| x as u32 == did))
                }),
                Some(sdid) => ds.iter().find(|d| {
                    d.did.map(u32::from) == Some(did) && d.sdid.map(u32::from) == Some(sdid)
                }),
            }
        }
        AncKind::Vbi => ds.iter().find(|d| d.kind == "vbi"),
        AncKind::St337 => {
            let id = if PCM_TRANSPORTS.contains(&i.transport.as_str()) {
                "st337a"
            } else {
                "st337"
            };
            ds.iter().find(|d| d.id == id)
        }
        AncKind::Sadm => {
            let id = if i.transport == "ST2110-41" {
                "sadm2127"
            } else {
                "sadm2116"
            };
            ds.iter().find(|d| d.id == id)
        }
    }
}

fn hamming84(b: u32) -> u32 {
    ((b >> 1) & 1) | (((b >> 3) & 1) << 1) | (((b >> 5) & 1) << 2) | (((b >> 7) & 1) << 3)
}

struct Step {
    result: AncOutcome,
    diagnostic: String,
    decoded: Map<String, Value>,
}

fn step(result: AncOutcome, diagnostic: &str) -> Step {
    Step {
        result,
        diagnostic: diagnostic.into(),
        decoded: Map::new(),
    }
}

fn ok(diagnostic: &str, decoded: Value) -> Step {
    Step {
        result: AncOutcome::Ok,
        diagnostic: diagnostic.into(),
        decoded: decoded.as_object().cloned().unwrap_or_default(),
    }
}

fn bytes(data: &[u32]) -> Vec<u8> {
    data.iter().map(|&x| x as u8).collect()
}

fn decode_st337(c: &Catalog, i: &AncInput, annex_a: bool) -> Step {
    let wl = i.word_length.unwrap_or(16);
    let pre = match wl {
        16 => (0xf872, 0x4e1f),
        20 => (0x6f872, 0x54e1f),
        24 => (0x96f872, 0xa54e1f),
        _ => return step(AncOutcome::Error, "bad_word_length"),
    };
    let w = &i.data;
    for k in 0..w.len().saturating_sub(1) {
        if w[k] != pre.0 || w[k + 1] != pre.1 {
            continue;
        }
        if k + 3 >= w.len() {
            return step(AncOutcome::Truncated, "preamble_cut");
        }
        let (pc, pd) = (w[k + 2], w[k + 3]);
        let t = pc & 0x1f;
        let name = c
            .st337_data_types
            .iter()
            .find(|x| x.data_type as u32 == t)
            .map(|x| x.name.clone());
        let need = pd.div_ceil(wl) as usize;
        let have = w.len() - (k + 4);
        let mut decoded =
            json!({ "dataType": t, "payloadBits": pd, "wordLength": wl, "annexA": annex_a });
        if let Some(n) = &name {
            decoded["name"] = json!(n);
        }
        let decoded = decoded.as_object().cloned().unwrap_or_default();
        let (result, diag) = if have < need {
            (AncOutcome::Truncated, "burst_cut")
        } else if name.is_none() {
            (AncOutcome::Unknown, "unknown_data_type")
        } else if annex_a {
            (AncOutcome::Ok, "annex_a_non_standard")
        } else {
            (AncOutcome::Ok, "ok")
        };
        return Step {
            result,
            diagnostic: diag.into(),
            decoded,
        };
    }
    step(AncOutcome::Unknown, "no_preamble")
}

fn decode_sadm(data: &[u32]) -> Step {
    let b = bytes(data);
    if b.len() >= 2 && b[0] == 0x1f && b[1] == 0x8b {
        return ok("gzip_not_inflated", json!({ "compressed": true }));
    }
    let text = String::from_utf8_lossy(&b);
    if !text.contains("<frame") {
        return step(AncOutcome::Unknown, "not_sadm");
    }
    if !text.contains("</frame>") {
        return step(AncOutcome::Truncated, "frame_not_closed");
    }
    let key = "audioProgrammeID=\"";
    let mut programmes = Vec::new();
    let mut rest = text.as_ref();
    while let Some(p) = rest.find(key) {
        rest = &rest[p + key.len()..];
        match rest.find('"') {
            Some(e) => {
                programmes.push(rest[..e].to_string());
                rest = &rest[e + 1..];
            }
            None => break,
        }
    }
    ok(
        "ok",
        json!({ "compressed": false, "programmes": programmes }),
    )
}

fn decode_teletext(b: &[u32]) -> Step {
    if b.len() >= 3 && (b[0] != 0x55 || b[1] != 0x55 || b[2] != 0x27) {
        return step(AncOutcome::Unknown, "no_framing_code");
    }
    if b.len() < 45 {
        return step(AncOutcome::Truncated, "short_line");
    }
    let (a, bb) = (hamming84(b[3]), hamming84(b[4]));
    let mag = a & 7;
    ok(
        "ok",
        json!({ "magazine": if mag == 0 { 8 } else { mag }, "row": (a >> 3) | (bb << 1) }),
    )
}

fn decode_packet(d: &AncDecoderDef, i: &AncInput) -> Step {
    let u = &i.data;
    let short = |n: usize| {
        (u.len() < n).then(|| step(AncOutcome::Truncated, &format!("udw_{}_of_{n}", u.len())))
    };
    let did = i.did.unwrap_or(0);
    match d.id.as_str() {
        "atc" => {
            if let Some(s) = short(16) {
                return s;
            }
            let nib = |k: usize, mask: u32| (u[k] >> 4) & mask;
            let digits = [
                nib(14, 3),
                nib(12, 15),
                nib(10, 7),
                nib(8, 15),
                nib(6, 7),
                nib(4, 15),
                nib(2, 3),
                nib(0, 15),
            ];
            if digits.iter().any(|&x| x > 9) {
                return step(AncOutcome::Error, "invalid_bcd");
            }
            let t = digits;
            ok(
                "ok",
                json!({ "timecode": format!("{}{}:{}{}:{}{}:{}{}", t[0], t[1], t[2], t[3], t[4], t[5], t[6], t[7]) }),
            )
        }
        "cdp" => {
            if u.len() >= 2 && (u[0] != 0x96 || u[1] != 0x69) {
                return step(AncOutcome::Error, "bad_cdp_identifier");
            }
            if let Some(s) = short(3) {
                return s;
            }
            if u.len() < u[2] as usize {
                return step(AncOutcome::Truncated, "cdp_length");
            }
            ok("ok", json!({ "cdpLength": u[2] }))
        }
        "cea608" => {
            if let Some(s) = short(3) {
                return s;
            }
            ok(
                "ok",
                json!({ "field": if u[0] & 0x80 != 0 { 1 } else { 2 }, "cc1": u[1] & 0x7f, "cc2": u[2] & 0x7f }),
            )
        }
        "st352" => {
            if let Some(s) = short(4) {
                return s;
            }
            let id: String = u[..4].iter().map(|x| format!("{x:02x}")).collect();
            ok("ok", json!({ "payloadId": id }))
        }
        "scte104" => {
            if let Some(s) = short(5) {
                return s;
            }
            let size = (u[3] << 8) | u[4];
            if u.len() - 1 < size as usize {
                return step(AncOutcome::Truncated, "message_size");
            }
            ok(
                "ok",
                json!({ "opId": format!("{:02x}{:02x}", u[1], u[2]), "messageSize": size }),
            )
        }
        "afd" => {
            if let Some(s) = short(8) {
                return s;
            }
            ok(
                "ok",
                json!({ "afd": (u[0] >> 3) & 0xf, "wide": (u[0] >> 2) & 1 == 1 }),
            )
        }
        "op47" => {
            if u.len() >= 2 && (u[0] != 0x51 || u[1] != 0x15) {
                return step(AncOutcome::Error, "bad_identifier");
            }
            if let Some(s) = short(3) {
                return s;
            }
            if u.len() < u[2] as usize {
                return step(AncOutcome::Truncated, "sdp_length");
            }
            ok("ok", json!({ "length": u[2] }))
        }
        "service_id" => {
            if let Some(s) = short(1) {
                return s;
            }
            match String::from_utf8(bytes(u)) {
                Ok(t) => ok("ok", json!({ "serviceId": t })),
                Err(_) => step(AncOutcome::Error, "invalid_utf8"),
            }
        }
        "st272" => {
            let control = (0xec..=0xef).contains(&did);
            let group = if control {
                0xef - did + 1
            } else if did >= 0xf8 {
                (0xff - did) / 2 + 1
            } else {
                0
            };
            if control {
                return short(11)
                    .unwrap_or_else(|| ok("ok", json!({ "group": group, "control": true })));
            }
            if u.is_empty() || !u.len().is_multiple_of(3) {
                return step(AncOutcome::Truncated, "sample_words");
            }
            ok(
                "ok",
                json!({ "group": group, "control": false, "samples": u.len() / 3 }),
            )
        }
        "st299" => {
            let control = did <= 0xe3;
            let group = if control {
                0xe3 - did + 1
            } else {
                0xe7 - did + 1
            };
            short(if control { 11 } else { 24 })
                .unwrap_or_else(|| ok("ok", json!({ "group": group, "control": control })))
        }
        _ => short(d.min_udw.unwrap_or(1)).unwrap_or_else(|| ok("identified", json!({}))),
    }
}

pub fn decode_anc(i: &AncInput, profile: &str, c: &Catalog) -> AncResult {
    let raw = Raw {
        did: i.did,
        sdid: i.sdid,
        line: i.line,
        length: i.data.len(),
    };
    let mut out = AncResult {
        raw,
        decoder: None,
        family: None,
        proof: None,
        result: AncOutcome::Error,
        diagnostic: String::new(),
        timestamp_ns: i.timestamp_ns.clone(),
        decoded: Map::new(),
    };
    if i.timestamp_ns.is_empty() || !i.timestamp_ns.bytes().all(|b| b.is_ascii_digit()) {
        out.diagnostic = "invalid_timestamp".into();
        return out;
    }
    let Some(d) = find(c, i) else {
        out.result = AncOutcome::Unknown;
        out.diagnostic = if i.kind == AncKind::Anc {
            "unregistered_did"
        } else {
            "no_decoder"
        }
        .into();
        return out;
    };
    let p = d.profiles.get(profile);
    out.decoder = Some(d.id.clone());
    out.family = Some(d.family.clone());
    out.proof = p.map(|p| p.proof);
    let unsupported = match p {
        Some(p) if p.transports.contains(&i.transport) => {
            if d.scope == "sd" && i.sd == Some(false) {
                Some("sd_only")
            } else if d.scope == "hd" && i.sd == Some(true) {
                Some("hd_only")
            } else {
                None
            }
        }
        _ => Some("transport_not_listed"),
    };
    if let Some(u) = unsupported {
        out.result = AncOutcome::Unsupported;
        out.diagnostic = u.into();
        return out;
    }
    let s = match i.kind {
        AncKind::Vbi => decode_teletext(&i.data),
        AncKind::St337 => decode_st337(c, i, d.id == "st337a"),
        AncKind::Sadm => decode_sadm(&i.data),
        AncKind::Anc => decode_packet(d, i),
    };
    out.result = s.result;
    out.diagnostic = s.diagnostic;
    out.decoded = s.decoded;
    out
}
