//! Tests de limites (§7 scénarios 1 à 6 et 8, côté logique) sur les fixtures communes
//! (catalog/fixtures) : mêmes cas, mêmes attendus que web/src/probe/caps/caps.test.ts.
use super::anc::{decode_anc, AncInput};
use super::budget::{check_budget, BudgetInput};
use super::evaluate::{evaluate_capability, Availability, CapabilityRequest};
use super::generator::{validate_generator, GeneratorPlan};
use super::mix::{mix_block, mix_matrix};
use super::rational::{frame_time_ns, parse_format_label, parse_rate, rtp_timestamp, Rational};
use super::reserve::{capacities_of, Demand, Pool, SharedPool};
use super::*;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

fn fx(name: &str) -> Value {
    let text = match name {
        "evaluate" => include_str!("../../catalog/fixtures/evaluate.json"),
        "budget" => include_str!("../../catalog/fixtures/budget.json"),
        "reservations" => include_str!("../../catalog/fixtures/reservations.json"),
        "mix" => include_str!("../../catalog/fixtures/mix.json"),
        "rates" => include_str!("../../catalog/fixtures/rates.json"),
        "anc" => include_str!("../../catalog/fixtures/anc.json"),
        "generator" => include_str!("../../catalog/fixtures/generator.json"),
        _ => unreachable!(),
    };
    serde_json::from_str(text).unwrap()
}

fn de<T: serde::de::DeserializeOwned>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("{e}: {v}"))
}

fn name(v: &Value) -> String {
    serde_json::to_value(v)
        .unwrap()
        .as_str()
        .unwrap_or_default()
        .to_string()
}

fn s<T: serde::Serialize>(x: T) -> String {
    serde_json::to_value(x)
        .unwrap()
        .as_str()
        .unwrap_or_default()
        .to_string()
}

#[test]
fn catalog_loads_and_is_consistent() {
    let c = catalog();
    assert!(c.check().is_empty());
    assert_eq!(
        c.profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
        ["TECH_SPECS", "FW_6_5_1_8_2"]
    );
    let fw = &c.documents["FW_6_5_1_8_2"];
    assert_eq!(
        (fw.version.as_deref(), fw.date.as_str()),
        (Some("6.5.1-8-2"), "2026-12-17")
    );
    // Un champ inconnu ou un renvoi cassé : refusé.
    let mut v: Value = serde_json::from_str(CATALOG_JSON).unwrap();
    v["rules"][0]["colour"] = "x".into();
    assert!(Catalog::parse(&v.to_string()).is_err());
    let mut v: Value = serde_json::from_str(CATALOG_JSON).unwrap();
    v["rules"][0]["transports"] = serde_json::json!(["ST2110-99"]);
    assert!(Catalog::parse(&v.to_string())
        .unwrap_err()
        .contains("unknown transport"));
    let mut v: Value = serde_json::from_str(CATALOG_JSON).unwrap();
    v["rules"][0]["proof"] = "maybe".into();
    assert!(Catalog::parse(&v.to_string()).is_err());
}

#[test]
fn limits_from_options() {
    let c = catalog();
    let p = |opts: &[&str], iv: Option<u32>| CapabilityProfile {
        document: "TECH_SPECS".into(),
        options: opts.iter().map(|s| s.to_string()).collect(),
        iv_users: iv,
    };
    let base = c.limits(&p(&[], None), None);
    assert_eq!(
        (
            base.path_analysis_gbps,
            base.total_analysis_gbps,
            base.iv_users,
            base.jpegxs_flows,
            base.generators
        ),
        (40, 80, 2, 0, 0)
    );
    let full = c.limits(
        &p(&["40GBPS-OPT", "IV-OPT", "JPEGXS-OPT", "GEN5-OPT"], Some(8)),
        None,
    );
    assert_eq!(
        (
            full.path_analysis_gbps,
            full.total_analysis_gbps,
            full.iv_users,
            full.jpegxs_flows,
            full.generators,
            full.generator_streams
        ),
        (60, 120, 8, 8, 5, 15)
    );
    assert_eq!(c.limits(&p(&["IV-OPT"], Some(12)), None).iv_users, 8);
    let mut q = p(&["IV-OPT", "IV-OPT", "NOPE", "BASE"], Some(1));
    q.clamp(c);
    assert_eq!(
        (q.options, q.iv_users),
        (vec!["IV-OPT".to_string()], Some(3))
    );
}

