//! Les sous-titres lus dans les données ANC : CEA-608 et CEA-708 (paquets CDP, SMPTE ST 334),
//! télétexte OP-47 (SDP, SMPTE RDD 8). Pour chacun : ce qui est à l'écran, en place, et le journal
//! de ce qui est arrivé.

use crate::captions::Decoder as Cea608;
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::time::{Duration, Instant};

/// Une ligne à l'écran : sa rangée, sa colonne, son texte.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Line {
    pub row: u8,
    pub col: u8,
    pub text: String,
}

/// Les lignes non vides d'une grille de caractères, en place.
pub fn lines_of<'a>(rows: impl Iterator<Item = (u8, &'a str)>) -> Vec<Line> {
    rows.filter_map(|(row, t)| {
        let text = t.trim();
        (!text.is_empty()).then(|| Line {
            row,
            col: t.chars().take_while(|c| *c == ' ').count() as u8,
            text: text.to_string(),
        })
    })
    .collect()
}

/// Une donnée arrivée.
struct Entry {
    n: u64,
    /// L'heure d'arrivée (ms) et le timecode de la source (vide sans).
    at: i64,
    tc: String,
    bytes: String,
    text: String,
    err: Option<&'static str>,
}

/// Un service : son journal et ses défauts de la dernière minute.
#[derive(Default)]
struct Service {
    seen: Option<Instant>,
    n: u64,
    log: VecDeque<Entry>,
    parity: VecDeque<Instant>,
}

const LOG: usize = 80;
const MINUTE: Duration = Duration::from_secs(60);

impl Service {
    fn add(&mut self, tc: &str, bytes: &[u8], text: String, err: Option<&'static str>) {
        let mut b: Vec<String> = bytes.iter().take(12).map(|x| format!("{x:02X}")).collect();
        if bytes.len() > 12 {
            b.push("…".into());
        }
        if err == Some("parity") {
            self.parity.push_back(Instant::now());
        }
        self.n += 1;
        self.log.push_front(Entry {
            n: self.n,
            at: jiff::Timestamp::now().as_millisecond(),
            tc: tc.into(),
            bytes: if b.is_empty() {
                "– –".into()
            } else {
                b.join(" ")
            },
            text,
            err,
        });
        self.log.truncate(LOG);
    }

    fn on(&self) -> bool {
        self.seen
            .is_some_and(|t| t.elapsed() < Duration::from_secs(5))
    }
}

/// Les paquets perdus de la dernière minute.
fn recent(q: &VecDeque<Instant>) -> usize {
    q.iter().filter(|t| t.elapsed() < MINUTE).count()
}

fn prune(q: &mut VecDeque<Instant>) {
    while q.front().is_some_and(|t| t.elapsed() >= MINUTE) {
        q.pop_front();
    }
}

#[derive(Default)]
pub struct Captions {
    s608: Service,
    s708: Service,
    s47: Service,
    d608: Cea608,
    d708: Cea708,
    d47: Teletext,
    /// Le compteur des CDP : un trou est un paquet perdu.
    counter: Option<u16>,
    missing: VecDeque<Instant>,
}

impl Captions {
    /// Un paquet ANC (les autres DID / SDID sont ignorés) ; `tc` : le timecode de la source.
    pub fn push(&mut self, did: u8, sdid: u8, udw: &[u8], tc: &str) {
        match (did, sdid) {
            (0x61, 0x01) => self.cdp(udw, tc),
            (0x61, 0x02) => {
                for (a, b) in crate::captions::field1_pairs(sdid, udw) {
                    self.pair(a, b, tc);
                }
            }
            (0x43, 0x02) => {
                for line in sdp_lines(udw) {
                    let Some((bytes, text, bad)) = self.d47.push(line) else {
                        continue;
                    };
                    self.s47.seen = Some(Instant::now());
                    self.s47.add(tc, &bytes, text, bad.then_some("parity"));
                }
            }
            _ => {}
        }
        prune(&mut self.missing);
        prune(&mut self.s608.parity);
        prune(&mut self.s47.parity);
    }

