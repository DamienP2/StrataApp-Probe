//! Les horloges PTP voisines (IEEE 1588-2008, profil ST 2059-2), écoutées sur les ports UDP
//! 319 (évènements : Sync, Delay_Req) et 320 (général : Announce, Follow_Up, Delay_Resp) : une
//! ligne par port émetteur (clockIdentity + numéro de port) et par domaine, avec les attributs de
//! son Announce et la comparaison des jeux de données du BMCA (IEEE 1588 §9.3.4) par domaine.
//! L'écart de temps (« Time Delta ») est l'horodatage d'origine du Sync (ou du Follow_Up) moins
//! son heure d'arrivée : une mesure absolue, `None` sans verrouillage PTP local.
use serde::Serialize;
use std::collections::HashMap;

pub const MSG_SYNC: u8 = 0x0;
pub const MSG_FOLLOW_UP: u8 = 0x8;
pub const MSG_ANNOUNCE: u8 = 0xb;

/// L'en-tête commun d'un message PTPv2.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Header {
    pub msg_type: u8,
    pub version: u8,
    pub length: u16,
    pub domain: u8,
    pub two_step: bool,
    pub correction_ns: i64,
    pub clock: [u8; 8],
    pub port: u16,
    pub seq: u16,
    pub log_interval: i8,
}

pub fn header(p: &[u8]) -> Option<Header> {
    if p.len() < 34 || p[1] & 0x0f != 2 {
        return None;
    }
    let mut clock = [0u8; 8];
    clock.copy_from_slice(&p[20..28]);
    let corr = i64::from_be_bytes(p[8..16].try_into().ok()?);
    Some(Header {
        msg_type: p[0] & 0x0f,
        version: p[1] & 0x0f,
        length: u16::from_be_bytes([p[2], p[3]]),
        domain: p[4],
        two_step: p[6] & 0x02 != 0,
        correction_ns: corr >> 16,
        clock,
        port: u16::from_be_bytes([p[28], p[29]]),
        seq: u16::from_be_bytes([p[30], p[31]]),
        log_interval: p[33] as i8,
    })
}

/// Un horodatage PTP (48 bits de secondes, 32 de nanosecondes) en ns.
pub fn timestamp(b: &[u8]) -> Option<u64> {
    if b.len() < 10 {
        return None;
    }
    let s = u64::from_be_bytes([0, 0, b[0], b[1], b[2], b[3], b[4], b[5]]);
    let ns = u32::from_be_bytes([b[6], b[7], b[8], b[9]]) as u64;
    Some(s * 1_000_000_000 + ns)
}

/// Le corps d'un Announce.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Announce {
    pub utc_offset: i16,
    pub priority1: u8,
    pub clock_class: u8,
    pub accuracy: u8,
    pub variance: u16,
    pub priority2: u8,
    #[serde(serialize_with = "ser_id")]
    pub grandmaster: [u8; 8],
    pub steps_removed: u16,
    pub time_source: u8,
}

pub fn announce(p: &[u8]) -> Option<Announce> {
    if p.len() < 64 {
        return None;
    }
    let mut gm = [0u8; 8];
    gm.copy_from_slice(&p[53..61]);
    Some(Announce {
        utc_offset: i16::from_be_bytes([p[44], p[45]]),
        priority1: p[47],
        clock_class: p[48],
        accuracy: p[49],
        variance: u16::from_be_bytes([p[50], p[51]]),
        priority2: p[52],
        grandmaster: gm,
        steps_removed: u16::from_be_bytes([p[61], p[62]]),
        time_source: p[63],
    })
}

pub fn clock_id(c: &[u8; 8]) -> String {
    c.iter()
        .map(|b| format!("{b:02x}"))
        .collect::<Vec<_>>()
        .join(":")
}

fn ser_id<S: serde::Serializer>(c: &[u8; 8], s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&clock_id(c))
}