#[test]
fn evaluate_fixtures() {
    let f = fx("evaluate");
    let c = catalog();
    let mut n = 0;
    for case in f["cases"].as_array().unwrap() {
        let profile: CapabilityProfile = de(&f["profiles"][case["profile"].as_str().unwrap()]);
        let runtime: Runtime = de(&f["runtimes"][case["runtime"].as_str().unwrap()]);
        let req: CapabilityRequest = de(&case["request"]);
        let r = evaluate_capability(&req, &profile, &runtime, c).unwrap();
        let e = &case["expect"];
        let what = case["name"].as_str().unwrap();
        assert_eq!(s(r.status), name(&e["status"]), "{what}");
        assert_eq!(s(r.documentary), name(&e["documentary"]), "{what}");
        assert_eq!(s(r.availability), name(&e["availability"]), "{what}");
        assert_eq!(
            r.observe_only,
            e["observeOnly"].as_bool().unwrap(),
            "{what}"
        );
        assert_eq!(r.live, r.availability == Availability::Live, "{what}");
        let mut codes: Vec<String> = r.reasons.iter().map(|x| x.code.clone()).collect();
        codes.sort();
        let want: Vec<String> = de(&e["reasons"]);
        assert_eq!(codes, want, "{what}");
        let rules: Vec<String> = r.evidence.iter().map(|x| x.rule.clone()).collect();
        let want: Vec<String> = de(&e["evidence"]);
        assert_eq!(rules, want, "{what}");
        // Aucun succès LIVE construit avec des données DEMO ou REPLAY.
        for rt in ["demo", "replay"] {
            let demo: Runtime = de(&f["runtimes"][rt]);
            assert!(!evaluate_capability(&req, &profile, &demo, c).unwrap().live);
        }
        n += 1;
    }
    assert!(n >= 90, "{n} cases");
}

#[test]
fn budget_fixtures() {
    let c = catalog();
    for case in fx("budget")["cases"].as_array().unwrap() {
        let what = case["name"].as_str().unwrap();
        let input: BudgetInput = de(&case["input"]);
        let profile: CapabilityProfile = de(&case["profile"]);
        let declared: Option<Vec<String>> = case.get("declared").map(de);
        let r = check_budget(&input, &profile, declared.as_deref(), c);
        let e = &case["expect"];
        assert_eq!(s(r.status), name(&e["status"]), "{what}");
        let paths: Vec<String> = r.paths.iter().map(|p| s(p.status)).collect();
        assert_eq!(paths, de::<Vec<String>>(&e["paths"]), "{what}");
        let budgets: Vec<f64> = r.paths.iter().map(|p| p.budget_gbps).collect();
        assert_eq!(budgets, de::<Vec<f64>>(&e["budgets"]), "{what}");
        let planned: Vec<f64> = r.paths.iter().map(|p| p.planned_gbps).collect();
        assert_eq!(planned, de::<Vec<f64>>(&e["planned"]), "{what}");
        if let Some(i) = e.get("incomplete") {
            let got: Vec<bool> = r.paths.iter().map(|p| p.incomplete).collect();
            assert_eq!(got, de::<Vec<bool>>(i), "{what}");
        }
        if let Some(j) = e.get("jpegxs") {
            assert_eq!(
                (r.jpegxs.used as u64, r.jpegxs.limit as u64),
                (j["used"].as_u64().unwrap(), j["limit"].as_u64().unwrap()),
                "{what}"
            );
        }
        let t = &e["total"];
        assert_eq!(
            r.total.budget_gbps,
            t["budgetGbps"].as_f64().unwrap(),
            "{what}"
        );
        assert_eq!(
            r.total.planned_gbps,
            t["plannedGbps"].as_f64().unwrap(),
            "{what}"
        );
        assert_eq!(
            r.total.useful_gbps,
            t["usefulGbps"].as_f64().unwrap(),
            "{what}"
        );
        assert_eq!(s(r.total.status), name(&t["status"]), "{what}");
        if let Some(o) = t.get("observedGbps") {
            assert_eq!(r.total.observed_gbps, o.as_f64(), "{what}");
        }
        let mut codes: Vec<String> = r.reasons.iter().map(|x| x.code.clone()).collect();
        codes.sort();
        assert_eq!(codes, de::<Vec<String>>(&e["reasons"]), "{what}");
    }
}

