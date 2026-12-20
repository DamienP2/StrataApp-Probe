//! Les données auxiliaires lues dans les paquets ST 2110-40 (RFC 8331) : chaque paquet ST 291
//! (ligne, canal C/Y, DID, SDID, mots de données, somme de contrôle), décodé par le registre du
//! catalogue (`caps::anc`). Un paquet que le registre ne connaît pas garde ses octets bruts ; Sony
//! SR Live (DID/SDID non publiés) est montré ainsi, avec le diagnostic « format non publié ».
use crate::caps::anc::{decode_anc, AncInput, AncKind};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// Un paquet ST 291 lu dans une charge utile RFC 8331.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AncPacket {
    pub c: bool,
    pub line: u16,
    pub offset: u16,
    pub stream: Option<u8>,
    pub did: u8,
    pub sdid: u8,
    /// Les mots de données (8 bits utiles).
    pub udw: Vec<u8>,
    /// Les parités des mots DID, SDID, DC et la somme de contrôle sont justes.
    pub parity_ok: bool,
    pub checksum_ok: bool,
}

struct Bits<'a> {
    b: &'a [u8],
    pos: usize,
}

impl Bits<'_> {
    fn get(&mut self, n: usize) -> Option<u32> {
        let mut v = 0u32;
        for _ in 0..n {
            let byte = *self.b.get(self.pos / 8)?;
            v = (v << 1) | ((byte >> (7 - self.pos % 8)) & 1) as u32;
            self.pos += 1;
        }
        Some(v)
    }
}

fn parity_ok(w: u32) -> bool {
    let b8 = (w >> 8) & 1;
    let ones = (w & 0xff).count_ones() & 1;
    b8 == ones && (w >> 9) & 1 == 1 - b8
}

/// Les paquets d'une charge utile ST 2110-40 (après l'en-tête RTP fixe et ses extensions).
pub fn parse(p: &[u8]) -> Option<(u8, Vec<AncPacket>)> {
    // Extended Sequence Number (16), Length (16), ANC_Count (8), F (2), reserved (22).
    if p.len() < 8 {
        return None;
    }
    let count = p[4];
    let field = p[5] >> 6;
    let mut b = Bits { b: &p[8..], pos: 0 };
    let mut out = Vec::new();
    for _ in 0..count {
        let c = b.get(1)? == 1;
        let line = b.get(11)? as u16;
        let offset = b.get(12)? as u16;
        let s = b.get(1)? == 1;
        let stream = b.get(7)? as u8;
        let did = b.get(10)?;
        let sdid = b.get(10)?;
        let dc = b.get(10)?;
        let n = (dc & 0xff) as usize;
        let mut sum = (did & 0x1ff) + (sdid & 0x1ff) + (dc & 0x1ff);
        let mut udw = Vec::with_capacity(n);
        for _ in 0..n {
            let w = b.get(10)?;
            sum += w & 0x1ff;
            udw.push(w as u8);
        }
        let cs = b.get(10)?;
        let sum = sum & 0x1ff;
        let checksum_ok = cs & 0x1ff == sum && (cs >> 9) & 1 == 1 - ((cs >> 8) & 1);
        // Aligné sur 32 bits.
        let rem = (b.pos) % 32;
        if rem != 0 {
            b.pos += 32 - rem;
        }
        out.push(AncPacket {
            c,
            line,
            offset,
            stream: s.then_some(stream),
            did: did as u8,
            sdid: sdid as u8,
            udw,
            parity_ok: parity_ok(did) && parity_ok(sdid) && parity_ok(dc),
            checksum_ok,
        });
    }
    Some((field, out))
}

/// Le nom d'un décodeur du registre, pour la table.
fn name_of(id: &str) -> &'static str {
    match id {
        "atc" => "Timecode (ATC)",
        "cdp" => "CEA-708 (CDP)",
        "cea608" => "CEA-608",
        "st352" => "Payload ID",
        "scte104" => "SCTE-104",
        "afd" => "AFD and Bar Data",
        "st2031" => "VBI data (ST 2031)",
        "st2108" => "HDR/WCG metadata",
        "op47" => "OP-47 Teletext (SDP)",
        "edh" => "EDH",
        "service_id" => "Service identifier",
        "st272" | "st299" => "Embedded audio",
        _ => "Unknown",
    }
}