    fn cdp(&mut self, udw: &[u8], tc: &str) {
        if udw.len() < 7 || udw[..2] != [0x96, 0x69] {
            return;
        }
        let n = u16::from_be_bytes([udw[5], udw[6]]);
        let lost = self
            .counter
            .map_or(0, |c| n.wrapping_sub(c).wrapping_sub(1));
        self.counter = Some(n);
        // Un saut plus grand : une autre source, pas des pertes.
        if (1..100).contains(&lost) {
            for _ in 0..lost {
                self.missing.push_back(Instant::now());
            }
            for s in [&mut self.s608, &mut self.s708] {
                if s.on() {
                    s.add(
                        tc,
                        &[],
                        format!("{lost} ANC packet(s) missing"),
                        Some("missing"),
                    );
                }
            }
            self.d708.lost();
        }
        for (a, b) in crate::captions::field1_pairs(0x01, udw) {
            self.pair(a, b, tc);
        }
        for (start, a, b) in crate::captions::dtvcc_pairs(udw) {
            self.s708.seen = Some(Instant::now());
            for (bytes, text) in self.d708.push(start, a, b) {
                self.s708.add(tc, &bytes, text, None);
            }
        }
    }

    fn pair(&mut self, a: u8, b: u8, tc: &str) {
        self.s608.seen = Some(Instant::now());
        if (a & 0x7f, b & 0x7f) == (0, 0) {
            return;
        }
        let bad = a.count_ones().is_multiple_of(2) || b.count_ones().is_multiple_of(2);
        self.s608
            .add(tc, &[a, b], name608(a, b), bad.then_some("parity"));
        // CEA-608 : un caractère à la parité fausse s'affiche en pavé plein, une commande est ignorée.
        let fix = |x: u8| {
            if x.count_ones().is_multiple_of(2) {
                0x7f
            } else {
                x
            }
        };
        if (0x10..0x20).contains(&(a & 0x7f)) {
            if !bad {
                self.d608.push(a, b);
            }
        } else {
            self.d608.push(fix(a), fix(b));
        }
    }