fn pool_for(case: &Value) -> Pool {
    let profile: CapabilityProfile = de(&case["profile"]);
    let ifs: Vec<(String, f64)> = case["interfaces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| {
            (
                i["id"].as_str().unwrap().to_string(),
                i["linkGbps"].as_f64().unwrap(),
            )
        })
        .collect();
    Pool::new(capacities_of(&catalog().limits(&profile, None), &ifs))
}

#[test]
fn reservation_fixtures() {
    for case in fx("reservations")["cases"].as_array().unwrap() {
        let what = case["name"].as_str().unwrap();
        let mut pool = pool_for(case);
        for st in case["steps"].as_array().unwrap() {
            match st["op"].as_str().unwrap() {
                "reserve" => {
                    let demand: Demand = de(&st["demand"]);
                    let r = pool.reserve(st["id"].as_str().unwrap(), &demand);
                    assert_eq!(r.is_ok(), st["ok"].as_bool().unwrap(), "{what}");
                    if let Err(e) = r {
                        assert_eq!(s(e.code), name(&st["code"]), "{what}");
                        let keys: Vec<String> = e.errors.iter().map(|x| x.key.clone()).collect();
                        assert_eq!(keys, de::<Vec<String>>(&st["keys"]), "{what}");
                    }
                }
                "release" => assert_eq!(
                    pool.release(st["id"].as_str().unwrap()),
                    st["released"].as_bool().unwrap(),
                    "{what}"
                ),
                _ => {
                    let u = &pool.usage()[st["key"].as_str().unwrap()];
                    assert_eq!(
                        (u.used, u.capacity),
                        (
                            st["used"].as_i64().unwrap(),
                            st["capacity"].as_i64().unwrap()
                        ),
                        "{what}"
                    );
                }
            }
        }
    }
}

/// Réservations concurrentes : 32 fils se disputent 8 sessions, exactement 8 gagnent ; après
/// libération, les places reviennent.
#[test]
fn concurrent_reservations() {
    let profile = CapabilityProfile {
        document: "TECH_SPECS".into(),
        options: vec!["IV-OPT".into()],
        iv_users: Some(8),
    };
    let pool = Arc::new(SharedPool::default());
    pool.0
        .lock()
        .unwrap()
        .set_capacities(capacities_of(&catalog().limits(&profile, None), &[]));
    let one: Demand = BTreeMap::from([("iv_users".to_string(), 1)]);
    let handles: Vec<_> = (0..32)
        .map(|i| {
            let (pool, one) = (pool.clone(), one.clone());
            std::thread::spawn(move || pool.reserve(&format!("s{i}"), &one).is_ok())
        })
        .collect();
    let won: Vec<usize> = handles
        .into_iter()
        .enumerate()
        .filter_map(|(i, h)| h.join().unwrap().then_some(i))
        .collect();
    assert_eq!(won.len(), 8);
    assert_eq!(pool.0.lock().unwrap().usage()["iv_users"].used, 8);
    for i in &won {
        assert!(pool.release(&format!("s{i}")));
    }
    assert_eq!(pool.0.lock().unwrap().usage()["iv_users"].used, 0);
    // Profil réduit : les réservations restent, le dépassement est signalé.
    let mut p = Pool::default();
    p.set_capacities(capacities_of(&catalog().limits(&profile, None), &[]));
    p.reserve("a", &BTreeMap::from([("iv_users".to_string(), 6)]))
        .unwrap();
    let base = CapabilityProfile {
        document: "TECH_SPECS".into(),
        options: vec![],
        iv_users: None,
    };
    assert_eq!(
        p.set_capacities(capacities_of(&catalog().limits(&base, None), &[])),
        ["iv_users"]
    );
}

