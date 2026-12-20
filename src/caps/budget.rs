//! Budgets de débit (§2) : débit physique négocié, budget d'analyse, charge prévue, charge
//! observée et débit utile, par chemin puis au total. Les copies ST 2022-7 comptent sur chaque
//! interface qui les porte ; le débit utile compte chaque flux logique une fois. Calcul en Mbit/s
//! entiers : mêmes résultats que budget.ts.
use super::{CapabilityProfile, Catalog, Reason, Severity, Status};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PathInput {
    pub id: String,
    pub link_gbps: f64,
    pub observed_gbps: Option<f64>,
    pub local_drops: Option<u64>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct FlowInput {
    pub id: String,
    pub gbps: f64,
    pub paths: Vec<String>,
    #[serde(default)]
    pub jpegxs: Option<bool>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
pub struct BudgetInput {
    #[serde(default)]
    pub interfaces: Vec<PathInput>,
    #[serde(default)]
    pub flows: Vec<FlowInput>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PathStatus {
    Ok,
    OverBudget,
    LinkInsufficient,
    LinkNotListed,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PathBudget {
    pub id: String,
    pub link_gbps: f64,
    pub budget_gbps: f64,
    pub planned_gbps: f64,
    pub observed_gbps: Option<f64>,
    pub status: PathStatus,
    pub incomplete: bool,
    pub local_drops: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TotalBudget {
    pub budget_gbps: f64,
    pub planned_gbps: f64,
    pub useful_gbps: f64,
    pub observed_gbps: Option<f64>,
    pub status: PathStatus,
}

#[derive(Serialize, Clone, Debug)]
pub struct JpegxsCount {
    pub used: u32,
    pub limit: u32,
}

#[derive(Serialize, Clone, Debug)]
pub struct BudgetResult {
    pub status: Status,
    pub paths: Vec<PathBudget>,
    pub total: TotalBudget,
    pub jpegxs: JpegxsCount,
    pub reasons: Vec<Reason>,
}

fn mbps(g: f64) -> i64 {
    (g * 1000.0).round() as i64
}

fn gbps(m: i64) -> f64 {
    m as f64 / 1000.0
}

pub fn check_budget(
    input: &BudgetInput,
    profile: &CapabilityProfile,
    declared: Option<&[String]>,
    c: &Catalog,
) -> BudgetResult {
    let lim = c.limits(profile, declared);
    let mut reasons = Vec::new();
    let mut blocks: Vec<Status> = Vec::new();
    let ids: HashSet<&str> = input.interfaces.iter().map(|i| i.id.as_str()).collect();
    if input.interfaces.len() > lim.data_interfaces as usize {
        reasons.push(
            Reason::new("interfaces_exceeded", Severity::Block).detail(format!(
                "{}/{}",
                input.interfaces.len(),
                lim.data_interfaces
            )),
        );
        blocks.push(Status::OutOfProfile);
    }
    for f in &input.flows {
        for p in &f.paths {
            if !ids.contains(p.as_str()) {
                reasons.push(
                    Reason::new("unknown_path", Severity::Block)
                        .field(&f.id)
                        .detail(p.clone()),
                );
                blocks.push(Status::Undocumented);
            }
        }
    }
    let path_budget = mbps(lim.path_analysis_gbps as f64);
    let paths: Vec<PathBudget> = input
        .interfaces
        .iter()
        .map(|i| {
            let link = mbps(i.link_gbps);
            let planned: i64 = input
                .flows
                .iter()
                .filter(|f| f.paths.contains(&i.id))
                .map(|f| mbps(f.gbps))
                .sum();
            let budget = path_budget.min(link);
            let observed = i.observed_gbps.map(mbps);
            let status = if planned > link {
                reasons.push(Reason::new("link_insufficient", Severity::Block).field(&i.id));
                blocks.push(Status::HardwareMissing);
                PathStatus::LinkInsufficient
            } else if planned > path_budget {
                reasons.push(Reason::new("path_over_budget", Severity::Block).field(&i.id));
                blocks.push(Status::OutOfProfile);
                PathStatus::OverBudget
            } else if !lim
                .link_speeds_gbps
                .iter()
                .any(|&s| s as f64 == i.link_gbps)
            {
                reasons.push(Reason::new("link_speed_not_listed", Severity::Warn).field(&i.id));
                blocks.push(Status::ToConfirm);
                PathStatus::LinkNotListed
            } else {
                PathStatus::Ok
            };
            let incomplete = observed.is_some_and(|o| o > budget);
            if incomplete {
                reasons.push(Reason::new("measurements_incomplete", Severity::Warn).field(&i.id));
            }
            let local_drops = i.local_drops.unwrap_or(0);
            if local_drops > 0 {
                reasons.push(Reason::new("local_drops", Severity::Warn).field(&i.id));
            }
            PathBudget {
                id: i.id.clone(),
                link_gbps: i.link_gbps,
                budget_gbps: gbps(budget),
                planned_gbps: gbps(planned),
                observed_gbps: observed.map(gbps),
                status,
                incomplete,
                local_drops,
            }
        })
        .collect();
    let total_budget = mbps(lim.total_analysis_gbps as f64);
    let planned: i64 = paths.iter().map(|p| mbps(p.planned_gbps)).sum();
    let useful: i64 = input.flows.iter().map(|f| mbps(f.gbps)).sum();
    let observed = if paths.iter().any(|p| p.observed_gbps.is_some()) {
        Some(
            paths
                .iter()
                .map(|p| mbps(p.observed_gbps.unwrap_or(0.0)))
                .sum::<i64>(),
        )
    } else {
        None
    };
    let total_over = planned > total_budget;
    if total_over {
        reasons.push(Reason::new("total_over_budget", Severity::Block));
        blocks.push(Status::OutOfProfile);
    }
    let used: u32 = input
        .flows
        .iter()
        .filter(|f| f.jpegxs == Some(true))
        .map(|f| {
            if f.paths.len() > 1 {
                lim.jpegxs_redundant_pair_counts_as
            } else {
                1
            }
        })
        .sum();
    if used > lim.jpegxs_flows {
        let (code, st) = if lim.jpegxs_flows == 0 {
            ("option_missing", Status::OptionMissing)
        } else {
            ("jpegxs_flows_exceeded", Status::OutOfProfile)
        };
        reasons.push(
            Reason::new(code, Severity::Block).detail(format!("{used}/{}", lim.jpegxs_flows)),
        );
        blocks.push(st);
    }
    let status = [
        Status::Undocumented,
        Status::OutOfProfile,
        Status::OptionMissing,
        Status::HardwareMissing,
        Status::ToConfirm,
    ]
    .into_iter()
    .find(|s| blocks.contains(s))
    .unwrap_or(Status::Admissible);
    BudgetResult {
        status,
        paths,
        total: TotalBudget {
            budget_gbps: gbps(total_budget),
            planned_gbps: gbps(planned),
            useful_gbps: gbps(useful),
            observed_gbps: observed.map(gbps),
            status: if total_over {
                PathStatus::OverBudget
            } else {
                PathStatus::Ok
            },
        },
        jpegxs: JpegxsCount {
            used,
            limit: lim.jpegxs_flows,
        },
        reasons,
    }
}
