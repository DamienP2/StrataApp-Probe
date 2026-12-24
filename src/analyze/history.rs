//! L'historique d'une source analysée et son journal d'événements (2000 au plus) : ce qui s'est
//! passé pendant qu'on regardait ailleurs.
//!
//! - Les séries : un nombre (ou rien) par seconde, toutes alignées sur la même horloge ; les dix
//!   dernières minutes seconde par seconde, et 24 h résumées par pas (5 s sur 1 h, 30 s sur 6 h,
//!   2 min sur 24 h : 720 valeurs chacun, la mémoire reste bornée).
//! - Les états (noir, figée, silence, saturation, pas d'image, pertes) : un masque de bits par
//!   seconde (par pas : tous ceux du pas), dessiné en bandes.
//! - Les événements : le début et la fin d'un défaut (avec sa durée), les pertes de paquets, les
//!   changements de format, l'horloge PTP.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};

use super::health::level_of;

/// Dix minutes, une mesure par seconde.
pub const SPAN: usize = 600;
/// Les pas résumés (s) : 1 h, 6 h et 24 h en `STEPS_LEN` valeurs.
pub const STEPS: [i64; 3] = [5, 30, 120];
pub const STEPS_LEN: usize = 720;
/// Le journal garde les 2000 derniers événements.
pub const EVENTS: usize = 2000;

/// Les bits d'état d'une seconde.
pub const BLACK: u32 = 1;
pub const FROZEN: u32 = 2;
pub const SILENCE: u32 = 4;
pub const CLIP: u32 = 8;
pub const NO_PICTURE: u32 = 16;
pub const LOSS: u32 = 32;
pub const NO_SOUND: u32 = 64;
pub const LIP: u32 = 128;
pub const PTP: u32 = 256;
/// La sonie hors cible (l'alerte).
pub const LOUD: u32 = 512;
/// Des paquets perdus pour de bon (aucun réseau ne les a apportés).
pub const LOST: u32 = 1024;

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Info,
    Warn,
    Error,
}

#[derive(Serialize, Clone, Debug)]
pub struct Event {
    pub id: u64,
    /// L'heure (ms depuis 1970).
    pub t: i64,
    pub level: Level,
    /// Le code de l'événement (`black`, `blackEnd`, `loss`…), traduit par l'interface.
    pub code: &'static str,
    pub args: Value,
}

/// Un état qui commence et finit : un événement à chaque bout, la durée à la fin. Sa gravité est
/// celle de son code (`health::level_of`).
#[derive(Default)]
struct Watch {
    since: Option<i64>,
    /// Les détails du début (repris à la fin : « silence sur 7-8 » … « revenu sur 7-8 »).
    args: Value,
}

/// Des séries alignées et leurs états, `cap` valeurs au plus.
#[derive(Default)]
struct Lanes {
    series: BTreeMap<&'static str, VecDeque<Option<f32>>>,
    states: VecDeque<u32>,
}

impl Lanes {
    /// `n` valeurs absentes (des secondes, ou des pas, sautés).
    fn gap(&mut self, n: usize, cap: usize) {
        for _ in 0..n.min(cap) {
            for s in self.series.values_mut() {
                s.push_back(None);
            }
            self.states.push_back(0);
        }
        self.trim(cap);
    }

