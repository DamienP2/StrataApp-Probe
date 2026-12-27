//! Le générateur : une mire numérotée envoyée par la sortie « Test » de Probe (reliée dans Flux ›
//! Routage), relue sur une source du serveur au bout de la chaîne. Chaque image porte son numéro :
//! ce qui manque, se répète ou arrive dans le désordre se compte à l'image près, et l'aller-retour
//! se mesure. Le son porte une note par canal (qui dit d'où il vient) et une coupure chaque
//! seconde, au début de son image. Des défauts s'ajoutent à la demande, pour vérifier qu'ils
//! ressortent au retour.
use axum::{extract::State, http::StatusCode, routing::get, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use strata_mxl::{sync::Avail, v210_stride, Mxl, Video};

use crate::{
    blocking,
    core::{flow_of, Source},
    media::format_name,
    user::User,
    ApiResult, App,
};

/// Le canal de sortie, et le flux MXL qu'il écrit (son son : `<flux>/audio`).
pub const CHANNEL: &str = "test";
pub const FLOW: &str = "probe/test";
const CHANNELS: usize = 8;
/// La note du canal 1, et l'écart entre deux canaux (Hz).
const TONE: u64 = 1_000;
const STEP: u64 = 200;
/// La coupure du son, chaque seconde (échantillons).
const GAP: u64 = 960;
/// Le son décalé du défaut « lip » (80 ms).
const LATE: u64 = 3_840;
/// Les numéros d'image : 20 bits, et 4 bits de contrôle.
const NUMBERS: u32 = 1 << 20;

pub const FAULTS: [&str; 7] = ["black", "freeze", "drop", "mute", "swap", "gamut", "lip"];

// ---------- L'image ----------

type Yuv = [u16; 3];
const BLACK: Yuv = [64, 512, 512];
const PANEL: Yuv = [120, 520, 508];
const OFF: Yuv = [190, 522, 506];
const WHITE: Yuv = [940, 512, 512];
/// Les barres 75 % BT.709, en 10 bits.
const BARS: [Yuv; 7] = [
    [721, 512, 512],
    [674, 176, 543],
    [581, 589, 176],
    [534, 253, 207],
    [251, 771, 817],
    [204, 435, 848],
    [111, 848, 481],
];
/// Les mêmes, hors des niveaux légaux.
const WILD: [Yuv; 7] = [
    [1010, 512, 512],
    [1000, 40, 543],
    [581, 589, 40],
    [1000, 253, 207],
    [251, 1010, 817],
    [30, 435, 1010],
    [30, 1010, 481],
];

/// La géométrie, sur une image de 960 × 540.
const W: usize = 960;
const H: usize = 540;
const BLOCKS: (usize, usize) = (400, 440);
const DIGITS: (usize, usize) = (464, 513);
const FIELD: (usize, usize) = (890, 930);

fn block_x(i: usize) -> usize {
    40 + i * 368 / 10
}

/// Le numéro et son contrôle, comme les 24 cases les montrent.
fn coded(n: u32) -> u32 {
    let n = n % NUMBERS;
    let c = (0..5).fold(0xA, |c, k| c ^ (n >> (4 * k)) & 0xF);
    c << 20 | n
}

const FONT: [[u8; 7]; 10] = [
    [14, 17, 19, 21, 25, 17, 14],
    [4, 12, 4, 4, 4, 4, 14],
    [14, 17, 1, 2, 4, 8, 31],
    [31, 2, 4, 2, 1, 17, 14],
    [2, 6, 10, 18, 31, 2, 2],
    [31, 16, 30, 1, 1, 17, 14],
    [6, 8, 16, 30, 17, 17, 14],
    [31, 1, 2, 4, 8, 8, 8],
    [14, 17, 17, 14, 17, 17, 14],
    [14, 17, 17, 15, 1, 2, 12],
];

/// La couleur d'un point (coordonnées de référence) de l'image `n`.
fn color(x: usize, y: usize, n: u32, second: bool, wild: bool) -> Yuv {
    if y < 380 {
        return if wild { WILD } else { BARS }[(x * 7 / W).min(6)];
    }
    if (BLOCKS.0..BLOCKS.1).contains(&y) {
        let hit = (0..24).find(|&i| (block_x(i)..block_x(i) + 32).contains(&x));
        return match hit {
            Some(i) if coded(n) >> (23 - i) & 1 == 1 => WHITE,
            Some(_) => OFF,
            None => PANEL,
        };
    }
    if (DIGITS.0..DIGITS.1).contains(&y) {
        if (FIELD.0..FIELD.1).contains(&x) {
            return if second { OFF } else { WHITE };
        }
        // Huit chiffres de 5 × 7 carreaux de 7 pixels, au centre.
        if (312..648).contains(&x) {
            let (col, row) = ((x - 312) / 7, (y - DIGITS.0) / 7);
            let digit = (n / 10u32.pow(7 - (col / 6) as u32) % 10) as usize;
            if col % 6 < 5 && FONT[digit][row] >> (4 - col % 6) & 1 == 1 {
                return WHITE;
            }
        }
    }
    PANEL
}

/// Une ligne v210 : `at(x)` donne la couleur de chaque point.
fn pack(out: &mut [u8], width: usize, at: impl Fn(usize) -> Yuv) {
    for (b, o) in out
        .as_chunks_mut::<16>()
        .0
        .iter_mut()
        .take(width.div_ceil(6))
        .enumerate()
    {
        let p: [Yuv; 6] = std::array::from_fn(|k| at((b * 6 + k).min(width - 1)));
        let v = [
            p[0][1], p[0][0], p[0][2], p[1][0], p[2][1], p[2][0], p[2][2], p[3][0], p[4][1],
            p[4][0], p[4][2], p[5][0],
        ];
        for w in 0..4 {
            let word = v[w * 3] as u32 | (v[w * 3 + 1] as u32) << 10 | (v[w * 3 + 2] as u32) << 20;
            o[w * 4..w * 4 + 4].copy_from_slice(&word.to_le_bytes());
        }
    }
}

/// Dessine l'image `n`. Les lignes pareilles ne sont calculées qu'une fois ; `whole` : tout (la
/// première fois, un défaut qui change), sinon seulement ce qui porte le numéro.
fn paint(frame: &mut [u8], v: &Video, n: u32, wild: bool, whole: bool) {
    let (w, h, stride) = (v.width as usize, v.height as usize, v210_stride(v.width));
    let mut last: [Option<(usize, usize)>; 2] = [None; 2];
    for y in 0..h {
        let ry = y * H / h;
        let second = v.interlaced && y % 2 == 1;
        let band = match ry {
            0..380 => 0,
            _ if (BLOCKS.0..BLOCKS.1).contains(&ry) => 1,
            _ if (DIGITS.0..DIGITS.1).contains(&ry) => 2 + (ry - DIGITS.0) / 7,
            _ => 10,
        };
        if !whole && matches!(band, 0 | 10) {
            continue;
        }
        let memo = &mut last[second as usize];
        match *memo {
            Some((b, from)) if b == band => {
                frame.copy_within(from * stride..(from + 1) * stride, y * stride)
            }
            _ => {
                pack(&mut frame[y * stride..(y + 1) * stride], w, |x| {
                    color(x * W / w, ry, n, second, wild)
                });
                *memo = Some((band, y));
            }
        }
    }
}

/// Une image reçue : ses trames (une seule en progressif) et leur taille.
struct Shot<'a> {
    fields: [Option<&'a [u8]>; 2],
    width: usize,
    lines: usize,
}

impl Shot<'_> {
    /// La couleur moyenne autour d'un point (coordonnées de référence) d'une trame.
    fn at(&self, field: usize, x: usize, y: usize) -> Option<Yuv> {
        let f = self.fields[field]?;
        let stride = v210_stride(self.width as u32);
        let row = (y * self.lines / H).min(self.lines - 1);
        let line = f.get(row * stride..(row + 1) * stride)?;
        // Deux blocs de 6 points.
        let b = (x * self.width / W / 6).clamp(1, self.width / 6 - 1);
        let mut s = [0u32; 3];
        for o in line[(b - 1) * 16..(b + 1) * 16]
            .as_chunks::<4>()
            .0
            .iter()
            .enumerate()
        {
            let w = u32::from_le_bytes([o.1[0], o.1[1], o.1[2], o.1[3]]);
            for k in 0..3 {
                let i = o.0 % 4 * 3 + k;
                let c = if i % 2 == 1 { 0 } else { 1 + (i / 2) % 2 };
                s[c] += w >> (10 * k) & 0x3ff;
            }
        }
        Some([(s[0] / 12) as u16, (s[1] / 6) as u16, (s[2] / 6) as u16])
    }

    /// Le numéro qu'une trame montre : des cases franches, des intervalles sombres, le contrôle
    /// juste.
    fn number(&self, field: usize) -> Option<u32> {
        let y = (BLOCKS.0 + BLOCKS.1) / 2;
        let mut v = 0;
        for i in 0..24 {
            let l = self.at(field, block_x(i) + 16, y)?[0];
            if (320..620).contains(&l) {
                return None;
            }
            v = v << 1 | (l >= 620) as u32;
        }
        // Au-dessus et au-dessous des cases : le fond.
        for x in [200, 480, 760] {
            if self.at(field, x, 390)?[0] > 320 || self.at(field, x, 452)?[0] > 320 {
                return None;
            }
        }
        let n = v % NUMBERS;
        (coded(n) == v).then_some(n)
    }

    fn dark(&self) -> bool {
        (0..7).all(|i| {
            [100, 300, 480]
                .iter()
                .all(|&y| self.at(0, i * W / 7 + 68, y).is_some_and(|c| c[0] < 100))
        })
    }

    /// Les barres : (niveaux justes, couleurs justes, hors des niveaux légaux).
    fn bars(&self) -> Option<(bool, bool, bool)> {
        let (mut levels, mut colors, mut wild) = (true, true, false);
        for (i, want) in BARS.iter().enumerate() {
            let c = self.at(0, i * W / 7 + 68, 190)?;
            levels &= c[0].abs_diff(want[0]) <= 16;
            colors &= c[1].abs_diff(want[1]) <= 24 && c[2].abs_diff(want[2]) <= 24;
            wild |= !(52..=952).contains(&c[0])
                || !(52..=972).contains(&c[1])
                || !(52..=972).contains(&c[2]);
        }
        Some((levels, colors, wild))
    }
}