/// La précision annoncée (IEEE 1588-2008 tableau 6).
pub fn accuracy_text(a: u8) -> Option<&'static str> {
    Some(match a {
        0x20 => "25 ns",
        0x21 => "100 ns",
        0x22 => "250 ns",
        0x23 => "1 µs",
        0x24 => "2.5 µs",
        0x25 => "10 µs",
        0x26 => "25 µs",
        0x27 => "100 µs",
        0x28 => "250 µs",
        0x29 => "1 ms",
        0x2a => "2.5 ms",
        0x2b => "10 ms",
        0x2c => "25 ms",
        0x2d => "100 ms",
        0x2e => "250 ms",
        0x2f => "1 s",
        0x30 => "10 s",
        0x31 => "> 10 s",
        0xfe => "unknown",
        _ => return None,
    })
}

/// La source de temps (IEEE 1588-2008 tableau 7).
pub fn time_source_text(t: u8) -> Option<&'static str> {
    Some(match t {
        0x10 => "Atomic clock",
        0x20 => "GPS",
        0x30 => "Terrestrial radio",
        0x40 => "PTP",
        0x50 => "NTP",
        0x60 => "Hand set",
        0x90 => "Other",
        0xa0 => "Internal oscillator",
        _ => return None,
    })
}

/// Le constructeur d'une clockIdentity dérivée d'une adresse MAC (EUI-64 : OUI en tête). Seuls
/// des OUI attribués publiquement (registre IEEE) ; sinon None.
pub fn vendor(c: &[u8; 8]) -> Option<&'static str> {
    Some(match [c[0], c[1], c[2]] {
        [0xec, 0x46, 0x70] => "Meinberg",
        [0x44, 0x4c, 0xa8] | [0x28, 0x99, 0x3a] | [0x00, 0x1c, 0x73] => "Arista Networks",
        [0xb8, 0x59, 0x9f] | [0x98, 0x03, 0x9b] | [0x0c, 0x42, 0xa1] | [0x00, 0x02, 0xc9] => {
            "Mellanox (NVIDIA)"
        }
        [0x00, 0x1d, 0xc1] => "Audinate",
        [0x00, 0x02, 0xc5] => "Evertz",
        [0x08, 0x00, 0x11] => "Tektronix",
        [0x00, 0x1b, 0x21] | [0x3c, 0xfd, 0xfe] | [0xa0, 0x36, 0x9f] | [0xb4, 0x96, 0x91] => {
            "Intel"
        }
        _ => return None,
    })
}

/// Un port PTP vu sur le réseau.
#[derive(Clone, Debug)]
pub struct Neighbor {
    pub domain: u8,
    pub clock: [u8; 8],
    pub port: u16,
    pub iface: String,
    pub src_ip: String,
    pub announce: Option<Announce>,
    pub announce_log: i8,
    pub sync_log: Option<i8>,
    pub two_step: bool,
    pub last_announce: Option<u64>,
    pub last_sync: Option<u64>,
    pub announces: u64,
    pub syncs: u64,
    /// Sync à deux temps en attente de son Follow_Up : (seq, arrivée ns TAI, correction).
    pending: Option<(u16, u64, i64)>,
    pub delta_ns: Option<i64>,
}

/// Les jeux de données comparés par le BMCA (IEEE 1588 §9.3.4) : plus petit = meilleur.
type Rank = (u8, u8, u8, u16, u8, [u8; 8], u16, [u8; 8], u16);

fn rank(n: &Neighbor) -> Option<Rank> {
    let a = n.announce?;
    Some((
        a.priority1,
        a.clock_class,
        a.accuracy,
        a.variance,
        a.priority2,
        a.grandmaster,
        a.steps_removed,
        n.clock,
        n.port,
    ))
}

/// La table des voisins.
#[derive(Default)]
pub struct Table {
    pub rows: HashMap<(u8, [u8; 8], u16, String), Neighbor>,
}

/// Un message reçu : charge utile UDP, interface, adresse source, arrivée (ns TAI), PTP local
/// verrouillé.
pub struct Rx<'a> {
    pub payload: &'a [u8],
    pub iface: &'a str,
    pub src_ip: String,
    pub at: u64,
    pub locked: bool,
}

