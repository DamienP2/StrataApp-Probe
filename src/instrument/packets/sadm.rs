//! S-ADM (Serial ADM, ITU-R BS.2125) : les métadonnées audio portées en ST 2116 (dans des
//! salves ST 337 sur ST 2110-31) ou en ST 2127-2 (ST 2110-41, conteneur ST 2127-10). Le
//! conteneur précède le XML, compressé gzip ou non : on cherche le début du XML (ou la magie
//! gzip) dans ses premiers octets, on garde l'en-tête brut, puis on lit le XML : la trame
//! (frameFormat), les programmes (présentations), les contenus, les objets avec leurs pistes,
//! leur gain et leur position.
use serde_json::{json, Map, Value};
use std::io::Read;

/// Le XML d'une charge S-ADM : (XML, compressé ?, octets d'en-tête avant lui).
pub fn extract(b: &[u8]) -> Option<(String, bool, usize)> {
    let head = &b[..b.len().min(256)];
    for i in 0..head.len().saturating_sub(1) {
        if head[i] == 0x1f && head[i + 1] == 0x8b {
            let mut out = String::new();
            // Borné : une trame S-ADM fait quelques dizaines de ko.
            flate2::read::MultiGzDecoder::new(&b[i..])
                .take(4 << 20)
                .read_to_string(&mut out)
                .ok()?;
            return Some((out, true, i));
        }
        if head[i] == b'<' && matches!(head[i + 1], b'?' | b'f' | b'a' | b'e') {
            let end = b.iter().rposition(|&c| c == b'>')?;
            let text = std::str::from_utf8(&b[i..=end]).ok()?;
            return Some((text.to_string(), false, i));
        }
    }
    None
}

fn attr(n: &roxmltree::Node, k: &str) -> Value {
    n.attribute(k).map_or(Value::Null, |v| json!(v))
}

fn child_texts(n: &roxmltree::Node, tag: &str) -> Vec<String> {
    n.children()
        .filter(|c| c.has_tag_name(tag))
        .filter_map(|c| c.text().map(|t| t.trim().to_string()))
        .collect()
}

/// La configuration des paquets de haut-parleurs communs (ITU-R BS.2094) les plus fréquents.
fn common_pack(id: &str) -> Option<&'static str> {
    Some(match id {
        "AP_00010001" => "Mono",
        "AP_00010002" => "Stereo (0+2+0)",
        "AP_00010003" => "5.1 (0+5+0)",
        _ => return None,
    })
}

/// La position du premier bloc d'un canal (cartésien X/Y/Z ou polaire).
fn position(ch: &roxmltree::Node) -> Value {
    let Some(b) = ch.children().find(|c| c.has_tag_name("audioBlockFormat")) else {
        return Value::Null;
    };
    let mut m = Map::new();
    for p in b.children().filter(|c| c.has_tag_name("position")) {
        if let (Some(k), Some(v)) = (p.attribute("coordinate"), p.text()) {
            if let Ok(x) = v.trim().parse::<f64>() {
                m.insert(k.to_string(), json!(x));
            }
        }
    }
    if m.is_empty() {
        let sl: Vec<String> = child_texts(&b, "speakerLabel");
        return if sl.is_empty() {
            Value::Null
        } else {
            json!({ "speakers": sl })
        };
    }
    Value::Object(m)
}