// ---------- Le son ----------

/// Le son de l'image qui commence à l'échantillon `at` : `n` échantillons des huit canaux. `cut` :
/// où commence la coupure de cette seconde.
fn sound(out: &mut Vec<f32>, sine: &[f32], at: u64, n: usize, cut: Option<u64>, fault: &str) {
    out.clear();
    for i in at..at + n as u64 {
        let quiet = fault == "mute" || cut.is_some_and(|c| (c..c + GAP).contains(&i));
        for c in 0..CHANNELS as u64 {
            let c = if fault == "swap" && c < 2 { 1 - c } else { c };
            let hz = TONE + c * STEP;
            let v = sine[(i % 48_000 * hz % 48_000) as usize];
            out.push(if quiet { 0.0 } else { v * 0.125 });
        }
    }
}

/// La note d'un canal, écoutée sur un bloc : son numéro (1 à 8), rien s'il se tait.
fn note(pcm: &[f32], channels: usize, ch: usize) -> Option<usize> {
    let n = (pcm.len() / channels).max(1) as f64;
    let xs = || pcm.iter().skip(ch).step_by(channels).map(|x| *x as f64);
    let total: f64 = xs().map(|x| x * x).sum::<f64>() / n;
    if total < 1e-6 {
        return None;
    }
    let power = |hz: u64| {
        let k = 2.0 * (std::f64::consts::TAU * hz as f64 / 48_000.0).cos();
        let (a, b) = xs().fold((0.0, 0.0), |(a, b), x| (x + k * a - b, a));
        2.0 * (a * a + b * b - k * a * b) / (n * n)
    };
    (0..CHANNELS)
        .map(|c| (c, power(TONE + c as u64 * STEP)))
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .filter(|(_, p)| *p > total * 0.5)
        .map(|(c, _)| c + 1)
}

/// Cherche les coupures du son : le premier instant d'un niveau tombé sous le quart de l'habituel.
#[derive(Default)]
struct Gaps {
    level: f32,
    peak: f32,
    count: u64,
    down: bool,
    /// Le dernier échantillon encore fort.
    loud: u64,
    found: VecDeque<u64>,
}

impl Gaps {
    fn push(&mut self, at: u64, x: f32) {
        let x = x.abs();
        if x > self.level * 0.25 {
            self.loud = at;
        }
        self.peak = self.peak.max(x);
        self.count += 1;
        // Des fenêtres de 2 ms : deux périodes de la note la plus grave.
        if self.count == 96 {
            if self.peak < self.level * 0.25 {
                if !self.down && self.level > 0.003 {
                    self.found.push_back(self.loud + 1);
                    if self.found.len() > 8 {
                        self.found.pop_front();
                    }
                }
                self.down = true;
            } else {
                self.down = false;
                self.level += (self.peak - self.level) * 0.1;
            }
            (self.peak, self.count) = (0.0, 0);
        }
    }
}

// ---------- Le compte des images ----------

/// Une image du retour, comparée à la suite attendue.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Step {
    Good,
    Lost(u32),
    Repeated,
    Disordered,
}

/// La suite des numéros. `repeat` : combien de fois une image revient normalement (un retour plus
/// rapide que l'envoi) ; `skip` : l'avance normale d'une image à l'autre (un retour plus lent).
struct Order {
    last: Option<u32>,
    same: u32,
    /// Les images illisibles (noires) depuis la dernière lue : arrivées, pas perdues.
    blind: u32,
    repeat: u32,
    skip: u32,
}

impl Order {
    fn new(sent: &Video, back: &Video) -> Order {
        let fps = |v: &Video| v.rate.0 as f64 / v.rate.1.max(1) as f64;
        let r = fps(back) / fps(sent).max(1.0);
        Order {
            last: None,
            same: 0,
            blind: 0,
            repeat: (r - 0.05).ceil().max(1.0) as u32,
            skip: (1.0 / r.max(0.01) - 0.05).ceil().max(1.0) as u32,
        }
    }