impl Table {
    pub fn push(&mut self, rx: Rx) {
        let Some(h) = header(rx.payload) else { return };
        if !matches!(h.msg_type, MSG_SYNC | MSG_ANNOUNCE | MSG_FOLLOW_UP) {
            return;
        }
        let key = (h.domain, h.clock, h.port, rx.iface.to_string());
        let n = self.rows.entry(key).or_insert_with(|| Neighbor {
            domain: h.domain,
            clock: h.clock,
            port: h.port,
            iface: rx.iface.to_string(),
            src_ip: rx.src_ip.clone(),
            announce: None,
            announce_log: 0,
            sync_log: None,
            two_step: false,
            last_announce: None,
            last_sync: None,
            announces: 0,
            syncs: 0,
            pending: None,
            delta_ns: None,
        });
        n.src_ip = rx.src_ip;
        let origin = |p: &[u8]| timestamp(p.get(34..44)?);
        match h.msg_type {
            MSG_ANNOUNCE => {
                if let Some(a) = announce(rx.payload) {
                    n.announce = Some(a);
                    n.announce_log = h.log_interval;
                    n.last_announce = Some(rx.at);
                    n.announces += 1;
                }
            }
            MSG_SYNC => {
                n.syncs += 1;
                n.last_sync = Some(rx.at);
                n.sync_log = Some(h.log_interval);
                n.two_step = h.two_step;
                if h.two_step {
                    n.pending = Some((h.seq, rx.at, h.correction_ns));
                } else if let Some(o) = origin(rx.payload) {
                    n.delta_ns = rx.locked.then(|| o as i64 + h.correction_ns - rx.at as i64);
                }
            }
            _ => {
                if let (Some((seq, at, c)), Some(o)) = (n.pending, origin(rx.payload)) {
                    if seq == h.seq {
                        n.delta_ns = rx
                            .locked
                            .then(|| o as i64 + c + h.correction_ns - at as i64);
                        n.pending = None;
                    }
                }
            }
        }
    }