    fn services(&self) -> [(&'static str, &Service, Vec<Line>); 3] {
        [
            ("608", &self.s608, self.d608.lines()),
            ("708", &self.s708, self.d708.lines()),
            ("op47", &self.s47, self.d47.lines()),
        ]
    }

    /// Ce qui est à l'écran, par service présent.
    pub fn screens(&self) -> Value {
        self.services()
            .into_iter()
            .filter(|(_, s, _)| s.on())
            .map(|(k, _, l)| (k.to_string(), json!(l)))
            .collect::<serde_json::Map<_, _>>()
            .into()
    }

    /// Les lignes du premier service présent qui en a.
    pub fn text(&self) -> Vec<String> {
        self.services()
            .into_iter()
            .filter(|(_, s, l)| s.on() && !l.is_empty())
            .map(|(_, _, l)| l.into_iter().map(|x| x.text).collect())
            .next()
            .unwrap_or_default()
    }

    pub fn log(&self, service: &str) -> Value {
        let Some((_, s, lines)) = self.services().into_iter().find(|(k, ..)| *k == service) else {
            return Value::Null;
        };
        json!({
            "on": s.on(),
            "lines": lines,
            "page": (service == "op47").then_some(self.d47.page).flatten().map(|p| format!("{p:X}")),
            "parity": recent(&s.parity),
            "missing": (service != "op47").then(|| recent(&self.missing)),
            "rows": s.log.iter().map(|e| json!({ "n": e.n, "at": e.at, "tc": e.tc, "bytes": e.bytes, "text": e.text, "err": e.err })).collect::<Vec<_>>(),
        })
    }
}

/// Le nom d'une paire 608 du champ 1.
fn name608(a: u8, b: u8) -> String {
    let (x, y) = (a & 0x7f, b & 0x7f);
    if x >= 0x20 {
        let c = |v: u8, raw: u8| match raw.count_ones() % 2 {
            0 => "▮".to_string(),
            _ if v < 0x20 => String::new(),
            _ => crate::captions::base_char(v).to_string(),
        };
        return format!("\"{}{}\"", c(x, a), c(y, b));
    }
    if x >= 0x18 {
        return "CC2".into();
    }
    match (x, y) {
        (0x14 | 0x15, 0x20) => "RCL  pop-on".into(),
        (0x14 | 0x15, 0x21) => "BS  backspace".into(),
        (0x14 | 0x15, 0x24) => "DER  delete to end of row".into(),
        (0x14 | 0x15, 0x25..=0x27) => format!("RU{}  roll-up", y - 0x23),
        (0x14 | 0x15, 0x29) => "RDC  paint-on".into(),
        (0x14 | 0x15, 0x2c) => "EDM  erase displayed".into(),
        (0x14 | 0x15, 0x2d) => "CR  carriage return".into(),
        (0x14 | 0x15, 0x2e) => "ENM  erase non-displayed".into(),
        (0x14 | 0x15, 0x2f) => "EOC  end of caption".into(),
        (0x17, 0x21..=0x23) => format!("TO{}  tab", y - 0x20),
        (0x11, 0x20..=0x2f) => "Mid-row style".into(),
        (0x11, 0x30..=0x3f) => format!("\"{}\"", crate::captions::special_char(y)),
        (0x12 | 0x13, 0x20..=0x3f) => format!("\"{}\"", crate::captions::extended_char(x, y)),
        (_, 0x40..=0x7f) => {
            let (row, col) = crate::captions::pac(x, y);
            format!("PAC  row {row}, col {col}")
        }
        _ => "–".into(),
    }
}

// ---------- CEA-708 ----------

#[derive(Clone, Default)]
struct Window {
    visible: bool,
    priority: u8,
    /// Le point d'ancrage : sa place dans l'écran (75 × 210, ou en %), et le coin de la fenêtre.
    relative: bool,
    av: u8,
    ah: u8,
    anchor: u8,
    rows: u8,
    cols: u8,
    /// Le texte par rangée de la fenêtre.
    text: Vec<Vec<char>>,
    row: usize,
    col: usize,
}

impl Window {
    fn clear(&mut self) {
        self.text = vec![Vec::new(); self.rows as usize];
        (self.row, self.col) = (0, 0);
    }

    fn put(&mut self, c: char) {
        let cols = self.cols as usize;
        let Some(l) = self.text.get_mut(self.row) else {
            return;
        };
        if self.col >= cols {
            return;
        }
        if l.len() <= self.col {
            l.resize(self.col + 1, ' ');
        }
        l[self.col] = c;
        self.col += 1;
    }

    fn cr(&mut self) {
        self.col = 0;
        if self.row + 1 < self.rows as usize {
            self.row += 1;
        } else if !self.text.is_empty() {
            // La dernière rangée : le texte monte.
            self.text.remove(0);
            self.text.push(Vec::new());
        }
    }
}

/// Le service 1 d'un flux DTVCC : les paquets, leurs blocs, les huit fenêtres.
#[derive(Default)]
pub struct Cea708 {
    packet: Vec<u8>,
    want: usize,
    seq: Option<u8>,
    windows: [Option<Window>; 8],
    current: usize,
}

type Said = (Vec<u8>, String);

impl Cea708 {
    /// Des paquets ANC perdus : celui en cours ne sera pas complet.
    fn lost(&mut self) {
        self.packet.clear();
        self.want = 0;
    }

    /// Deux octets DTVCC (`start` : le début d'un paquet) ; rend ce que le service 1 a dit.
    pub fn push(&mut self, start: bool, a: u8, b: u8) -> Vec<Said> {
        if start {
            self.packet.clear();
            let n = (a & 0x3f) as usize;
            self.want = if n == 0 { 128 } else { n * 2 };
        } else if self.want == 0 {
            return Vec::new();
        }
        self.packet.extend([a, b]);
        if self.packet.len() < self.want {
            return Vec::new();
        }
        let p = std::mem::take(&mut self.packet);
        let want = std::mem::replace(&mut self.want, 0);
        let p = &p[..want];
        self.seq = Some(p[0] >> 6);
        let mut out = Vec::new();
        let mut i = 1;
        while i < p.len() {
            let (mut service, n) = (p[i] >> 5, (p[i] & 0x1f) as usize);
            i += 1;
            if service == 7 && n > 0 {
                service = p.get(i).map_or(0, |x| x & 0x3f);
                i += 1;
            }
            if service == 0 || n == 0 {
                break;
            }
            let Some(block) = p.get(i..i + n) else { break };
            i += n;
            if service == 1 {
                self.block(block, &mut out);
            }
        }
        out
    }