    fn see(&mut self, n: u32) -> Step {
        let blind = std::mem::take(&mut self.blind);
        let Some(last) = self.last else {
            (self.last, self.same) = (Some(n), 1);
            return Step::Good;
        };
        let ahead = (n + NUMBERS - last) % NUMBERS;
        if ahead == 0 {
            self.same += 1;
            return if self.same > self.repeat {
                Step::Repeated
            } else {
                Step::Good
            };
        }
        if ahead >= NUMBERS / 2 {
            return Step::Disordered;
        }
        (self.last, self.same) = (Some(n), 1);
        match ahead.saturating_sub(self.skip * (1 + blind)) {
            0 => Step::Good,
            lost => Step::Lost(lost),
        }
    }
}

// ---------- L'essai ----------

struct Line {
    at: i64,
    code: String,
    /// `found` (le défaut demandé ressort), `missed` (il ne ressort pas), `bad` (un défaut que
    /// personne n'a demandé), vide.
    mark: &'static str,
    /// D'où il vient : `out` (la sortie du Core), `back` (la réception du retour), `between` (le Core
    /// n'a rien compté ni à l'une ni à l'autre), vide (pas encore su, ou compteurs illisibles).
    from: &'static str,
    seen: Instant,
}

/// Ce que les compteurs ST 2110 du Core viennent de montrer.
struct Rise {
    from: &'static str,
    sound: bool,
    at: Instant,
}

/// Les défauts comptés par le Core dans l'état d'une source : l'image, le son. Reçue : paquets
/// jamais arrivés, images incomplètes, jetées ou sautées ; envoyée : contenu en retard, créneaux
/// manqués, images jetées par l'envoi.
fn faults(status: &Value) -> Option<[u64; 2]> {
    let mut sum = [0; 2];
    let flows = status["ip"]["flows"].as_array()?;
    for f in flows {
        let (io, sound) = (&f["io"], f["essence"] == "audio");
        if f["essence"] == "data" {
            continue;
        }
        let n = |v: &Value| v.as_u64().unwrap_or(0);
        sum[sound as usize] += [
            "unrecovered",
            "incomplete",
            "dropped",
            "skipped",
            "sourceLate",
            "missedSlots",
        ]
        .iter()
        .map(|k| n(&io[k]))
        .sum::<u64>()
            + n(&io["mtlTx"]["dropped"])
            + n(&io["mtlTx"]["epochDrop"]);
    }
    Some(sum)
}

/// Un défaut vu au retour : depuis quand, et jusqu'à quand il tient sans être revu.
#[derive(Default)]
struct Seen {
    active: bool,
    until: Option<Instant>,
}

#[derive(Default)]
struct Report {
    log: VecDeque<Line>,
    received: u64,
    lost: u64,
    repeated: u64,
    disordered: u64,
    /// Les dernières images (0 bonne, 1 manque, 2 répétée, 3 désordre), et combien en tout.
    line: VecDeque<u8>,
    total: u64,
    trip: Option<f64>,
    trip_min: f64,
    trip_max: f64,
    lip: Option<f64>,
    channels: Vec<Option<usize>>,
    levels: Option<bool>,
    colors: Option<bool>,
    fields: Option<bool>,
    format: Option<String>,
    fps: f64,
    /// La mire est au retour.
    locked: bool,
    error: Option<String>,
    fault: Option<(&'static str, Instant, bool)>,
    seen: std::collections::HashMap<&'static str, Seen>,
}

impl Report {
    fn say(&mut self, code: impl Into<String>, mark: &'static str) {
        self.log.push_front(Line {
            at: jiff::Timestamp::now().as_millisecond(),
            code: code.into(),
            mark,
            from: "",
            seen: Instant::now(),
        });
        self.log.truncate(50);
    }

    /// Les compteurs du Core ont monté : les défauts vus au même moment viennent de là. Ils sont
    /// lus jusqu'à cinq secondes après ; la sortie passe avant le retour, qu'elle entraîne.
    fn blame(&mut self, rise: &Rise) {
        for l in self.log.iter_mut().filter(|l| l.mark == "bad") {
            let near = rise.at.saturating_duration_since(l.seen) < Duration::from_secs(5)
                && l.seen.saturating_duration_since(rise.at) < Duration::from_secs(1);
            let same = match l.code.as_str() {
                "mute" => rise.sound,
                "drop" | "repeat" | "order" | "freeze" | "fields" | "black" | "absent" => {
                    !rise.sound
                }
                _ => false,
            };
            if near && same && l.from != "out" {
                l.from = rise.from;
            }
        }
    }

    /// Les compteurs du Core viennent d'être lus à la sortie et au retour. Un défaut qu'ils n'ont pas
    /// montré à temps n'est ni de l'une ni de l'autre.
    fn elsewhere(&mut self, now: Instant) {
        let known = |c: &str| {
            matches!(
                c,
                "mute" | "drop" | "repeat" | "order" | "freeze" | "fields" | "black" | "absent"
            )
        };
        for l in self
            .log
            .iter_mut()
            .filter(|l| l.mark == "bad" && l.from.is_empty())
        {
            let age = now.saturating_duration_since(l.seen);
            if known(&l.code) && (Duration::from_secs(6)..Duration::from_secs(10)).contains(&age) {
                l.from = "between";
            }
        }
    }

    /// Un défaut est là (`on`) ; il tient encore `hold` après sa dernière vue.
    fn note(&mut self, code: &'static str, on: bool, hold: Duration, now: Instant) {
        let s = self.seen.entry(code).or_default();
        if on {
            s.until = Some(now + hold);
            if !std::mem::replace(&mut s.active, true) {
                let asked = matches!(self.fault, Some((f, ..)) if f == code);
                // Ce qu'un défaut demandé entraîne n'est pas un autre défaut.
                if !asked && self.fault.is_some() {
                    return;
                }
                if let (true, Some(f)) = (asked, self.fault.as_mut()) {
                    f.2 = true;
                }
                self.say(code, if asked { "found" } else { "bad" });
            }
        } else if s.until.is_none_or(|u| now >= u) {
            s.active = false;
        }
    }

    /// Un défaut demandé depuis longtemps qui ne ressort pas : la chaîne ne le montre pas.
    fn overdue(&mut self) {
        let wait = Duration::from_millis(4_000 + self.trip.unwrap_or(0.0) as u64);
        if let Some((code, at, told)) = self.fault.as_mut() {
            if !*told && at.elapsed() > wait {
                *told = true;
                let code = *code;
                self.say(code, "missed");
            }
        }
    }