#[derive(Default)]
struct Kind {
    count: u64,
    checksum: u64,
    parity: u64,
    first_ms: i64,
    last_ms: i64,
    /// Les arrivées de la dernière seconde (pour la cadence).
    recent: std::collections::VecDeque<i64>,
    last: Option<AncPacket>,
}

/// Ce qu'un flux ANC a porté : un type par (DID, SDID, ligne, canal).
#[derive(Default)]
pub struct AncFlow {
    kinds: BTreeMap<(u8, u8, u16, bool), Kind>,
    pub packets: u64,
    pub malformed: u64,
    pub fields: [u64; 4],
}

impl AncFlow {
    /// Une charge utile RFC 8331 reçue à `ms` (heure du serveur).
    pub fn push(&mut self, payload: &[u8], ms: i64) {
        let Some((field, list)) = parse(payload) else {
            self.malformed += 1;
            return;
        };
        self.fields[field as usize & 3] += 1;
        for a in list {
            self.packets += 1;
            let k = self.kinds.entry((a.did, a.sdid, a.line, a.c)).or_default();
            if k.count == 0 {
                k.first_ms = ms;
            }
            k.count += 1;
            k.last_ms = ms;
            k.checksum += !a.checksum_ok as u64;
            k.parity += !a.parity_ok as u64;
            k.recent.push_back(ms);
            while k.recent.front().is_some_and(|t| ms - t > 1000) {
                k.recent.pop_front();
            }
            k.last = Some(a);
        }
    }