#[test]
fn generator_fixtures() {
    let ev = fx("evaluate");
    for case in fx("generator")["cases"].as_array().unwrap() {
        let what = case["name"].as_str().unwrap();
        let profile: CapabilityProfile = de(&ev["profiles"][case["profile"].as_str().unwrap()]);
        let runtime: Runtime = de(&ev["runtimes"][case["runtime"].as_str().unwrap()]);
        let plan: GeneratorPlan = de(&case["plan"]);
        let r = validate_generator(&plan, &profile, &runtime, catalog()).unwrap();
        let e = &case["expect"];
        assert_eq!(
            (r.params_ok, r.emit_ok, r.emit),
            (
                e["paramsOk"].as_bool().unwrap(),
                e["emitOk"].as_bool().unwrap(),
                e["emit"].as_bool().unwrap()
            ),
            "{what}"
        );
        let mut codes: Vec<String> = r.reasons.iter().map(|x| x.code.clone()).collect();
        codes.sort();
        assert_eq!(codes, de::<Vec<String>>(&e["reasons"]), "{what}");
        for (k, v) in e["quota"].as_object().unwrap() {
            let q = r.quota.iter().find(|q| &q.key == k).unwrap();
            assert_eq!(q.used as u64, v.as_u64().unwrap(), "{what} {k}");
        }
    }
}

#[test]
fn mix_fixtures() {
    let f = fx("mix");
    let c = catalog();
    for m in f["matrices"].as_array().unwrap() {
        let (from, to) = (m["from"].as_str().unwrap(), m["to"].as_str().unwrap());
        let mx = mix_matrix(from, to, c).unwrap();
        assert_eq!(mx.m, de::<Vec<Vec<f64>>>(&m["m"]), "{from}->{to}");
        // Une impulsion par entrée, sorties calculées depuis les entrées d'origine.
        for k in 0..mx.inputs.len() {
            let input: Vec<Vec<f32>> = (0..mx.inputs.len())
                .map(|j| vec![0.0, if j == k { 1.0 } else { 0.0 }, 0.0])
                .collect();
            let out = mix_block(&input, from, to, c).unwrap();
            for (o, ch) in out.iter().enumerate() {
                assert_eq!(ch, &vec![0.0, mx.m[o][k] as f32, 0.0], "{from}->{to}");
            }
        }
    }
    for a in f["absent"].as_array().unwrap() {
        assert!(mix_matrix(a[0].as_str().unwrap(), a[1].as_str().unwrap(), c).is_none());
    }
    for sc in f["scenario6"].as_array().unwrap() {
        let (from, to) = (sc["from"].as_str().unwrap(), sc["to"].as_str().unwrap());
        let mx = mix_matrix(from, to, c).unwrap();
        let imp = sc["impulse"].as_str().unwrap();
        let input: Vec<Vec<f32>> = mx
            .inputs
            .iter()
            .map(|n| vec![if n == imp { 1.0 } else { 0.0 }])
            .collect();
        let out = mix_block(&input, from, to, c).unwrap();
        for (i, n) in mx.outputs.iter().enumerate() {
            assert_eq!(
                out[i][0] as f64,
                sc["out"][n].as_f64().unwrap(),
                "{} {n}",
                sc["name"]
            );
        }
    }
    let input: Vec<Vec<f32>> = [1.0, 2.0, 4.0, 8.0, 16.0, 32.0]
        .iter()
        .map(|&x| vec![x])
        .collect();
    let out = mix_block(&input, "5.1", "quad", c).unwrap();
    assert_eq!(
        out.iter().map(|c| c[0]).collect::<Vec<_>>(),
        [3.0, 4.0, 16.0, 32.0]
    );
}