    fn each(&mut self, mask: u8, mut f: impl FnMut(&mut Option<Window>)) {
        for (k, w) in self.windows.iter_mut().enumerate() {
            if mask >> k & 1 == 1 {
                f(w);
            }
        }
    }

    fn block(&mut self, b: &[u8], out: &mut Vec<Said>) {
        let mut i = 0;
        let mut text: Said = Default::default();
        while i < b.len() {
            let c = b[i];
            // La longueur de chaque code (CEA-708, § 7.1).
            let n = match c {
                0x10 => match b.get(i + 1) {
                    Some(0x08..=0x0f) => 3,
                    Some(0x10..=0x17) => 4,
                    Some(0x18..=0x1f) => 5,
                    Some(0x80..=0x87) => 6,
                    Some(0x88..=0x8f) => 7,
                    _ => 2,
                },
                0x11..=0x17 | 0x88..=0x8d => 2,
                0x18..=0x1f | 0x90 | 0x92 => 3,
                0x91 => 4,
                0x97 => 5,
                0x98..=0x9f => 7,
                _ => 1,
            };
            let Some(a) = b.get(i..i + n) else { break };
            i += n;
            let glyph = match c {
                0x20..=0x7e => Some(c as char),
                0x7f => Some('♪'),
                0xa0..=0xff => Some(c as char),
                0x10 => match a[1] {
                    0x20 | 0x21 => Some(' '),
                    0x25 => Some('…'),
                    0x2a => Some('Š'),
                    0x2c => Some('Œ'),
                    0x30 => Some('█'),
                    0x31 => Some('‘'),
                    0x32 => Some('’'),
                    0x33 => Some('“'),
                    0x34 => Some('”'),
                    0x35 => Some('•'),
                    0x39 => Some('™'),
                    0x3a => Some('š'),
                    0x3c => Some('œ'),
                    0x3f => Some('Ÿ'),
                    0x22..=0x7f | 0xa0..=0xff => Some('_'),
                    _ => None,
                },
                0x18 => char::from_u32(u32::from(u16::from_be_bytes([a[1], a[2]]))),
                _ => None,
            };
            if let Some(g) = glyph {
                text.0.extend(a);
                text.1.push(g);
                if let Some(w) = &mut self.windows[self.current] {
                    w.put(g);
                }
                continue;
            }
            if !text.1.is_empty() {
                let (b, t) = std::mem::take(&mut text);
                out.push((b, format!("\"{t}\"")));
            }
            if let Some(said) = self.command(c, a) {
                out.push((a.to_vec(), said));
            }
        }
        if !text.1.is_empty() {
            out.push((text.0, format!("\"{}\"", text.1)));
        }
    }