    fn push(&mut self, values: &[(&'static str, Option<f32>)], state: u32, cap: usize) {
        let len = self.states.len();
        for (k, v) in values {
            let s = self
                .series
                .entry(k)
                .or_insert_with(|| std::iter::repeat_n(None, len).collect());
            s.push_back(*v);
        }
        for (k, s) in self.series.iter_mut() {
            if !values.iter().any(|(n, _)| n == k) {
                s.push_back(None);
            }
        }
        self.states.push_back(state);
        self.trim(cap);
    }

    fn trim(&mut self, cap: usize) {
        for s in self.series.values_mut() {
            while s.len() > cap {
                s.pop_front();
            }
        }
        while self.states.len() > cap {
            self.states.pop_front();
        }
    }
}

/// Comment une série se résume sur un pas : des paquets se comptent (la somme du pas), un délai
/// ou une crête se lit au pire (le plus haut), le reste en moyenne.
fn summed(name: &str) -> bool {
    matches!(name, "loss" | "lossA" | "lossB" | "missing" | "ts")
}
fn worst(name: &str) -> bool {
    matches!(name, "peak" | "rtt" | "late")
}

#[derive(Clone, Copy, Default)]
struct Acc {
    sum: f64,
    max: f32,
    n: u32,
}

impl Acc {
    fn add(&mut self, v: f32) {
        self.max = if self.n == 0 { v } else { self.max.max(v) };
        self.sum += v as f64;
        self.n += 1;
    }

    fn value(&self, name: &str) -> Option<f32> {
        (self.n > 0).then(|| {
            if summed(name) {
                self.sum as f32
            } else if worst(name) {
                self.max
            } else {
                (self.sum / self.n as f64) as f32
            }
        })
    }
}

/// Les secondes résumées par pas de `step` secondes.
struct Steps {
    step: i64,
    lanes: Lanes,
    /// Le pas en cours (son début, s depuis 1970) et ce qu'il a reçu.
    at: Option<i64>,
    acc: BTreeMap<&'static str, Acc>,
    state: u32,
}

impl Steps {
    fn new(step: i64) -> Steps {
        Steps {
            step,
            lanes: Lanes::default(),
            at: None,
            acc: BTreeMap::new(),
            state: 0,
        }
    }

    /// Le pas en cours, résumé.
    fn current(&self) -> Vec<(&'static str, Option<f32>)> {
        self.acc.iter().map(|(k, a)| (*k, a.value(k))).collect()
    }

    fn sample(&mut self, t: i64, values: &[(&'static str, Option<f32>)], state: u32) {
        let at = t.div_euclid(self.step) * self.step;
        if let Some(cur) = self.at {
            if at < cur {
                return;
            }
            if at > cur {
                let done = self.current();
                self.lanes.push(&done, self.state, STEPS_LEN);
                self.lanes
                    .gap(((at - cur) / self.step - 1) as usize, STEPS_LEN);
                self.acc.clear();
                self.state = 0;
            }
        }
        self.at = Some(at);
        for (k, v) in values {
            let a = self.acc.entry(k).or_default();
            if let Some(v) = v {
                a.add(*v);
            }
        }
        self.state |= state;
    }
}

pub struct History {
    /// L'heure de la dernière mesure (s depuis 1970).
    pub last: Option<i64>,
    fine: Lanes,
    steps: Vec<Steps>,
    events: VecDeque<Event>,
    next_id: u64,
    watches: BTreeMap<&'static str, Watch>,
    /// Depuis quand (ms) aucun défaut n'est en cours : la fin du dernier, ou la première mesure.
    ok_since: Option<i64>,
}

impl Default for History {
    fn default() -> History {
        History {
            last: None,
            fine: Lanes::default(),
            steps: STEPS.iter().map(|s| Steps::new(*s)).collect(),
            events: VecDeque::new(),
            next_id: 0,
            watches: BTreeMap::new(),
            ok_since: None,
        }
    }
}

impl History {
    /// Une seconde de plus : les valeurs de chaque série (absente : rien) et les états.
    pub fn sample(&mut self, t: i64, values: &[(&'static str, Option<f32>)], state: u32) {
        if self.last.is_some_and(|l| t <= l) {
            return;
        }
        // Une seconde sautée (le fil a pris du retard) : des trous, l'axe reste juste.
        if let Some(l) = self.last {
            self.fine
                .gap((t - l - 1).clamp(0, SPAN as i64) as usize, SPAN);
        }
        if self.ok_since.is_none() && !self.faulty() {
            self.ok_since = Some(t * 1000);
        }
        self.fine.push(values, state, SPAN);
        for s in &mut self.steps {
            s.sample(t, values, state);
        }
        self.last = Some(t);
    }

    /// Un défaut (erreur ou avertissement) est en cours.
    fn faulty(&self) -> bool {
        self.levels().any(|l| l != Level::Info)
    }

    /// La gravité de chaque état en cours.
    pub fn levels(&self) -> impl Iterator<Item = Level> + '_ {
        self.watches
            .iter()
            .filter(|(_, w)| w.since.is_some())
            .map(|(code, _)| level_of(code))
    }

    /// L'analyse reprend après un arrêt : ce qui était en cours alors n'est plus connu (sans
    /// événement : l'arrêt n'est pas un défaut), les courbes gardent un trou.
    pub fn resume(&mut self) {
        self.watches.values_mut().for_each(|w| w.since = None);
        self.ok_since = None;
    }

    pub fn event(&mut self, t: i64, code: &'static str, args: Value) {
        let level = level_of(code);
        self.next_id += 1;
        self.events.push_back(Event {
            id: self.next_id,
            t,
            level,
            code,
            args,
        });
        while self.events.len() > EVENTS {
            self.events.pop_front();
        }
    }

    /// Un défaut suivi : `code` quand il commence, `end` (avec sa durée en s) quand il finit.
    pub fn watch(&mut self, t: i64, on: bool, code: &'static str, end: &'static str, args: Value) {
        let w = self.watches.entry(code).or_default();
        match (on, w.since) {
            (true, None) => {
                w.since = Some(t);
                w.args = args.clone();
                self.event(t, code, args);
            }
            (false, Some(s)) => {
                w.since = None;
                let mut a = std::mem::take(&mut w.args);
                let secs = json!(((t - s) as f64 / 1000.0 * 10.0).round() / 10.0);
                match &mut a {
                    Value::Object(m) => {
                        m.insert("s".into(), secs);
                    }
                    _ => a = json!({ "s": secs }),
                }
                self.event(t, end, a);
                if level_of(code) != Level::Info && !self.faulty() {
                    self.ok_since = Some(t);
                }
            }
            _ => {}
        }
    }

    /// Les détails d'un défaut en cours, mis à jour (les réseaux touchés qui changent).
    pub fn refresh(&mut self, code: &'static str, args: Value) {
        if let Some(w) = self.watches.get_mut(code).filter(|w| w.since.is_some()) {
            w.args = args;
        }
    }

    /// Depuis quand ce défaut dure (None : il n'est pas en cours).
    pub fn since(&self, code: &str) -> Option<i64> {
        self.watches.get(code).and_then(|w| w.since)
    }

    /// D'où vient le défaut commencé à `t`, su après coup : dit par l'alarme et par son événement.
    /// Rien s'il a fini entre-temps (ce qu'on a écouté depuis n'en dit rien).
    pub fn origin(&mut self, code: &'static str, t: i64, from: &str) {
        let Some(w) = self.watches.get_mut(code).filter(|w| w.since == Some(t)) else {
            return;
        };
        w.args["origin"] = json!(from);
        if let Some(e) = self
            .events
            .iter_mut()
            .rev()
            .find(|e| e.code == code && e.t == t)
        {
            e.args["origin"] = json!(from);
        }
    }

    /// Depuis quand (ms) la source est sans défaut ; None : un défaut est en cours.
    pub fn ok_since(&self) -> Option<i64> {
        if self.faulty() {
            None
        } else {
            self.ok_since
        }
    }

    /// Ce qui est en cours (le plus grave d'abord) : code, niveau, depuis quand (s), détails.
    pub fn active(&self, now: i64) -> Vec<Value> {
        let mut v: Vec<(&&'static str, &Watch)> = self
            .watches
            .iter()
            .filter(|(_, w)| w.since.is_some())
            .collect();
        v.sort_by_key(|(code, _)| match level_of(code) {
            Level::Error => 0,
            Level::Warn => 1,
            Level::Info => 2,
        });
        v.into_iter()
            .map(|(code, w)| json!({ "code": code, "level": level_of(code), "s": ((now - w.since.unwrap_or(now)) as f64 / 1000.0).round(), "args": w.args }))
            .collect()
    }

    pub fn clear_events(&mut self) {
        self.events.clear();
    }

    /// Pour l'interface : les séries, les états, et les derniers événements (`limit`).
    pub fn view(&self, limit: usize) -> Value {
        let errors = self
            .events
            .iter()
            .filter(|e| e.level == Level::Error)
            .count();
        let warnings = self
            .events
            .iter()
            .filter(|e| e.level == Level::Warn)
            .count();
        json!({
            "end": self.last,
            "step": 1,
            "length": self.fine.states.len(),
            "series": self.fine.series,
            "states": self.fine.states,
            "events": self.events.iter().rev().take(limit).collect::<Vec<_>>(),
            "total": self.events.len(),
            "errors": errors,
            "warnings": warnings,
        })
    }

    /// Les `range` dernières secondes : seconde par seconde jusqu'à dix minutes, au-delà par pas
    /// (720 valeurs au plus) ; les événements de cette durée, et ses défauts et alertes.
    pub fn view_range(&self, range: i64) -> Value {
        let range = range.clamp(1, STEPS[STEPS.len() - 1] * STEPS_LEN as i64);
        let (end, step, series, states) = if range <= SPAN as i64 {
            let n = self.fine.states.len().min(range as usize);
            let tail = |v: &VecDeque<Option<f32>>| {
                v.iter()
                    .skip(v.len() - n.min(v.len()))
                    .copied()
                    .collect::<Vec<_>>()
            };
            let series: BTreeMap<&str, Vec<Option<f32>>> = self
                .fine
                .series
                .iter()
                .map(|(k, v)| (*k, tail(v)))
                .collect();
            let states: Vec<u32> = self
                .fine
                .states
                .iter()
                .skip(self.fine.states.len() - n)
                .copied()
                .collect();
            (self.last, 1, series, states)
        } else {
            let st = self
                .steps
                .iter()
                .find(|s| s.step * STEPS_LEN as i64 >= range)
                .unwrap_or(&self.steps[self.steps.len() - 1]);
            // Les pas finis, puis celui en cours (la dernière valeur, comme en direct).
            let cur = st.current();
            let mut series: BTreeMap<&str, Vec<Option<f32>>> = BTreeMap::new();
            let mut states: Vec<u32> = st.lanes.states.iter().copied().collect();
            let len = states.len();
            for (k, v) in &st.lanes.series {
                series.insert(k, v.iter().copied().collect());
            }
            if st.at.is_some() {
                for (k, v) in &cur {
                    series.entry(k).or_insert_with(|| vec![None; len]).push(*v);
                }
                for (k, v) in series.iter_mut() {
                    if v.len() == len && !cur.iter().any(|(n, _)| n == k) {
                        v.push(None);
                    }
                }
                states.push(st.state);
            }
            let n = (((range + st.step - 1) / st.step) as usize).min(states.len());
            for v in series.values_mut() {
                v.drain(..v.len() - n);
            }
            states.drain(..states.len() - n);
            (st.at, st.step, series, states)
        };
        let from = end.map_or(i64::MIN, |e| (e - range) * 1000);
        let events: Vec<&Event> = self
            .events
            .iter()
            .rev()
            .take_while(|e| e.t >= from)
            .collect();
        json!({
            "end": end,
            "step": step,
            "length": states.len(),
            "series": series,
            "states": states,
            "errors": events.iter().filter(|e| e.level == Level::Error).count(),
            "warnings": events.iter().filter(|e| e.level == Level::Warn).count(),
            "total": events.len(),
            "events": events,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_stay_aligned() {
        let mut h = History::default();
        h.sample(100, &[("a", Some(1.0))], 0);
        h.sample(101, &[("a", Some(2.0)), ("b", Some(5.0))], BLACK);
        // Une seconde sautée : un trou partout.
        h.sample(103, &[("b", Some(6.0))], 0);
        let v = h.view(10);
        assert_eq!(v["length"], 4);
        assert_eq!(v["series"]["a"], json!([1.0, 2.0, null, null]));
        assert_eq!(v["series"]["b"], json!([null, 5.0, null, 6.0]));
        assert_eq!(v["states"], json!([0, 1, 0, 0]));
        for t in 0..700 {
            h.sample(200 + t, &[("a", Some(0.0))], 0);
        }
        assert_eq!(h.view(0)["length"], SPAN);
        assert_eq!(h.view(0)["series"]["b"].as_array().unwrap().len(), SPAN);
    }

    #[test]
    fn a_fault_has_a_start_and_an_end() {
        let mut h = History::default();
        h.watch(1_000, true, "legLoss", "legLossEnd", json!({}));
        h.watch(1_500, true, "legLoss", "legLossEnd", json!({}));
        h.watch(3_500, false, "legLoss", "legLossEnd", json!({}));
        h.watch(
            4_000,
            true,
            "lost",
            "lostEnd",
            json!({ "channels": [7, 8] }),
        );
        h.watch(5_000, false, "lost", "lostEnd", json!({ "channels": [] }));
        assert_eq!(
            h.view(10)["events"][0]["args"],
            json!({ "channels": [7, 8], "s": 1.0 })
        );
        let v = h.view(10);
        assert_eq!(v["total"], 4);
        assert_eq!(v["events"][2]["code"], "legLossEnd");
        assert_eq!(v["events"][2]["args"]["s"], 2.5);
        assert_eq!((&v["warnings"], &v["errors"]), (&json!(1), &json!(1)));
    }

    #[test]
    fn long_views_are_summed_up_by_step() {
        let mut h = History::default();
        // Une heure et demie : la sonie, des paquets manquants à la 100e seconde, un délai.
        let t0 = 1_000_080; // un multiple de 120 : les pas tombent juste
        for i in 0..5400 {
            let miss = if i == 100 {
                7.0
            } else if i == 101 {
                3.0
            } else {
                0.0
            };
            let state = if i == 100 { LOSS } else { 0 };
            h.sample(
                t0 + i,
                &[
                    ("momentary", Some(-23.0 + (i % 2) as f32)),
                    ("lossA", Some(miss)),
                    ("rtt", Some(if i == 102 { 90.0 } else { 20.0 })),
                ],
                state,
            );
        }
        let v = h.view_range(300);
        assert_eq!(v["step"], 1);
        assert_eq!(v["length"], 300);
        assert_eq!(v["end"], t0 + 5399);
        let v = h.view_range(3600);
        assert_eq!(v["step"], 5);
        assert_eq!(v["length"], 720);
        let v = h.view_range(86_400);
        assert_eq!(v["step"], 120);
        // 5400 s en pas de 2 min : 45 pas.
        assert_eq!(v["length"], 45);
        assert_eq!(v["end"], t0 + 5280);
        // Le premier pas : les paquets s'additionnent, le délai au pire, la sonie en moyenne.
        assert_eq!(v["series"]["lossA"][0], 10.0);
        assert_eq!(v["series"]["rtt"][0], 90.0);
        assert_eq!(v["series"]["momentary"][0], -22.5);
        assert_eq!(v["states"][0], LOSS);
        assert_eq!(v["states"][1], 0);
        let v = h.view_range(6 * 3600);
        assert_eq!(v["step"], 30);
        assert_eq!(v["length"], 180);
    }

    #[test]
    fn steps_keep_a_bounded_memory_and_holes() {
        let mut h = History::default();
        let t0 = 0;
        for i in 0..(3 * 86_400) {
            h.sample(t0 + i, &[("mbps", Some(1.0))], 0);
        }
        for s in &h.steps {
            assert!(s.lanes.states.len() <= STEPS_LEN);
            assert!(s.lanes.series["mbps"].len() <= STEPS_LEN);
        }
        assert_eq!(h.view_range(86_400)["length"], STEPS_LEN);
        // Dix minutes sans mesure, puis une nouvelle série : des trous, tout reste aligné.
        let t1 = t0 + 3 * 86_400 + 600;
        h.sample(t1, &[("mbps", Some(2.0)), ("rtt", Some(5.0))], 0);
        let v = h.view_range(3600);
        let n = v["length"].as_u64().unwrap() as usize;
        assert_eq!(v["series"]["mbps"].as_array().unwrap().len(), n);
        assert_eq!(v["series"]["rtt"].as_array().unwrap().len(), n);
        assert_eq!(v["series"]["mbps"][n - 1], 2.0);
        assert_eq!(v["series"]["mbps"][n - 2], Value::Null);
        assert_eq!(v["series"]["rtt"][0], Value::Null);
    }

    #[test]
    fn long_views_keep_the_events_of_their_time() {
        let mut h = History::default();
        h.sample(10_000, &[], 0);
        h.event(5_000_000, "unrecovered", json!({}));
        h.event(15_000_000, "ts", json!({}));
        h.sample(10_000 + 2 * 3600, &[], 0);
        let v = h.view_range(3600);
        assert_eq!(v["total"], 1);
        assert_eq!(v["warnings"], 1);
        assert_eq!(v["errors"], 0);
        assert_eq!(h.view_range(86_400)["total"], 2);
    }

    #[test]
    fn ok_since_the_end_of_the_last_fault() {
        let mut h = History::default();
        h.sample(100, &[], 0);
        assert_eq!(h.ok_since(), Some(100_000));
        h.watch(150_000, true, "legLoss", "legLossEnd", json!({}));
        h.watch(151_000, true, "lost", "lostEnd", json!({}));
        assert_eq!(h.ok_since(), None);
        h.watch(160_000, false, "legLoss", "legLossEnd", json!({}));
        assert_eq!(h.ok_since(), None);
        h.watch(170_000, false, "lost", "lostEnd", json!({}));
        assert_eq!(h.ok_since(), Some(170_000));
    }

    #[test]
    fn what_the_picture_shows_is_only_information() {
        let mut h = History::default();
        h.sample(100, &[], 0);
        for code in [
            "black",
            "frozen",
            "silence",
            "gamut",
            "loudness",
            "ptpUnlocked",
        ] {
            h.watch(101_000, true, code, "end", json!({}));
        }
        assert_eq!(h.ok_since(), Some(100_000), "la source reste sans défaut");
        assert!(h.active(102_000).iter().all(|a| a["level"] == "info"));
        let v = h.view(10);
        assert_eq!((&v["errors"], &v["warnings"]), (&json!(0), &json!(0)));
    }

    #[test]
    fn a_pause_leaves_a_hole_and_is_not_a_fault() {
        let mut h = History::default();
        h.sample(100, &[("mbps", Some(1.0))], 0);
        h.watch(100_500, true, "lost", "lostEnd", json!({}));
        h.resume();
        h.sample(160, &[("mbps", Some(2.0))], 0);
        let v = h.view(10);
        assert_eq!(v["length"], 61);
        assert_eq!(v["series"]["mbps"][0], 1.0);
        assert_eq!(v["series"]["mbps"][30], Value::Null);
        assert_eq!(v["series"]["mbps"][60], 2.0);
        assert_eq!(v["total"], 1, "le journal d'avant, sans rien de plus");
        assert!(h.active(160_000).is_empty());
        assert_eq!(h.ok_since(), Some(160_000));
    }

    #[test]
    fn a_sound_fault_learns_its_origin_only_while_it_lasts() {
        let mut h = History::default();
        h.watch(1_000, true, "noSound", "noSoundEnd", json!({}));
        // Une écoute d'un défaut plus ancien n'en dit rien.
        h.origin("noSound", 500, "source");
        assert!(h.active(2_000)[0]["args"]["origin"].is_null());
        h.origin("noSound", 1_000, "core");
        assert_eq!(h.active(2_000)[0]["args"]["origin"], "core");
        h.watch(9_000, false, "noSound", "noSoundEnd", json!({}));
        h.origin("noSound", 1_000, "source");
        let said: Vec<_> = h.events.iter().map(|e| e.args["origin"].clone()).collect();
        assert_eq!(said, ["core", "core"]);
    }
}