    /// La table des types, décodés par le registre (profil `profile`), à `now` (ms) ; et les
    /// paquets que le registre ne connaît pas (candidats SR Live, montrés bruts).
    pub fn snapshot(&self, now: i64, profile: &str) -> (Vec<Value>, Vec<Value>) {
        let (mut rows, mut unknown) = (Vec::new(), Vec::new());
        for ((did, sdid, line, c), k) in &self.kinds {
            let Some(a) = &k.last else { continue };
            let input = AncInput {
                transport: "ST2110-40".into(),
                kind: AncKind::Anc,
                did: Some(*did as u32),
                sdid: Some(*sdid as u32),
                data: a.udw.iter().map(|&x| x as u32).collect(),
                sd: None,
                line: Some(*line as u32),
                word_length: None,
                timestamp_ns: ((k.last_ms.max(0) as u128) * 1_000_000).to_string(),
            };
            let r = decode_anc(&input, profile, crate::caps::catalog());
            let stale = now - k.last_ms > 1000;
            let rate = if stale { 0 } else { k.recent.len() };
            let row = json!({
                "did": did,
                "sdid": sdid,
                "line": line,
                "c": if *c { "C" } else { "Y" },
                "offset": a.offset,
                "stream": a.stream,
                "decoder": r.decoder,
                "family": r.family,
                "name": r.decoder.as_deref().map(name_of),
                "result": r.result,
                "diagnostic": r.diagnostic,
                "decoded": r.decoded,
                "proof": r.proof,
                "count": k.count,
                "ratePerS": rate,
                "checksumErrors": k.checksum,
                "parityErrors": k.parity,
                "firstAt": k.first_ms,
                "lastAt": k.last_ms,
                "udw": a.udw,
            });
            if r.decoder.is_none() {
                let mut u = row.clone();
                u["diagnostic"] = json!("format_not_published");
                u["note"] = json!("DID/SDID not in the registry: SR Live and other unpublished formats are shown raw");
                unknown.push(u);
            }
            rows.push(row);
        }
        (rows, unknown)
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Un mot de 10 bits avec ses parités (b8 = parité paire de b0–b7, b9 = !b8).
    fn w10(v: u8) -> u32 {
        let p = v.count_ones() & 1;
        v as u32 | (p << 8) | ((1 - p) << 9)
    }

    struct Put {
        b: Vec<u8>,
        n: usize,
    }
    impl Put {
        fn put(&mut self, v: u32, bits: usize) {
            for i in (0..bits).rev() {
                if self.n.is_multiple_of(8) {
                    self.b.push(0);
                }
                if (v >> i) & 1 == 1 {
                    let k = self.b.len() - 1;
                    self.b[k] |= 1 << (7 - self.n % 8);
                }
                self.n += 1;
            }
        }
    }

    /// Une charge utile RFC 8331 (sans l'en-tête RTP) portant ces paquets (DID, SDID, ligne, UDW).
    pub fn payload(pk: &[(u8, u8, u16, Vec<u8>)], bad_checksum: bool) -> Vec<u8> {
        let mut p = Put {
            b: Vec::new(),
            n: 0,
        };
        for (did, sdid, line, udw) in pk {
            p.put(0, 1);
            p.put(*line as u32, 11);
            p.put(0xfff, 12);
            p.put(0, 1);
            p.put(0, 7);
            let words: Vec<u32> = [w10(*did), w10(*sdid), w10(udw.len() as u8)]
                .into_iter()
                .chain(udw.iter().map(|&u| w10(u)))
                .collect();
            let mut sum = 0u32;
            for w in &words {
                p.put(*w, 10);
                sum += w & 0x1ff;
            }
            let sum = (sum & 0x1ff) ^ bad_checksum as u32;
            let b8 = (sum >> 8) & 1;
            p.put(sum | (1 - b8) << 9, 10);
            while !p.n.is_multiple_of(32) {
                p.put(0, 1);
            }
        }
        let mut out = vec![0, 1, 0, 0, pk.len() as u8, 0, 0, 0];
        let len = p.b.len() as u16;
        out[2..4].copy_from_slice(&len.to_be_bytes());
        out.extend(p.b);
        out
    }

    /// Un timecode ATC (ST 12-2) : 10:20:30:12 dans les quartets hauts des 16 mots.
    pub fn atc_udw() -> Vec<u8> {
        let digits = [2u8, 1, 0, 3, 0, 2, 0, 1]; // trames, secondes, minutes, heures (unités, dizaines)
        let mut u = vec![0u8; 16];
        for (i, d) in digits.iter().enumerate() {
            u[i * 2] = d << 4;
        }
        u
    }

    #[test]
    fn rfc8331_packets_are_read_and_decoded() {
        let p = payload(
            &[
                (0x60, 0x60, 9, atc_udw()),
                (0x51, 0x51, 12, vec![1, 2, 3, 4, 5]),
            ],
            false,
        );
        let (_, list) = parse(&p).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!((list[0].did, list[0].sdid, list[0].line), (0x60, 0x60, 9));
        assert!(list[0].checksum_ok && list[0].parity_ok);
        assert_eq!(list[1].udw, vec![1, 2, 3, 4, 5]);
        let mut f = AncFlow::default();
        f.push(&p, 1000);
        f.push(&p, 1020);
        let (rows, unknown) = f.snapshot(1500, "TECH_SPECS");
        assert_eq!(rows.len(), 2);
        let atc = rows.iter().find(|r| r["did"] == 0x60).unwrap();
        assert_eq!(atc["decoder"], "atc");
        assert_eq!(atc["decoded"]["timecode"], "10:20:30:12");
        assert_eq!(atc["count"], 2);
        assert_eq!(atc["ratePerS"], 2);
        // Le paquet 0x51/0x51 n'est pas au registre : brut, « format non publié ».
        assert_eq!(unknown.len(), 1);
        assert_eq!(unknown[0]["diagnostic"], "format_not_published");
        assert_eq!(unknown[0]["udw"], json!([1, 2, 3, 4, 5]));
    }

    #[test]
    fn bad_checksum_and_truncation_are_counted() {
        let p = payload(&[(0x61, 0x02, 11, vec![0x80, 0x94, 0x2c])], true);
        let mut f = AncFlow::default();
        f.push(&p, 0);
        let (rows, _) = f.snapshot(10, "TECH_SPECS");
        assert_eq!(rows[0]["checksumErrors"], 1);
        assert_eq!(rows[0]["decoder"], "cea608");
        // Coupé au milieu d'un paquet : mal formé.
        f.push(&p[..10], 20);
        assert_eq!(f.malformed, 1);
    }
}