    fn command(&mut self, c: u8, a: &[u8]) -> Option<String> {
        let list = |m: u8| {
            (0..8)
                .filter(|k| m >> k & 1 == 1)
                .map(|k| k.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        };
        Some(match c {
            0x08 => {
                if let Some(w) = &mut self.windows[self.current] {
                    w.col = w.col.saturating_sub(1);
                    let (r, k) = (w.row, w.col);
                    if let Some(l) = w.text.get_mut(r) {
                        l.truncate(k);
                    }
                }
                "BS  backspace".into()
            }
            0x0c => {
                if let Some(w) = &mut self.windows[self.current] {
                    w.clear();
                }
                "FF  clear".into()
            }
            0x0d => {
                if let Some(w) = &mut self.windows[self.current] {
                    w.cr();
                }
                "CR  carriage return".into()
            }
            0x0e => {
                if let Some(w) = &mut self.windows[self.current] {
                    let r = w.row;
                    if let Some(l) = w.text.get_mut(r) {
                        l.clear();
                    }
                    w.col = 0;
                }
                "HCR  clear row".into()
            }
            0x03 => "ETX  end of text".into(),
            0x80..=0x87 => {
                self.current = (c & 7) as usize;
                format!("CW{0}  current window {0}", self.current)
            }
            0x88 => {
                self.each(a[1], |w| {
                    if let Some(w) = w {
                        w.clear();
                    }
                });
                format!("CLW  clear window {}", list(a[1]))
            }
            0x89 => {
                self.each(a[1], |w| {
                    if let Some(w) = w {
                        w.visible = true;
                    }
                });
                format!("DSW  display window {}", list(a[1]))
            }
            0x8a => {
                self.each(a[1], |w| {
                    if let Some(w) = w {
                        w.visible = false;
                    }
                });
                format!("HDW  hide window {}", list(a[1]))
            }
            0x8b => {
                self.each(a[1], |w| {
                    if let Some(w) = w {
                        w.visible = !w.visible;
                    }
                });
                format!("TGW  toggle window {}", list(a[1]))
            }
            0x8c => {
                self.each(a[1], |w| *w = None);
                format!("DLW  delete window {}", list(a[1]))
            }
            0x8d => "DLY  delay".into(),
            0x8e => "DLC  cancel delay".into(),
            0x8f => {
                self.windows = Default::default();
                self.current = 0;
                "RST  reset".into()
            }
            0x90 => "SPA  pen attributes".into(),
            0x91 => "SPC  pen colour".into(),
            0x92 => {
                let (row, col) = ((a[1] & 0x0f) as usize, (a[2] & 0x3f) as usize);
                if let Some(w) = &mut self.windows[self.current] {
                    (w.row, w.col) = (row, col);
                }
                format!("SPL  row {row}, col {col}")
            }
            0x97 => "SWA  window attributes".into(),
            0x98..=0x9f => {
                let k = (c & 7) as usize;
                let mut w = self.windows[k].clone().unwrap_or_default();
                let fresh = self.windows[k].is_none();
                let (rows, cols) = ((a[4] & 0x0f) + 1, (a[5] & 0x3f) + 1);
                w.visible = a[1] & 0x20 != 0;
                w.priority = a[1] & 7;
                w.relative = a[2] & 0x80 != 0;
                w.av = a[2] & 0x7f;
                w.ah = a[3];
                w.anchor = a[4] >> 4;
                (w.rows, w.cols) = (rows, cols);
                if fresh {
                    w.clear();
                } else {
                    w.text.resize(rows as usize, Vec::new());
                }
                self.windows[k] = Some(w);
                self.current = k;
                format!("DF{k}  define window {k}, {rows} × {cols}")
            }
            _ => return None,
        })
    }

    /// L'écran, sur une grille de 15 rangées × 42 colonnes ; la fenêtre la plus prioritaire (0)
    /// l'emporte.
    pub fn lines(&self) -> Vec<Line> {
        let mut shown: Vec<&Window> = self
            .windows
            .iter()
            .flatten()
            .filter(|w| w.visible)
            .collect();
        shown.sort_by_key(|w| w.priority);
        let mut out: BTreeMap<u8, Line> = BTreeMap::new();
        for w in shown {
            let (v, h) = if w.relative {
                (w.av as f32 / 100.0, w.ah as f32 / 100.0)
            } else {
                (w.av as f32 / 75.0, w.ah as f32 / 210.0)
            };
            let (rows, cols) = (w.rows as f32, w.cols as f32);
            let top = v * 15.0 - rows * (w.anchor / 3).min(2) as f32 / 2.0;
            let left = h * 42.0 - cols * (w.anchor % 3) as f32 / 2.0;
            let top = top.round().clamp(0.0, (15.0 - rows).max(0.0)) as u8;
            let left = left.round().clamp(0.0, (42.0 - cols).max(0.0)) as u8;
            let text: Vec<String> = w.text.iter().map(|l| l.iter().collect()).collect();
            for mut l in lines_of(text.iter().enumerate().map(|(r, t)| (r as u8, t.as_str()))) {
                l.row += top;
                l.col += left;
                out.entry(l.row).or_insert(l);
            }
        }
        out.into_values().collect()
    }
}

// ---------- Télétexte OP-47 ----------

/// Les lignes télétexte (45 octets, dès 55 55 27) d'un paquet SDP.
fn sdp_lines(udw: &[u8]) -> Vec<&[u8]> {
    if udw.len() < 9 || udw[..2] != [0x51, 0x15] || udw[3] != 0x02 {
        return Vec::new();
    }
    let n = udw[4..9].iter().filter(|d| **d != 0).count();
    udw[9..]
        .as_chunks::<45>()
        .0
        .iter()
        .take(n)
        .map(|l| l.as_slice())
        .filter(|l| l[..3] == [0x55, 0x55, 0x27])
        .collect()
}

fn ham84(b: u8) -> u8 {
    (b >> 1 & 1) | (b >> 3 & 1) << 1 | (b >> 5 & 1) << 2 | (b >> 7 & 1) << 3
}

/// Un caractère du jeu latin G0, avec la variante nationale (C12 à C14 de l'en-tête).
fn teletext_char(b: u8, national: u8) -> char {
    const AT: [u8; 13] = [
        0x23, 0x24, 0x40, 0x5b, 0x5c, 0x5d, 0x5e, 0x5f, 0x60, 0x7b, 0x7c, 0x7d, 0x7e,
    ];
    // ETS 300 706, tableau 36 ; l'indice : C12 en poids faible.
    let set = match national {
        0 => "£$@←½→↑#―¼‖¾÷",
        1 => "éïàëêùî#èâôûç",
        2 => "#¤ÉÄÖÅÜ_éäöåü",
        4 => "#$§ÄÖÜ^_°äöüß",
        5 => "ç$¡áéíóú¿üñèà",
        6 => "£$é°ç→↑#ùàòèì",
        _ => return b as char,
    };
    AT.iter()
        .position(|x| *x == b)
        .and_then(|k| set.chars().nth(k))
        .unwrap_or(if b == 0x7f { '█' } else { b as char })
}

/// Une page de sous-titres : la première qui se dit telle (C6), ou la 888.
#[derive(Default)]
struct Teletext {
    page: Option<u16>,
    /// La page en cours est celle suivie, par magazine.
    open: bool,
    national: u8,
    rows: BTreeMap<u8, String>,
}

impl Teletext {
    /// Une ligne ; rend ses octets, ce qu'elle dit, et si une parité est fausse.
    fn push(&mut self, l: &[u8]) -> Option<(Vec<u8>, String, bool)> {
        let d = l.get(3..45)?;
        let (x, y) = (ham84(d[0]), ham84(d[1]));
        let mag = if x & 7 == 0 { 8 } else { x & 7 };
        let row = x >> 3 | y << 1;
        if row == 0 {
            let page = (mag as u16) << 8 | (ham84(d[3]) as u16) << 4 | ham84(d[2]) as u16;
            let erase = ham84(d[5]) & 8 != 0;
            let subtitle = ham84(d[7]) & 8 != 0;
            if page & 0xff != 0xff && (self.page.is_none() && subtitle || page == 0x888) {
                self.page = Some(page);
            }
            // Un autre en-tête du même magazine ferme la page.
            if self.page.is_some_and(|p| p >> 8 == mag as u16) {
                self.open = self.page == Some(page);
            }
            if self.open && self.page == Some(page) {
                self.national = ham84(d[9]) >> 1;
                if erase {
                    self.rows.clear();
                }
            }
            let mut s = format!("X/0  page {page:X}");
            for (on, t) in [(erase, ", erase"), (subtitle, ", subtitle")] {
                if on {
                    s.push_str(t);
                }
            }
            return Some((d[..10].to_vec(), s, false));
        }
        if row > 24 {
            return Some((d[..2].to_vec(), format!("X/{row}"), false));
        }
        let mut bad = false;
        let text: String = d[2..42]
            .iter()
            .map(|b| {
                if b.count_ones().is_multiple_of(2) {
                    bad = true;
                    return '▮';
                }
                match b & 0x7f {
                    // Un attribut (couleur, boîte, hauteur) occupe une case vide.
                    0..=0x1f => ' ',
                    c => teletext_char(c, self.national),
                }
            })
            .collect();
        let said = format!("X/{row}  \"{}\"", text.trim());
        if self.open && self.page.is_some_and(|p| p >> 8 == mag as u16) {
            self.rows.insert(row, text);
        }
        Some((d[..42].to_vec(), said, bad))
    }