#[test]
fn rate_fixtures_and_drift() {
    let f = fx("rates");
    let sets = &catalog().rate_sets;
    for l in f["labels"].as_array().unwrap() {
        let p = parse_format_label(l["label"].as_str().unwrap(), sets);
        if l.get("invalid").is_some() {
            assert!(p.is_none());
            continue;
        }
        let p = p.unwrap();
        assert_eq!(p.height as u64, l["height"].as_u64().unwrap());
        assert_eq!(s(p.scan), name(&l["scan"]));
        assert_eq!(p.frame.to_string(), l["frame"].as_str().unwrap());
        assert_eq!(p.field.to_string(), l["field"].as_str().unwrap());
    }
    for r in f["rates"].as_array().unwrap() {
        let got = parse_rate(r["text"].as_str().unwrap(), sets).map(|x| x.to_string());
        assert_eq!(got.as_deref(), r["rate"].as_str(), "{}", r["text"]);
    }
    for t in f["times"].as_array().unwrap() {
        let rate = parse_rate(t["rate"].as_str().unwrap(), &BTreeMap::new()).unwrap();
        let n: u128 = t["n"].as_str().unwrap().parse().unwrap();
        assert_eq!(
            frame_time_ns(n, rate).to_string(),
            t["ns"].as_str().unwrap()
        );
        assert_eq!(
            rtp_timestamp(n, rate, 90_000).to_string(),
            t["rtp90k"].as_str().unwrap()
        );
    }
    // Dérive : 10^7 images à 60000/1001, pas recalculés depuis l'indice.
    let r = Rational::new(60000, 1001).unwrap();
    let (mut prev, mut acc, mut float) = (0u128, 0u128, 0f64);
    for n in 1..=10_000_000u128 {
        let t = frame_time_ns(n, r);
        let step = t - prev;
        assert!(step == 16_683_333 || step == 16_683_334);
        acc += step;
        prev = t;
        float += 1001.0 / 60000.0;
    }
    assert_eq!(acc, frame_time_ns(10_000_000, r));
    assert_eq!(acc, 166_833_333_333_333);
    assert!((float * 1e9 - acc as f64).abs() > 1.0);
}

#[test]
fn anc_fixtures() {
    let f = fx("anc");
    let c = catalog();
    for case in f["cases"].as_array().unwrap() {
        let what = case["name"].as_str().unwrap();
        let mut input = case["input"].clone();
        if let Some(t) = input.get("text").and_then(Value::as_str) {
            let bytes: Vec<u32> = t.bytes().map(u32::from).collect();
            input["data"] = serde_json::json!(bytes);
        }
        input["timestampNs"] = case
            .get("timestampNs")
            .cloned()
            .unwrap_or(f["timestampNs"].clone());
        let i: AncInput = de(&input);
        let r = decode_anc(&i, case["profile"].as_str().unwrap(), c);
        let e = &case["expect"];
        assert_eq!(r.decoder.as_deref(), e["decoder"].as_str(), "{what}");
        assert_eq!(r.family.as_deref(), e["family"].as_str(), "{what}");
        assert_eq!(s(r.result), name(&e["result"]), "{what}");
        assert_eq!(r.diagnostic, e["diagnostic"].as_str().unwrap(), "{what}");
        assert_eq!(Value::Object(r.decoded.clone()), e["decoded"], "{what}");
        assert_eq!(r.timestamp_ns, i.timestamp_ns);
        assert_eq!(r.raw.did, i.did);
        assert_eq!(r.raw.length, i.data.len());
    }
}