    fn step(&mut self, s: Step) {
        self.received += 1;
        let k = match s {
            Step::Good => 0,
            Step::Lost(n) => {
                self.lost += n as u64;
                1
            }
            Step::Repeated => {
                self.repeated += 1;
                2
            }
            Step::Disordered => {
                self.disordered += 1;
                3
            }
        };
        self.line.push_back(k);
        self.total += 1;
        if self.line.len() > 400 {
            self.line.pop_front();
        }
    }
}

/// Un essai en cours : l'écrivain et le lecteur, chacun son fil.
struct Run {
    stop: AtomicBool,
    fault: Mutex<Option<&'static str>>,
    /// L'image `n` et l'instant de son départ.
    sent: Mutex<VecDeque<(u32, Instant)>>,
    /// La source du retour, revue chaque seconde par [`watch`].
    back: Mutex<Option<Source>>,
}

#[derive(Default)]
pub struct Generator {
    run: Mutex<Option<Arc<Run>>>,
    report: Arc<Mutex<Report>>,
    /// Les sorties reliées dans le Routage : leur nom, leur format et leur source ST 2110.
    outputs: Mutex<Vec<(String, String, Option<String>)>>,
}

fn parse_format(s: &str) -> Option<Video> {
    let at = s.find(['i', 'p'])?;
    let height: u32 = s[..at].rsplit(['x', ' ']).next()?.parse().ok()?;
    let interlaced = s.as_bytes()[at] == b'i';
    let digits: String = s[at + 1..]
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let mut f: f64 = digits.parse().ok()?;
    if interlaced && f > 30.0 {
        f /= 2.0;
    }
    let width = match height {
        720 => 1280,
        1080 => 1920,
        2160 => 3840,
        _ => return None,
    };
    let rate = match f {
        f if !(20.0..=60.0).contains(&f) => return None,
        f if f.fract() == 0.0 => (f as u32, 1),
        f => (f.ceil() as u32 * 1000, 1001),
    };
    Some(Video {
        width,
        height,
        rate,
        interlaced,
    })
}

impl Generator {
    pub fn running(&self) -> bool {
        self.run.lock().unwrap().is_some()
    }

    pub fn stop(&self) {
        if let Some(r) = self.run.lock().unwrap().take() {
            r.stop.store(true, Ordering::Relaxed);
            let mut rep = self.report.lock().unwrap();
            rep.fault = None;
            rep.locked = false;
            rep.say("stopped", "");
        }
    }

    fn start(&self, app: &Arc<App>, mxl: Arc<Mxl>, back: &str) -> Result<(), String> {
        let mut slot = self.run.lock().unwrap();
        if slot.is_some() {
            return Ok(());
        }
        // Le format de la sortie reliée ; sans elle, celui du retour.
        let from_output = self
            .outputs
            .lock()
            .unwrap()
            .iter()
            .find_map(|o| parse_format(&o.1));
        let video = from_output
            .or_else(|| {
                let s = app.core.source(back).ok()?;
                let id = flow_of(s.video.as_deref()?);
                mxl.is_active(id).then(|| mxl.video_reader(id).ok())??;
                let v = mxl.video_reader(id).ok()?.video;
                parse_format(&format_name(&v))
            })
            .unwrap_or(Video {
                width: 1920,
                height: 1080,
                rate: (25, 1),
                interlaced: true,
            });
        let run = Arc::new(Run {
            stop: AtomicBool::new(false),
            fault: Mutex::new(None),
            sent: Mutex::default(),
            back: Mutex::default(),
        });
        {
            let mut r = self.report.lock().unwrap();
            let log = std::mem::take(&mut r.log);
            *r = Report {
                log,
                ..Report::default()
            };
            r.say("started", "");
        }
        let spawn = |name: &str, f: Box<dyn FnOnce() -> Result<(), String> + Send>| {
            let (run, report) = (run.clone(), self.report.clone());
            std::thread::Builder::new()
                .name(name.into())
                .spawn(move || {
                    if let Err(e) = f() {
                        tracing::warn!("generator: {e}");
                        if !run.stop.load(Ordering::Relaxed) {
                            report.lock().unwrap().error = Some(e);
                        }
                    }
                })
                .map(|_| ())
                .map_err(|e| e.to_string())
        };
        let (r, m) = (run.clone(), mxl.clone());
        spawn("gen-send", Box::new(move || send(&r, &m, video)))?;
        let (r, a) = (run.clone(), app.clone());
        spawn(
            "gen-watch",
            Box::new(move || {
                watch(&r, &a);
                Ok(())
            }),
        )?;
        let (r, rep, a) = (run.clone(), self.report.clone(), app.clone());
        spawn(
            "gen-back",
            Box::new(move || {
                while !r.stop.load(Ordering::Relaxed) {
                    let key = a.settings().generator_return;
                    receive(&r, &rep, &mxl, video, &key, &a);
                }
                Ok(())
            }),
        )?;
        *slot = Some(run);
        Ok(())
    }

    fn set_fault(&self, code: Option<&'static str>) {
        let slot = self.run.lock().unwrap();
        let Some(run) = slot.as_ref() else { return };
        *run.fault.lock().unwrap() = code;
        let mut r = self.report.lock().unwrap();
        r.fault = code.map(|c| (c, Instant::now(), false));
        if let Some(s) = code.and_then(|c| r.seen.get_mut(c)) {
            *s = Seen::default();
        }
    }

    fn view(&self, back: &str) -> Value {
        let running = self.running();
        let outputs: Vec<String> = self
            .outputs
            .lock()
            .unwrap()
            .iter()
            .map(|o| o.0.clone())
            .collect();
        let r = self.report.lock().unwrap();
        json!({
            "running": running,
            "source": back,
            "outputs": outputs,
            "fault": r.fault.map(|f| f.0),
            "locked": r.locked,
            "error": r.error,
            "received": r.received,
            "lost": r.lost,
            "repeated": r.repeated,
            "disordered": r.disordered,
            "line": r.line,
            "total": r.total,
            "fps": r.fps,
            "tripMs": r.trip,
            "tripMin": r.trip.map(|_| r.trip_min),
            "tripMax": r.trip.map(|_| r.trip_max),
            "lipMs": r.lip,
            "channels": r.channels,
            "levels": r.levels,
            "colors": r.colors,
            "fields": r.fields,
            "format": r.format,
            "log": r.log.iter().map(|l| json!({ "at": l.at, "code": l.code, "mark": l.mark, "from": l.from })).collect::<Vec<_>>(),
        })
    }