    /// Les lignes, avec l'état du BMCA par domaine, à l'instant `now` (ns TAI).
    pub fn snapshot(&mut self, now: u64) -> Vec<serde_json::Value> {
        // Oubliées après 60 s de silence.
        self.rows.retain(|_, n| {
            now.saturating_sub(n.last_announce.max(n.last_sync).unwrap_or(0)) < 60_000_000_000
        });
        let timeout = |n: &Neighbor| {
            // 3 intervalles d'Announce (IEEE 1588 announceReceiptTimeout par défaut).
            let iv = 2f64.powi(n.announce_log as i32) * 3.0;
            n.last_announce
                .is_none_or(|t| now.saturating_sub(t) as f64 > iv.max(0.125) * 1e9)
        };
        let mut best: HashMap<u8, (_, [u8; 8], u16)> = HashMap::new();
        for n in self.rows.values() {
            if timeout(n) {
                continue;
            }
            if let Some(r) = rank(n) {
                let e = best.entry(n.domain).or_insert((r, n.clock, n.port));
                if r < e.0 {
                    *e = (r, n.clock, n.port);
                }
            }
        }
        let mut v: Vec<&Neighbor> = self.rows.values().collect();
        v.sort_by_key(|n| (n.domain, rank(n), n.iface.clone()));
        v.into_iter()
            .map(|n| {
                let state = if n.announce.is_none() {
                    "listening"
                } else if timeout(n) {
                    "timeout"
                } else if best
                    .get(&n.domain)
                    .is_some_and(|b| b.1 == n.clock && b.2 == n.port)
                {
                    "best"
                } else {
                    "candidate"
                };
                let a = n.announce;
                let role = a.map(|a| {
                    if a.steps_removed == 0 && a.grandmaster == n.clock {
                        "Grandmaster"
                    } else {
                        "Boundary"
                    }
                });
                let age = |t: Option<u64>| t.map(|t| now.saturating_sub(t) / 1_000_000);
                serde_json::json!({
                    "domain": n.domain,
                    "clockIdentity": clock_id(&n.clock),
                    "port": n.port,
                    "vendor": vendor(&n.clock),
                    "interface": n.iface,
                    "srcIp": n.src_ip,
                    "grandmaster": a.map(|a| clock_id(&a.grandmaster)),
                    "gmVendor": a.and_then(|a| vendor(&a.grandmaster)),
                    "priority1": a.map(|a| a.priority1),
                    "priority2": a.map(|a| a.priority2),
                    "clockClass": a.map(|a| a.clock_class),
                    "accuracy": a.map(|a| a.accuracy),
                    "accuracyText": a.and_then(|a| accuracy_text(a.accuracy)),
                    "variance": a.map(|a| a.variance),
                    "stepsRemoved": a.map(|a| a.steps_removed),
                    "timeSource": a.map(|a| a.time_source),
                    "timeSourceText": a.and_then(|a| time_source_text(a.time_source)),
                    "utcOffset": a.map(|a| a.utc_offset),
                    "role": role,
                    "state": state,
                    "announceLogInterval": n.announce_log,
                    "syncLogInterval": n.sync_log,
                    "twoStep": n.two_step,
                    "announces": n.announces,
                    "syncs": n.syncs,
                    "announceAgeMs": age(n.last_announce),
                    "syncAgeMs": age(n.last_sync),
                    "timeDeltaNs": n.delta_ns,
                })
            })
            .collect()
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Un Announce PTPv2 (64 octets).
    pub fn announce_msg(
        domain: u8,
        clock: [u8; 8],
        p1: u8,
        class: u8,
        gm: [u8; 8],
        steps: u16,
    ) -> Vec<u8> {
        let mut p = vec![0u8; 64];
        p[0] = MSG_ANNOUNCE;
        p[1] = 2;
        p[2..4].copy_from_slice(&64u16.to_be_bytes());
        p[4] = domain;
        p[20..28].copy_from_slice(&clock);
        p[28..30].copy_from_slice(&1u16.to_be_bytes());
        p[33] = 0xfe; // logMessageInterval -2 (4 Announce/s)
        p[44..46].copy_from_slice(&37i16.to_be_bytes());
        p[47] = p1;
        p[48] = class;
        p[49] = 0x21;
        p[50..52].copy_from_slice(&0x4e5du16.to_be_bytes());
        p[52] = 128;
        p[53..61].copy_from_slice(&gm);
        p[61..63].copy_from_slice(&steps.to_be_bytes());
        p[63] = 0x20;
        p
    }

    pub fn sync_msg(
        domain: u8,
        clock: [u8; 8],
        seq: u16,
        two_step: bool,
        origin_ns: u64,
    ) -> Vec<u8> {
        let mut p = vec![0u8; 44];
        p[0] = MSG_SYNC;
        p[1] = 2;
        p[4] = domain;
        p[6] = if two_step { 2 } else { 0 };
        p[20..28].copy_from_slice(&clock);
        p[28..30].copy_from_slice(&1u16.to_be_bytes());
        p[30..32].copy_from_slice(&seq.to_be_bytes());
        p[33] = 0xfd;
        if !two_step {
            let s = origin_ns / 1_000_000_000;
            p[34..40].copy_from_slice(&s.to_be_bytes()[2..]);
            p[40..44].copy_from_slice(&((origin_ns % 1_000_000_000) as u32).to_be_bytes());
        }
        p
    }

    fn follow_up(domain: u8, clock: [u8; 8], seq: u16, origin_ns: u64) -> Vec<u8> {
        let mut p = sync_msg(domain, clock, seq, false, origin_ns);
        p[0] = MSG_FOLLOW_UP;
        p
    }

    const GM: [u8; 8] = [0xec, 0x46, 0x70, 0xff, 0xfe, 0x0a, 0x1b, 0x2c];
    const BC: [u8; 8] = [0x44, 0x4c, 0xa8, 0xff, 0xfe, 0x2b, 0x9e, 0x01];
    const GM2: [u8; 8] = [0x00, 0x1d, 0xc1, 0xff, 0xfe, 0x5e, 0x33, 0x10];

    #[test]
    fn announce_is_parsed() {
        let p = announce_msg(127, BC, 128, 6, GM, 1);
        let h = header(&p).unwrap();
        assert_eq!(
            (h.msg_type, h.domain, h.port, h.log_interval),
            (MSG_ANNOUNCE, 127, 1, -2)
        );
        let a = announce(&p).unwrap();
        assert_eq!(
            (
                a.priority1,
                a.clock_class,
                a.accuracy,
                a.steps_removed,
                a.time_source
            ),
            (128, 6, 0x21, 1, 0x20)
        );
        assert_eq!(clock_id(&a.grandmaster), "ec:46:70:ff:fe:0a:1b:2c");
        assert_eq!(vendor(&a.grandmaster), Some("Meinberg"));
        assert_eq!(accuracy_text(0x21), Some("100 ns"));
        assert!(header(&p[..20]).is_none());
    }

    #[test]
    fn bmca_picks_the_best_and_times_out() {
        let mut t = Table::default();
        let s = 1_000_000_000u64;
        fn rx<'a>(p: &'a [u8], iface: &'a str, at: u64) -> Rx<'a> {
            Rx {
                payload: p,
                iface,
                src_ip: "10.0.0.1".into(),
                at,
                locked: true,
            }
        }
        // Un Boundary Clock (GM Meinberg, p1 128) et un GM de secours (p1 129) sur le même domaine.
        let a1 = announce_msg(127, BC, 128, 6, GM, 1);
        let a2 = announce_msg(127, GM2, 129, 6, GM2, 0);
        t.push(rx(&a1, "ens2f0", 10 * s));
        t.push(rx(&a2, "ens2f1", 10 * s));
        // Un Sync à un temps : écart = origine − arrivée.
        t.push(rx(
            &sync_msg(127, BC, 7, false, 10 * s + 500),
            "ens2f0",
            10 * s + 1_700,
        ));
        // Un Sync à deux temps et son Follow_Up.
        t.push(rx(
            &sync_msg(127, GM2, 9, true, 0),
            "ens2f1",
            10 * s + 2_000,
        ));
        t.push(rx(
            &follow_up(127, GM2, 9, 10 * s + 1_000),
            "ens2f1",
            10 * s + 3_000,
        ));
        let rows = t.snapshot(10 * s + 100_000);
        assert_eq!(rows.len(), 2);
        let bc = rows
            .iter()
            .find(|r| r["clockIdentity"] == clock_id(&BC))
            .unwrap();
        assert_eq!(bc["state"], "best");
        assert_eq!(bc["role"], "Boundary");
        assert_eq!(bc["timeDeltaNs"], -1200);
        assert_eq!(bc["grandmaster"], clock_id(&GM));
        let gm2 = rows
            .iter()
            .find(|r| r["clockIdentity"] == clock_id(&GM2))
            .unwrap();
        assert_eq!(gm2["state"], "candidate");
        assert_eq!(gm2["role"], "Grandmaster");
        assert_eq!(gm2["timeDeltaNs"], -1000);
        assert_eq!(gm2["twoStep"], true);
        // Plus d'Announce du Boundary Clock pendant 1 s (> 3 × 250 ms) : timeout, l'autre devient le meilleur.
        t.push(rx(&a2, "ens2f1", 11 * s));
        let rows = t.snapshot(11 * s + 1000);
        let bc = rows
            .iter()
            .find(|r| r["clockIdentity"] == clock_id(&BC))
            .unwrap();
        assert_eq!(bc["state"], "timeout");
        let gm2 = rows
            .iter()
            .find(|r| r["clockIdentity"] == clock_id(&GM2))
            .unwrap();
        assert_eq!(gm2["state"], "best");
    }

    #[test]
    fn delta_is_null_without_lock() {
        let mut t = Table::default();
        let p = sync_msg(0, BC, 1, false, 5_000);
        t.push(Rx {
            payload: &p,
            iface: "lo",
            src_ip: "x".into(),
            at: 6_000,
            locked: false,
        });
        let rows = t.snapshot(7_000);
        assert!(rows[0]["timeDeltaNs"].is_null());
        assert_eq!(rows[0]["state"], "listening");
    }
}