/// Les éléments d'une trame S-ADM.
pub fn parse(xml: &str) -> Result<Value, String> {
    let doc = roxmltree::Document::parse(xml).map_err(|e| e.to_string())?;
    let root = doc.root_element();
    let find = |tag: &'static str| root.descendants().filter(move |n| n.has_tag_name(tag));
    fn by_id<'a, 'i>(
        root: roxmltree::Node<'a, 'i>,
        tag: &str,
        key: &str,
        id: &str,
    ) -> Option<roxmltree::Node<'a, 'i>> {
        root.descendants()
            .find(|n| n.has_tag_name(tag) && n.attribute(key) == Some(id))
    }
    // Les pistes : audioTrackUID → numéro de piste du transport.
    let mut track_of = std::collections::HashMap::new();
    for t in find("audioTrack") {
        let id = t.attribute("trackID").and_then(|s| s.parse::<u32>().ok());
        for uid in child_texts(&t, "audioTrackUIDRef") {
            if let Some(id) = id {
                track_of.insert(uid, id);
            }
        }
    }
    let frame = find("frameFormat").next().map(|f| {
        json!({
            "id": attr(&f, "frameFormatID"),
            "start": attr(&f, "start"),
            "duration": attr(&f, "duration"),
            "type": attr(&f, "type"),
            "timeReference": attr(&f, "timeReference"),
            "flowId": attr(&f, "flowID"),
        })
    });
    let content_of_object: std::collections::HashMap<String, (Value, Value)> = find("audioContent")
        .flat_map(|c| {
            let lang = attr(&c, "audioContentLanguage");
            let dlg = c
                .children()
                .find(|x| x.has_tag_name("dialogue"))
                .and_then(|d| d.text())
                .map(|t| match t.trim() {
                    "0" => "Non-dialogue",
                    "1" => "Dialogue",
                    "2" => "Mixed",
                    _ => "Unknown",
                });
            child_texts(&c, "audioObjectIDRef")
                .into_iter()
                .map(move |o| (o, (lang.clone(), json!(dlg))))
        })
        .collect();
    let objects: Vec<Value> = find("audioObject")
        .map(|o| {
            let id = o.attribute("audioObjectID").unwrap_or("").to_string();
            let packs = child_texts(&o, "audioPackFormatIDRef");
            let pack = packs
                .first()
                .and_then(|p| by_id(root, "audioPackFormat", "audioPackFormatID", p));
            let kind = pack
                .and_then(|p| p.attribute("typeDefinition").or(p.attribute("typeLabel")))
                .map(|t| match t {
                    "0001" => "DirectSpeakers",
                    "0002" => "Matrix",
                    "0003" => "Objects",
                    "0004" => "HOA",
                    "0005" => "Binaural",
                    x => x,
                })
                .map(String::from)
                .or_else(|| {
                    packs
                        .first()
                        .and_then(|p| common_pack(p))
                        .map(|_| "DirectSpeakers".into())
                });
            let pos = pack
                .and_then(|p| {
                    child_texts(&p, "audioChannelFormatIDRef")
                        .first()
                        .and_then(|c| by_id(root, "audioChannelFormat", "audioChannelFormatID", c))
                })
                .map(|c| position(&c))
                .unwrap_or(Value::Null);
            let tracks: Vec<u32> = child_texts(&o, "audioTrackUIDRef")
                .iter()
                .filter_map(|u| track_of.get(u).copied())
                .collect();
            let gain = o
                .children()
                .find(|x| x.has_tag_name("gain"))
                .and_then(|g| g.text())
                .and_then(|t| t.trim().parse::<f64>().ok());
            let (lang, dlg) = content_of_object
                .get(&id)
                .cloned()
                .unwrap_or((Value::Null, Value::Null));
            json!({
                "id": id,
                "name": attr(&o, "audioObjectName"),
                "packs": packs,
                "config": packs.first().and_then(|p| common_pack(p)),
                "type": kind,
                "tracks": tracks,
                "gain": gain,
                "position": pos,
                "language": lang,
                "dialogue": dlg,
            })
        })
        .collect();
    let contents: Vec<Value> = find("audioContent")
        .map(|c| {
            json!({
                "id": attr(&c, "audioContentID"),
                "name": attr(&c, "audioContentName"),
                "language": attr(&c, "audioContentLanguage"),
                "objects": child_texts(&c, "audioObjectIDRef"),
            })
        })
        .collect();
    let programmes: Vec<Value> = find("audioProgramme")
        .map(|p| {
            let cs = child_texts(&p, "audioContentIDRef");
            let objs: Vec<String> = cs
                .iter()
                .filter_map(|c| by_id(root, "audioContent", "audioContentID", c))
                .flat_map(|c| child_texts(&c, "audioObjectIDRef"))
                .collect();
            json!({
                "id": attr(&p, "audioProgrammeID"),
                "name": attr(&p, "audioProgrammeName"),
                "language": attr(&p, "audioProgrammeLanguage"),
                "contents": cs,
                "objects": objs,
            })
        })
        .collect();
    let mut items: std::collections::BTreeMap<&str, u32> = Default::default();
    for n in root.descendants().filter(|n| n.is_element()) {
        let t = n.tag_name().name();
        if t.starts_with("audio") || t.starts_with("frame") || t == "transportTrackFormat" {
            *items.entry(t).or_default() += 1;
        }
    }
    Ok(json!({
        "root": root.tag_name().name(),
        "frame": frame,
        "programmes": programmes,
        "contents": contents,
        "objects": objects,
        "items": items.into_iter().map(|(k, v)| json!({ "tag": k, "count": v })).collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::Write;

    pub const XML: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<frame version="ITU-R_BS.2125-1">
  <frameHeader>
    <frameFormat frameFormatID="FF_00000001" start="00:00:00.00000" duration="00:00:00.02000" type="full" timeReference="local" flowID="e286be65-0175-44ca-85dd-f65f086918d3"/>
    <transportTrackFormat transportID="TP_0001" numIDs="2" numTracks="2">
      <audioTrack trackID="1"><audioTrackUIDRef>ATU_00000001</audioTrackUIDRef></audioTrack>
      <audioTrack trackID="7"><audioTrackUIDRef>ATU_00000007</audioTrackUIDRef></audioTrack>
    </transportTrackFormat>
  </frameHeader>
  <audioFormatExtended version="ITU-R_BS.2076-2">
    <audioProgramme audioProgrammeID="APR_1001" audioProgrammeName="Presentation 1" audioProgrammeLanguage="nor">
      <audioContentIDRef>ACO_1004</audioContentIDRef>
      <audioContentIDRef>ACO_1005</audioContentIDRef>
    </audioProgramme>
    <audioContent audioContentID="ACO_1004" audioContentName="Main bed" audioContentLanguage="isl">
      <audioObjectIDRef>AO_1001</audioObjectIDRef>
      <dialogue mixedContentKind="0">2</dialogue>
    </audioContent>
    <audioContent audioContentID="ACO_1005" audioContentName="Commentary" audioContentLanguage="nor">
      <audioObjectIDRef>AO_1002</audioObjectIDRef>
      <dialogue dialogueContentKind="1">1</dialogue>
    </audioContent>
    <audioObject audioObjectID="AO_1001" audioObjectName="Bed">
      <audioPackFormatIDRef>AP_00010003</audioPackFormatIDRef>
      <audioTrackUIDRef>ATU_00000001</audioTrackUIDRef>
    </audioObject>
    <audioObject audioObjectID="AO_1002" audioObjectName="Object 1">
      <audioPackFormatIDRef>AP_00031001</audioPackFormatIDRef>
      <audioTrackUIDRef>ATU_00000007</audioTrackUIDRef>
      <gain>0.5</gain>
    </audioObject>
    <audioPackFormat audioPackFormatID="AP_00031001" audioPackFormatName="Obj" typeLabel="0003" typeDefinition="Objects">
      <audioChannelFormatIDRef>AC_00031001</audioChannelFormatIDRef>
    </audioPackFormat>
    <audioChannelFormat audioChannelFormatID="AC_00031001" audioChannelFormatName="Obj" typeDefinition="Objects">
      <audioBlockFormat audioBlockFormatID="AB_00031001_00000001">
        <cartesian>1</cartesian>
        <position coordinate="X">0.5</position>
        <position coordinate="Y">1.0</position>
        <position coordinate="Z">0.0</position>
      </audioBlockFormat>
    </audioChannelFormat>
  </audioFormatExtended>
</frame>"#;

    #[test]
    fn sadm_xml_gives_programmes_objects_and_tracks() {
        let v = parse(XML).unwrap();
        assert_eq!(v["frame"]["type"], "full");
        assert_eq!(v["programmes"][0]["id"], "APR_1001");
        assert_eq!(v["programmes"][0]["objects"], json!(["AO_1001", "AO_1002"]));
        let bed = &v["objects"][0];
        assert_eq!(bed["config"], "5.1 (0+5+0)");
        assert_eq!(bed["type"], "DirectSpeakers");
        assert_eq!(bed["tracks"], json!([1]));
        assert_eq!(bed["dialogue"], "Mixed");
        let o = &v["objects"][1];
        assert_eq!(o["type"], "Objects");
        assert_eq!(o["tracks"], json!([7]));
        assert_eq!(o["gain"], 0.5);
        assert_eq!(o["position"]["X"], 0.5);
        assert_eq!(o["language"], "nor");
        assert!(v["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["tag"] == "audioObject" && i["count"] == 2));
        assert!(parse("<frame><audioObject></frame>").is_err());
    }

    #[test]
    fn container_plain_and_gzip() {
        // Un en-tête de conteneur (octets quelconques) puis le XML.
        let mut b = vec![0x00, 0x01, 0x10, 0x00];
        b.extend(XML.as_bytes());
        let (x, gz, off) = extract(&b).unwrap();
        assert!(!gz && off == 4 && x.ends_with("</frame>"));
        let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        e.write_all(XML.as_bytes()).unwrap();
        let mut b = vec![0x00, 0x02, 0x10, 0x01];
        b.extend(e.finish().unwrap());
        let (x, gz, off) = extract(&b).unwrap();
        assert!(gz && off == 4);
        assert_eq!(
            parse(&x).unwrap()["programmes"][0]["name"],
            "Presentation 1"
        );
        assert!(extract(&[0u8; 32]).is_none());
    }
}