    /// Les sorties données au canal « Test » : le Core y envoie sa mire.
    pub fn follow(&self, app: &App) {
        let Ok(list) = app.core.destinations() else {
            return;
        };
        let mut names = Vec::new();
        for d in &list {
            let (Some(id), src) = (d["id"].as_str(), d["source"].as_str().unwrap_or("")) else {
                continue;
            };
            let done = if d["channel"] == CHANNEL {
                names.push((
                    d["name"].as_str().unwrap_or(id).to_string(),
                    d["format"].as_str().unwrap_or("").to_string(),
                    id.strip_prefix("2110:").map(|g| format!("2110out/{g}")),
                ));
                (src != FLOW).then(|| app.core.feed_destination(id, Some(FLOW)))
            } else {
                (src == FLOW).then(|| app.core.feed_destination(id, None))
            };
            if let Some(Err(e)) = done {
                tracing::warn!("destination {id}: {e}");
            }
        }
        *self.outputs.lock().unwrap() = names;
    }
}

/// Écrit la mire et son son dans MXL, image par image, à leur instant.
fn send(run: &Run, mxl: &Mxl, video: Video) -> Result<(), String> {
    let mut vw = mxl.video_writer(strata_mxl::flow_id(FLOW), "Probe · Test", &video)?;
    let sound_flow = format!("{FLOW}/audio");
    let mut aw = mxl.audio_writer(
        strata_mxl::flow_id(&sound_flow),
        "Probe · Test",
        CHANNELS as u32,
    )?;
    let sine: Vec<f32> = (0..48_000)
        .map(|i| (std::f64::consts::TAU * i as f64 / 48_000.0).sin() as f32)
        .collect();
    let stride = v210_stride(video.width);
    let size = stride * video.height as usize;
    let (mut frame, mut black) = (vec![0u8; size], vec![0u8; size]);
    black
        .chunks_exact_mut(stride)
        .for_each(|l| pack(l, video.width as usize, |_| BLACK));
    let mut field = vec![0u8; size / 2];
    let step = 1 + video.interlaced as u64;
    let (num, den) = vw.grain_rate();
    let sample = |i: u64| (i as u128 * 48_000 * den as u128 / num as u128) as u64;
    let second = (video.rate.0 as f64 / video.rate.1.max(1) as f64).round() as u32;
    let (mut n, mut tick) = (0u32, 0u64);
    let mut painted: Option<bool> = None;
    let mut cut: Option<u64> = None;
    let mut pcm = Vec::new();
    let mut at = vw.index_at(mxl.now_ns()) + step;
    while !run.stop.load(Ordering::Relaxed) {
        let fault = run.fault.lock().unwrap().unwrap_or("");
        // Figée : le numéro ne bouge plus.
        if fault != "freeze" || painted.is_none() {
            n = (n + 1) % NUMBERS;
            let wild = fault == "gamut";
            paint(&mut frame, &video, n, wild, painted != Some(wild));
            painted = Some(wild);
        }
        let from = sample(at);
        // La coupure du son, au début d'une image par seconde.
        if fault != "freeze" && n % second == 0 {
            cut = Some(from + if fault == "lip" { LATE } else { 0 });
        }
        let len = (sample(at + step) - from) as usize;
        sound(&mut pcm, &sine, from, len, cut, fault);
        let wait = vw.time_of(at).saturating_sub(mxl.now_ns());
        std::thread::sleep(Duration::from_nanos(wait));
        tick += 1;
        if fault != "drop" || tick % 12 != 0 {
            let f = if fault == "black" { &black } else { &frame };
            {
                let mut s = run.sent.lock().unwrap();
                if s.back().is_none_or(|l| l.0 != n) {
                    s.push_back((n, Instant::now()));
                }
                // Une chaîne garde dix secondes au plus.
                while s.len() > 600 {
                    s.pop_front();
                }
            }
            // Chaque trame à son index exact : après une image manquante, la suivante reste à son
            // heure, calée sur son son.
            if video.interlaced {
                for k in 0..2 {
                    for (d, l) in field
                        .chunks_exact_mut(stride)
                        .zip(f.chunks_exact(stride).skip(k).step_by(2))
                    {
                        d.copy_from_slice(l);
                    }
                    vw.write_grain_v210_at(&field, stride, k == 1, Some(at + k as u64))?;
                }
            } else {
                vw.write_grain_v210_at(f, stride, false, Some(at))?;
            }
        }
        aw.write_at(from, &pcm)?;
        at += step;
        // Trop en retard (le serveur a calé) : on reprend à maintenant.
        let now = vw.index_at(mxl.now_ns());
        if now > at + 4 * step {
            at = now + step;
        }
    }
    Ok(())
}

/// Interroge le Core chaque seconde, à part : il peut répondre tard, et la lecture du retour ne
/// l'attend jamais. Garde reçue une source à la demande, revoit la source, et dit d'où viennent
/// les défauts que le Core compte.
fn watch(run: &Run, app: &App) {
    let mut before: std::collections::HashMap<String, [u64; 2]> = Default::default();
    let mut rises: Vec<Rise> = Vec::new();
    while !run.stop.load(Ordering::Relaxed) {
        let key = app.settings().generator_return;
        if let Ok(s) = app.core.source(&key) {
            *run.back.lock().unwrap() = Some(s);
        }
        let outs: Vec<String> = {
            let o = app.generator.outputs.lock().unwrap();
            o.iter().filter_map(|o| o.2.clone()).collect()
        };
        let back = (!key.is_empty()).then_some((&key, "back"));
        let asked = outs.iter().map(|k| (k, "out")).chain(back);
        let mut read = !outs.is_empty();
        for (k, from) in asked {
            let Some(n) = app.core.status(k).ok().and_then(|s| faults(&s)) else {
                read = false;
                continue;
            };
            if let Some(b) = before.insert(k.clone(), n) {
                let at = Instant::now();
                rises.extend((0..2).filter(|&i| n[i] > b[i]).map(|i| Rise {
                    from,
                    sound: i == 1,
                    at,
                }));
            }
        }
        rises.retain(|r| r.at.elapsed() < Duration::from_secs(2));
        {
            let mut rep = app.generator.report.lock().unwrap();
            rises.iter().for_each(|r| rep.blame(r));
            if read {
                rep.elsewhere(Instant::now());
            }
        }
        for _ in 0..10 {
            if run.stop.load(Ordering::Relaxed) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// Le temps laissé à la chaîne pour se caler avant de la mesurer.
const SETTLE: Duration = Duration::from_secs(1);

/// Lit le retour jusqu'à ce que l'essai s'arrête, que la source choisie change ou que son flux
/// soit à rouvrir.
fn receive(run: &Run, report: &Mutex<Report>, mxl: &Mxl, sent: Video, key: &str, app: &App) {
    let nap = || std::thread::sleep(Duration::from_millis(200));
    let Ok(src) = app.core.source(key) else {
        // Retour débranché (ici ou dans le Routage).
        if key.is_empty() {
            absent(report);
        }
        nap();
        return;
    };
    let Some(id) = src.video.as_deref().map(flow_of) else {
        nap();
        return;
    };
    let reader = mxl
        .is_active(id)
        .then(|| mxl.video_reader(id).ok())
        .flatten();
    let Some(r) = reader else {
        absent(report);
        nap();
        return;
    };
    let v = r.video;
    let step = 1 + v.interlaced as u64;
    let (num, den) = r.grain_rate();
    let sample = |i: u64| (i as u128 * 48_000 * den as u128 / num as u128) as u64;
    let per_second = (sent.rate.0 as f64 / sent.rate.1.max(1) as f64).round() as u32;
    {
        let mut rep = report.lock().unwrap();
        rep.format = Some(format_name(&v));
        rep.fps = v.rate.0 as f64 / v.rate.1.max(1) as f64;
    }
    let ids: Vec<_> = src.audio.iter().map(|a| flow_of(a)).collect();
    let mut ears: Vec<Ear> = Vec::new();
    let mut order = Order::new(&sent, &v);
    let mut next = r.head().map_or(0, |h| h / step * step);
    let mut looked = Instant::now();
    let mut last_new = Instant::now();
    let mut known = Instant::now();
    // La première image de l'essai vue au retour.
    let mut since: Option<Instant> = None;
    let (mut dark, mut wrong) = (0u32, 0u32);
    // Une place vide dans le retour : le Core n'y a pas reçu d'image.
    let mut hole: Option<Rise> = None;
    let mut marks: VecDeque<u64> = VecDeque::new();
    ears.extend(ids.iter().filter_map(|i| Ear::open(mxl, *i)));
    let mut turn = Instant::now();
    while !run.stop.load(Ordering::Relaxed) {
        // La source, revue chaque seconde ; son flux aussi (recréé par son écrivain).
        if looked.elapsed() >= Duration::from_secs(1) {
            looked = Instant::now();
            let chosen = app.settings().generator_return;
            if chosen != key
                || !mxl.is_active(id)
                || mxl.stale(id, r.stamp)
                || run
                    .back
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|s| s.key == key && *s != src)
            {
                nap();
                return;
            }
            ears.retain(|e| mxl.is_active(e.id) && !mxl.stale(e.id, e.r.stamp));
            for i in &ids {
                if !ears.iter().any(|e| e.id == *i) {
                    ears.extend(Ear::open(mxl, *i));
                }
            }
            ears.sort_by_key(|e| ids.iter().position(|i| *i == e.id));
        }
        let head = r.head().unwrap_or(0);
        // L'heure de ce qui vient d'arriver ; un tour qui a traîné ne mesure pas l'aller-retour.
        let now = Instant::now();
        let prompt =
            now.duration_since(std::mem::replace(&mut turn, now)) < Duration::from_millis(20);
        while next + step - 1 <= head {
            match r.avail(next) {
                Avail::NotYet => break,
                // Lu trop tard : ce n'est pas la chaîne qui l'a perdue.
                Avail::TooOld => {
                    next = head / step * step;
                    order.last = None;
                    continue;
                }
                Avail::Missing => {
                    next += step;
                    hole = Some(Rise {
                        from: "back",
                        sound: false,
                        at: now,
                    });
                    continue;
                }
                Avail::Ready => {}
            }
            let read = r.with_grain(next, |a, b| {
                let s = Shot {
                    fields: [Some(a), b],
                    width: v.width as usize,
                    lines: v.grain_lines() as usize,
                };
                let one = s.number(0);
                let two = b.and_then(|_| s.number(1));
                let mark = |f| {
                    s.at(f, (FIELD.0 + FIELD.1) / 2, (DIGITS.0 + DIGITS.1) / 2)
                        .is_some_and(|c| c[0] > 500)
                };
                // Les trames : la même image dans les deux, chacune à sa place.
                let fields = (sent.interlaced && b.is_some() && one.is_some())
                    .then(|| one == two && mark(0) && !mark(1));
                (one.or(two), fields, s.dark(), s.bars())
            });
            // Écrasée pendant sa lecture : ce qu'on y a lu n'est pas une image.
            if matches!(r.avail(next), Avail::TooOld) {
                next = head / step * step;
                order.last = None;
                continue;
            }
            let grain = next;
            next += step;
            last_new = now;
            let Some((n, fields, black, bars)) = read else {
                continue;
            };
            // Une image de cet essai : son départ est connu.
            let left = n.and_then(|n| {
                let s = run.sent.lock().unwrap();
                s.iter().rev().find(|x| x.0 == n).map(|x| (n, x.1))
            });
            let mut rep = report.lock().unwrap();
            let Some((n, gone)) = left else {
                order.blind += 1;
                dark = if black { dark + 1 } else { 0 };
                // Avant la première image de l'essai, la chaîne est encore noire : rien d'anormal.
                let on = dark >= 3 && rep.locked;
                rep.note("black", on, Duration::from_millis(500), now);
                // Une image noire de l'essai garde la chaîne reconnue.
                if black && rep.locked {
                    known = now;
                }
                continue;
            };
            (dark, known) = (0, now);
            let fresh = order.last != Some(n);
            let s = order.see(n);
            // La première seconde, la sortie se cale sur sa source : rien n'est encore compté.
            if now.duration_since(*since.get_or_insert(now)) < SETTLE {
                continue;
            }
            rep.locked = true;
            rep.step(s);
            if fresh && prompt && s != Step::Disordered {
                let ms = now.duration_since(gone).as_secs_f64() * 1000.0;
                (rep.trip_min, rep.trip_max) = match rep.trip {
                    Some(_) => (rep.trip_min.min(ms), rep.trip_max.max(ms)),
                    None => (ms, ms),
                };
                rep.trip = Some(rep.trip.map_or(ms, |t| t + (ms - t) * 0.1));
            }
            if fresh && s != Step::Disordered && n % per_second == 0 {
                marks.push_back(sample(grain));
            }
            let two = Duration::from_secs(2);
            let half = Duration::from_millis(500);
            rep.note("black", false, half, now);
            rep.note("drop", matches!(s, Step::Lost(_)), two, now);
            rep.note("order", s == Step::Disordered, two, now);
            let stuck = s == Step::Repeated && order.same >= order.repeat + 3;
            rep.note("repeat", s == Step::Repeated, two, now);
            rep.note("freeze", stuck, half, now);
            if let Some(h) = hole.take() {
                rep.blame(&h);
            }
            if fields.is_some() {
                rep.fields = fields;
                rep.note("fields", fields == Some(false), two, now);
            }
            if let Some((levels, colors, wild)) = bars {
                (rep.levels, rep.colors) = (Some(levels), Some(colors));
                wrong = if levels && colors || wild {
                    0
                } else {
                    wrong + 1
                };
                rep.note("gamut", wild, half, now);
                rep.note("colors", wrong >= 3, half, now);
            }
        }
        listen(&mut ears, &mut marks, report, now);
        // Rien de l'essai au retour depuis deux secondes.
        if known.elapsed() > Duration::from_secs(2) || last_new.elapsed() > Duration::from_secs(1) {
            (order.last, since) = (None, None);
            absent(report);
        } else {
            let mut r = report.lock().unwrap();
            r.note("absent", false, Duration::ZERO, now);
            r.overdue();
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// Le retour ne montre pas la mire ; un défaut demandé qui n'est pas ressorti le dit.
fn absent(report: &Mutex<Report>) {
    let mut r = report.lock().unwrap();
    r.overdue();
    // Avant sa première image, la chaîne a le temps de partir.
    if r.locked {
        r.note("absent", true, Duration::ZERO, Instant::now());
    }
    r.locked = false;
}

/// Un flux de son du retour, lu à la suite.
struct Ear {
    id: strata_mxl::Uuid,
    r: strata_mxl::AudioReader,
    pos: u64,
    gaps: Gaps,
    notes: Vec<Option<usize>>,
}

impl Ear {
    fn open(mxl: &Mxl, id: strata_mxl::Uuid) -> Option<Ear> {
        if !mxl.is_active(id) {
            return None;
        }
        let r = mxl.audio_reader(id).ok()?;
        let pos = r.written()? + 1;
        Some(Ear {
            id,
            pos,
            gaps: Gaps::default(),
            notes: vec![None; r.channels],
            r,
        })
    }
}

/// Les blocs écoutés (100 ms).
const BLOCK: u64 = 4_800;

fn listen(ears: &mut [Ear], marks: &mut VecDeque<u64>, report: &Mutex<Report>, now: Instant) {
    let mut buf = Vec::new();
    let mut news = false;
    for e in ears.iter_mut() {
        let Some(w) = e.r.written() else { continue };
        // Trop loin derrière, ou un flux repris ailleurs : on repart d'ici.
        if w.abs_diff(e.pos) > 24_000 {
            e.pos = w + 1;
            e.gaps = Gaps::default();
        }
        while e.pos + BLOCK - 1 <= w {
            if e.r.read_at(e.pos, BLOCK as usize, &mut buf) {
                for c in 0..e.r.channels {
                    e.notes[c] = note(&buf, e.r.channels, c);
                }
                for (i, f) in buf.chunks_exact(e.r.channels).enumerate() {
                    let x = f.iter().fold(0f32, |m, x| m.max(x.abs()));
                    e.gaps.push(e.pos + i as u64, x);
                }
                news = true;
            }
            e.pos += BLOCK;
        }
    }
    if !news && !ears.is_empty() {
        return;
    }
    let mut r = report.lock().unwrap();
    r.channels = ears.iter().flat_map(|e| e.notes.iter().copied()).collect();
    if !r.locked {
        return;
    }
    let heard = r.channels.iter().any(|c| c.is_some());
    let mute = !ears.is_empty() && !heard;
    let swapped = r
        .channels
        .iter()
        .enumerate()
        .any(|(i, c)| c.is_some_and(|c| c != i % CHANNELS + 1));
    let hold = Duration::from_millis(300);
    r.note("mute", mute, hold, now);
    r.note("swap", swapped, hold, now);
    if mute || ears.is_empty() {
        r.lip = None;
        marks.clear();
        return;
    }
    // L'image et le son : la coupure la plus proche du début de son image.
    while let Some(&m) = marks.front() {
        let Some(e) = ears.iter().find(|e| e.notes.iter().any(|n| n.is_some())) else {
            break;
        };
        if e.pos < m + 26_400 {
            break;
        }
        marks.pop_front();
        let near = e.gaps.found.iter().min_by_key(|g| g.abs_diff(m));
        r.lip = near
            .filter(|g| g.abs_diff(m) <= 24_000)
            .map(|g| (*g as f64 - m as f64) / 48.0);
    }
    let late = r.lip.is_some_and(|l| l.abs() > 40.0);
    r.note("lip", late, hold, now);
}

// ---------- L'interface ----------

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/strata/outputs", get(channels))
        .route("/strata/inputs", get(inputs))
        .route("/strata/inputs/{id}", axum::routing::put(set_input))
        .route("/api/generator", get(state).post(change))
}

/// Ce que Probe écrit, pour Flux › Routage.
async fn channels() -> Json<Value> {
    Json(
        json!({ "channels": [{ "id": CHANNEL, "name": "Test", "many": true, "outputs": [], "flow": FLOW }] }),
    )
}

/// L'entrée du générateur dans Flux › Routage : le retour qu'il mesure, le même réglage que dans
/// Générateur. Une source supprimée du Core n'y est plus. `monitor` : rien n'en repart, le retour
/// peut donc venir d'un plugin que la mire alimente.
pub const RETURN: &str = "return";

async fn inputs(State(s): State<Arc<App>>, me: User) -> ApiResult<Json<Value>> {
    if !me.admin {
        return Err((StatusCode::FORBIDDEN, "not allowed".into()));
    }
    let name = if crate::strata::speaks_french(&me) {
        "Retour"
    } else {
        "Return"
    };
    let key = blocking(move || {
        let k = s.settings().generator_return;
        let gone = s
            .core
            .sources()
            .is_ok_and(|l| !l.sources.iter().any(|x| x.key == k));
        if gone {
            String::new()
        } else {
            k
        }
    })
    .await?;
    Ok(Json(
        json!({ "inputs": [{ "id": RETURN, "name": name, "source": key, "kinds": ["video"], "monitor": true }] }),
    ))
}

#[derive(Deserialize)]
struct InputPut {
    /// Vide : aucune.
    #[serde(default)]
    source: String,
}

async fn set_input(
    State(s): State<Arc<App>>,
    me: User,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(b): Json<InputPut>,
) -> ApiResult<StatusCode> {
    if !me.admin {
        return Err((StatusCode::FORBIDDEN, "not allowed".into()));
    }
    if id != RETURN {
        return Err((StatusCode::NOT_FOUND, "no such input".into()));
    }
    // Le Core vient de vérifier la source.
    blocking(move || s.update_settings(|x| x.generator_return = b.source.trim().into()))
        .await?
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(StatusCode::NO_CONTENT)
}

async fn state(State(s): State<Arc<App>>, _me: User) -> Json<Value> {
    Json(s.generator.view(&s.settings().generator_return))
}

#[derive(Deserialize)]
struct Change {
    running: Option<bool>,
    source: Option<String>,
    /// Le défaut à provoquer (vide : aucun).
    fault: Option<String>,
}

async fn change(
    State(s): State<Arc<App>>,
    me: User,
    Json(c): Json<Change>,
) -> ApiResult<Json<Value>> {
    let drives = c.running.is_none() && c.fault.is_none() || me.drives(CHANNEL);
    if !me.can(crate::user::GENERATOR) || !drives || (c.source.is_some() && !me.takes(RETURN)) {
        return Err((StatusCode::FORBIDDEN, "not allowed".into()));
    }
    let bad = |e: String| (StatusCode::BAD_REQUEST, e);
    blocking(move || {
        if let Some(k) = c.source {
            s.core.source(&k).map_err(bad)?;
            s.update_settings(|x| x.generator_return = k)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        }
        match c.running {
            Some(true) => {
                let mxl = s.mxl().ok_or_else(|| bad("MXL is not available".into()))?;
                s.generator.follow(&s);
                let back = s.settings().generator_return;
                s.generator.start(&s, mxl, &back).map_err(bad)?;
                tracing::info!("generator started by {}", me.name);
            }
            Some(false) => s.generator.stop(),
            None => {}
        }
        if let Some(f) = c.fault {
            let code = FAULTS.iter().find(|x| **x == f).copied();
            if code.is_none() && !f.is_empty() {
                return Err(bad("unknown fault".into()));
            }
            s.generator.set_fault(code);
        }
        Ok(Json(s.generator.view(&s.settings().generator_return)))
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn video(height: u32, rate: u32, interlaced: bool) -> Video {
        Video {
            width: height * 16 / 9,
            height,
            rate: (rate, 1),
            interlaced,
        }
    }

    /// L'image `n` telle que MXL la rend : ses trames.
    fn shot(v: &Video, n: u32, wild: bool) -> Vec<Vec<u8>> {
        let stride = v210_stride(v.width);
        let mut f = vec![0u8; stride * v.height as usize];
        paint(&mut f, v, n.wrapping_sub(1), wild, true);
        paint(&mut f, v, n, wild, false);
        let fields = 1 + v.interlaced as usize;
        (0..fields)
            .map(|k| {
                f.chunks_exact(stride)
                    .skip(k)
                    .step_by(fields)
                    .flatten()
                    .copied()
                    .collect()
            })
            .collect()
    }

    fn look<'a>(v: &Video, f: &'a [Vec<u8>]) -> Shot<'a> {
        Shot {
            fields: [Some(&f[0]), f.get(1).map(|x| x.as_slice())],
            width: v.width as usize,
            lines: v.grain_lines() as usize,
        }
    }

    #[test]
    fn a_picture_says_its_number() {
        for v in [video(1080, 25, true), video(720, 50, false)] {
            for n in [1, 12_213, 777_777, NUMBERS - 1] {
                let f = shot(&v, n, false);
                let s = look(&v, &f);
                assert_eq!(s.number(0), Some(n));
                if v.interlaced {
                    assert_eq!(s.number(1), Some(n));
                }
                assert_eq!(s.bars(), Some((true, true, false)));
                assert!(!s.dark());
            }
            let f = shot(&v, 5, true);
            let s = look(&v, &f);
            assert_eq!(s.number(0), Some(5));
            assert!(s.bars().unwrap().2, "out of gamut");
        }
    }

    #[test]
    fn black_or_another_picture_has_no_number() {
        let v = video(1080, 25, false);
        let stride = v210_stride(v.width);
        for c in [BLACK, WHITE, [500, 512, 512]] {
            let mut f = vec![0u8; stride * 1080];
            f.chunks_exact_mut(stride)
                .for_each(|l| pack(l, 1920, |_| c));
            let f = [f];
            let s = look(&v, &f);
            assert_eq!(s.number(0), None);
            assert_eq!(s.dark(), c == BLACK);
        }
    }

    #[test]
    fn the_order_of_the_pictures() {
        let v = video(1080, 25, true);
        let mut o = Order::new(&v, &v);
        let seen: Vec<Step> = [1, 2, 4, 4, 3, 5].iter().map(|n| o.see(*n)).collect();
        use Step::*;
        assert_eq!(seen, [Good, Good, Lost(1), Repeated, Disordered, Good]);
        // Des images noires arrivées ne sont pas des pertes.
        o.blind = 3;
        assert_eq!(o.see(9), Good);
        o.last = Some(NUMBERS - 1);
        assert_eq!(o.see(0), Good, "the counter wraps");
        // Un retour deux fois plus rapide montre chaque image deux fois.
        let mut o = Order::new(&v, &video(1080, 50, false));
        let seen: Vec<Step> = [1, 1, 2, 2, 2].iter().map(|n| o.see(*n)).collect();
        assert_eq!(seen, [Good, Good, Good, Good, Repeated]);
        // Deux fois plus lent, une sur deux.
        let mut o = Order::new(&video(1080, 50, false), &v);
        let seen: Vec<Step> = [1, 3, 5, 9].iter().map(|n| o.see(*n)).collect();
        assert_eq!(seen, [Good, Good, Good, Lost(2)]);
    }

    #[test]
    fn each_channel_and_the_cut() {
        let sine: Vec<f32> = (0..48_000)
            .map(|i| (std::f64::consts::TAU * i as f64 / 48_000.0).sin() as f32)
            .collect();
        let mut pcm = Vec::new();
        let notes = |p: &[f32]| (0..8).map(|c| note(p, 8, c)).collect::<Vec<_>>();
        sound(&mut pcm, &sine, 96_000, 4_800, None, "");
        assert_eq!(notes(&pcm), (1..=8).map(Some).collect::<Vec<_>>());
        sound(&mut pcm, &sine, 96_000, 4_800, None, "swap");
        assert_eq!(notes(&pcm)[..3], [Some(2), Some(1), Some(3)]);
        sound(&mut pcm, &sine, 96_000, 4_800, None, "mute");
        assert_eq!(notes(&pcm), [None; 8]);
        // La coupure se retrouve à moins d'une demi-milliseconde.
        let mut g = Gaps::default();
        sound(&mut pcm, &sine, 0, 48_000, Some(30_011), "");
        for (i, f) in pcm.as_chunks::<8>().0.iter().enumerate() {
            g.push(i as u64, f.iter().fold(0f32, |m, x| m.max(x.abs())));
        }
        assert_eq!(g.found.len(), 1);
        assert!(g.found[0].abs_diff(30_011) < 24, "{:?}", g.found);
    }

    #[test]
    fn a_fault_comes_out_once() {
        let (mut r, now) = (Report::default(), Instant::now());
        let hold = Duration::from_millis(500);
        r.fault = Some(("mute", now, false));
        r.note("mute", true, hold, now);
        r.note("mute", true, hold, now);
        r.note("lip", true, hold, now);
        assert_eq!(r.log.len(), 1);
        assert_eq!((r.log[0].code.as_str(), r.log[0].mark), ("mute", "found"));
        r.fault = None;
        r.note("mute", false, hold, now + hold);
        r.note("mute", true, hold, now + hold);
        assert_eq!(r.log[0].mark, "bad");
    }

    #[test]
    fn the_core_says_where_a_fault_comes_from() {
        let status = |v: u64, a: u64| {
            json!({ "ip": { "flows": [
                { "essence": "video", "io": { "incomplete": v, "mtlTx": { "epochDrop": 1 } } },
                { "essence": "audio", "io": { "unrecovered": a } },
                { "essence": "data", "io": { "unrecovered": 9 } },
            ] } })
        };
        assert_eq!(faults(&status(3, 2)), Some([4, 2]));
        assert_eq!(faults(&json!({ "ip": null })), None);
        let mut r = Report::default();
        r.say("drop", "bad");
        r.say("mute", "bad");
        r.say("black", "found");
        let rise = |from, sound, late| Rise {
            from,
            sound,
            at: Instant::now() + Duration::from_secs(late),
        };
        let from = |r: &Report| r.log.iter().map(|l| l.from).collect::<Vec<_>>();
        r.blame(&rise("back", false, 9));
        assert_eq!(from(&r), ["", "", ""], "too late to be the same one");
        r.blame(&rise("back", false, 2));
        assert_eq!(from(&r), ["", "", "back"]);
        r.blame(&rise("out", false, 2));
        r.blame(&rise("back", false, 2));
        assert_eq!(from(&r), ["", "", "out"], "the output comes first");
        r.blame(&rise("back", true, 1));
        assert_eq!(from(&r), ["", "back", "out"]);
    }

    #[test]
    fn a_fault_the_core_did_not_count_is_between() {
        let mut r = Report::default();
        r.say("drop", "bad");
        r.say("swap", "bad");
        r.say("mute", "found");
        r.say("repeat", "bad");
        r.log[0].from = "back";
        let from = |r: &Report| r.log.iter().map(|l| l.from).collect::<Vec<_>>();
        let after = |s| Instant::now() + Duration::from_secs(s);
        r.elsewhere(after(3));
        assert_eq!(
            from(&r),
            ["back", "", "", ""],
            "the counters may still tell"
        );
        r.elsewhere(after(30));
        assert_eq!(
            from(&r),
            ["back", "", "", ""],
            "not read at the time: unknown"
        );
        r.elsewhere(after(7));
        assert_eq!(from(&r), ["back", "", "", "between"]);
    }

    #[test]
    fn formats() {
        assert_eq!(parse_format("1080i50"), Some(video(1080, 25, true)));
        assert_eq!(parse_format("720p50"), Some(video(720, 50, false)));
        assert_eq!(parse_format("1080p59.94").unwrap().rate, (60_000, 1001));
        assert_eq!(parse_format("auto"), None);
    }
}