    fn lines(&self) -> Vec<Line> {
        lines_of(self.rows.iter().map(|(r, t)| (*r, t.as_str())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn odd(b: u8) -> u8 {
        b | if b.count_ones().is_multiple_of(2) {
            0x80
        } else {
            0
        }
    }

    /// Un CDP : ses triplets (type, a, b).
    fn cdp(n: u16, t: &[(u8, u8, u8)]) -> Vec<u8> {
        let [h, l] = n.to_be_bytes();
        let mut u = vec![0x96, 0x69, 0, 0x3f, 0x43, h, l, 0x72, 0xe0 | t.len() as u8];
        for (k, a, b) in t {
            u.extend([0xfc | k, *a, *b]);
        }
        u
    }

    /// Un paquet DTVCC du service 1, en triplets.
    fn dtvcc(block: &[u8]) -> Vec<(u8, u8, u8)> {
        let mut p = vec![0, 0x20 | block.len() as u8];
        p.extend(block);
        if p.len() % 2 == 1 {
            p.push(0);
        }
        p[0] = (p.len() / 2) as u8;
        p.chunks(2)
            .enumerate()
            .map(|(i, c)| (if i == 0 { 3 } else { 2 }, c[0], c[1]))
            .collect()
    }

    #[test]
    fn cea708_window_text_in_place() {
        let mut c = Captions::default();
        // Fenêtre 0 cachée, 2 × 32, ancrée en bas au milieu (rangée 70/75, colonne 105/210).
        let mut b = vec![0x98, 0x00, 70, 105, 0x71, 31, 0x00];
        b.extend([0x92, 0, 0]);
        b.extend(b"Bonsoir");
        c.push(0x61, 1, &cdp(1, &dtvcc(&b)), "a");
        assert!(c.d708.lines().is_empty());
        let mut b = vec![0x0d];
        b.extend([0xe0, b' ', b't', b'o', b'u', b's', 0x10, 0x3c, 0x89, 1]);
        c.push(0x61, 1, &cdp(2, &dtvcc(&b)), "b");
        assert_eq!(
            c.d708.lines(),
            vec![
                Line {
                    row: 12,
                    col: 5,
                    text: "Bonsoir".into()
                },
                Line {
                    row: 13,
                    col: 5,
                    text: "à tousœ".into()
                }
            ]
        );
        let l = c.log("708");
        assert_eq!(l["rows"][0]["text"], "DSW  display window 0");
        assert_eq!(l["rows"][1]["text"], "\"à tousœ\"");
        assert_eq!(l["missing"], 0);
        assert_eq!(c.screens()["708"][0]["text"], "Bonsoir");
        // Un paquet perdu : compté, le paquet DTVCC en cours abandonné.
        c.push(0x61, 1, &cdp(5, &dtvcc(&[0x8f])), "c");
        assert_eq!(c.log("708")["missing"], 2);
        assert!(c.d708.lines().is_empty());
    }

    #[test]
    fn cea608_position_and_parity() {
        let mut c = Captions::default();
        // Roll-up, rangée 15, colonne 4.
        for (a, b) in [(0x14, 0x25), (0x14, 0x72), (b'O', b'K')] {
            c.push(0x61, 1, &cdp(1, &[(0, odd(a), odd(b))]), "a");
        }
        assert_eq!(
            c.d608.lines(),
            vec![Line {
                row: 15,
                col: 4,
                text: "OK".into()
            }]
        );
        assert_eq!(c.log("608")["rows"][1]["text"], "PAC  row 15, col 4");
        c.push(0x61, 1, &cdp(1, &[(0, odd(b'A') ^ 0x80, odd(b'B'))]), "a");
        assert_eq!(c.log("608")["parity"], 1);
        assert_eq!(c.log("608")["rows"][0]["text"], "\"▮B\"");
        assert_eq!(c.text(), vec!["OK█B"]);
        // Une commande à la parité fausse n'est pas exécutée.
        c.push(0x61, 1, &cdp(1, &[(0, odd(0x14) ^ 0x80, odd(0x2c))]), "a");
        assert_eq!(c.text(), vec!["OK█B"]);
    }

    const HAM: [u8; 16] = [
        0x15, 0x02, 0x49, 0x5e, 0x64, 0x73, 0x38, 0x2f, 0xd0, 0xc7, 0x8c, 0x9b, 0xa1, 0xb6, 0xfd,
        0xea,
    ];

    fn sdp(lines: &[Vec<u8>]) -> Vec<u8> {
        let mut u = vec![0x51, 0x15, 0, 0x02, 0, 0, 0, 0, 0];
        for (i, l) in lines.iter().enumerate() {
            u[4 + i] = 0x15;
            u.extend([0x55, 0x55, 0x27]);
            u.extend(l);
        }
        u.extend([0x74, 0, 0, 0]);
        u
    }

    fn header(tens: usize, units: usize, erase: bool, national: usize) -> Vec<u8> {
        let mut l = vec![HAM[0], HAM[0], HAM[units], HAM[tens], HAM[0]];
        l.push(HAM[if erase { 8 } else { 0 }]);
        l.extend([HAM[0], HAM[8], HAM[0], HAM[national << 1]]);
        l.resize(42, odd(b' '));
        l
    }

    fn text(row: usize, t: &[u8]) -> Vec<u8> {
        let mut l = vec![HAM[(row & 1) << 3], HAM[row >> 1]];
        l.extend(t.iter().map(|b| odd(*b)));
        l.resize(42, odd(b' '));
        l
    }

    #[test]
    fn teletext_page_888_in_french() {
        let mut c = Captions::default();
        // Boîte ouverte (0B 0B), puis le texte : { est â, # est é.
        let l = [
            header(8, 8, true, 1),
            text(22, b"\x0d\x0b\x0bBonsoir # tous, th{tre"),
        ];
        c.push(0x43, 2, &sdp(&l), "a");
        assert_eq!(
            c.d47.lines(),
            vec![Line {
                row: 22,
                col: 3,
                text: "Bonsoir é tous, thâtre".into()
            }]
        );
        let log = c.log("op47");
        assert_eq!(log["page"], "888");
        assert_eq!(log["rows"][1]["text"], "X/0  page 888, erase, subtitle");
        // Une autre page du même magazine n'y écrit pas ; l'effacement vide l'écran.
        c.push(
            0x43,
            2,
            &sdp(&[header(0, 1, false, 1), text(20, b"Meteo")]),
            "b",
        );
        assert_eq!(c.d47.lines().len(), 1);
        c.push(0x43, 2, &sdp(&[header(8, 8, true, 1)]), "c");
        assert!(c.d47.lines().is_empty());
    }

    #[test]
    fn truncated_packets_are_harmless() {
        let mut c = Captions::default();
        let full = [
            (
                0x61,
                1,
                cdp(1, &dtvcc(&[0x98, 0, 70, 105, 0x71, 31, 0, b'a'])),
            ),
            (0x43, 2, sdp(&[header(8, 8, true, 1), text(22, b"x")])),
            (0x61, 2, vec![0x80, 0x94, 0x2c]),
        ];
        for (d, s, u) in &full {
            for n in 0..u.len() {
                c.push(*d, *s, &u[..n], "x");
            }
        }
        for a in 0..=255u8 {
            for b in [0x00, 0x10, 0x7f, 0x98, 0xff] {
                c.d708
                    .block(&[a, b, a, b, 0xff, 0xff, 0xff, b'z'], &mut Vec::new());
                c.d708.lines();
            }
        }
    }
}
