// Budgets de débit (§2) : débit physique négocié, budget d'analyse, charge prévue, charge
// observée et débit utile, par chemin puis au total. Les copies ST 2022-7 comptent sur chaque
// interface qui les porte ; le débit utile compte chaque flux logique une fois.
// Calcul en Mbit/s entiers (arrondi de gbps × 1000) : mêmes résultats que src/caps/budget.rs.
import { catalog as defaultCatalog, limitsOf } from './catalog';
import type { CapabilityProfile, Catalog, Reason, Status } from './types';

export interface PathInput { id: string; linkGbps: number; observedGbps?: number; localDrops?: number }
export interface FlowInput { id: string; gbps: number; paths: string[]; jpegxs?: boolean }
export interface BudgetInput { interfaces: PathInput[]; flows: FlowInput[] }

export type PathStatus = 'ok' | 'over_budget' | 'link_insufficient' | 'link_not_listed';

export interface PathBudget {
  id: string;
  linkGbps: number;
  budgetGbps: number;
  plannedGbps: number;
  observedGbps: number | null;
  status: PathStatus;
  /** Charge observée au-delà du budget : les mesures de ce chemin sont incomplètes. */
  incomplete: boolean;
  /** Pertes locales (récepteur) : distinctes des pertes du signal. */
  localDrops: number;
}

export interface BudgetResult {
  status: Status;
  paths: PathBudget[];
  total: { budgetGbps: number; plannedGbps: number; usefulGbps: number; observedGbps: number | null; status: 'ok' | 'over_budget' };
  jpegxs: { used: number; limit: number };
  reasons: Reason[];
}

const mbps = (g: number): number => Math.round(g * 1000);
const gbps = (m: number): number => m / 1000;

export function checkBudget(input: BudgetInput, profile: CapabilityProfile, declaredOptions?: string[], c: Catalog = defaultCatalog): BudgetResult {
  const lim = limitsOf(profile, declaredOptions, c);
  const reasons: Reason[] = [];
  const blocks = new Set<Status>();
  const ids = new Set(input.interfaces.map((i) => i.id));
  if (input.interfaces.length > lim.dataInterfaces) {
    reasons.push({ code: 'interfaces_exceeded', severity: 'block', detail: `${input.interfaces.length}/${lim.dataInterfaces}` });
    blocks.add('out_of_profile');
  }
  for (const f of input.flows) for (const p of f.paths) if (!ids.has(p)) {
    reasons.push({ code: 'unknown_path', severity: 'block', field: f.id, detail: p });
    blocks.add('undocumented');
  }
  const pathBudget = mbps(lim.pathAnalysisGbps);
  const paths: PathBudget[] = input.interfaces.map((i) => {
    const link = mbps(i.linkGbps);
    const planned = input.flows.filter((f) => f.paths.includes(i.id)).reduce((s, f) => s + mbps(f.gbps), 0);
    const budget = Math.min(pathBudget, link);
    const observed = i.observedGbps === undefined ? null : mbps(i.observedGbps);
    let status: PathStatus = 'ok';
    if (planned > link) {
      status = 'link_insufficient';
      reasons.push({ code: 'link_insufficient', severity: 'block', field: i.id });
      blocks.add('hardware_missing');
    } else if (planned > pathBudget) {
      status = 'over_budget';
      reasons.push({ code: 'path_over_budget', severity: 'block', field: i.id });
      blocks.add('out_of_profile');
    } else if (!lim.linkSpeedsGbps.includes(i.linkGbps)) {
      status = 'link_not_listed';
      reasons.push({ code: 'link_speed_not_listed', severity: 'warn', field: i.id });
      blocks.add('to_confirm');
    }
    const incomplete = observed !== null && observed > budget;
    if (incomplete) reasons.push({ code: 'measurements_incomplete', severity: 'warn', field: i.id });
    const localDrops = i.localDrops ?? 0;
    if (localDrops > 0) reasons.push({ code: 'local_drops', severity: 'warn', field: i.id });
    return { id: i.id, linkGbps: i.linkGbps, budgetGbps: gbps(budget), plannedGbps: gbps(planned), observedGbps: observed === null ? null : gbps(observed), status, incomplete, localDrops };
  });
  const totalBudget = mbps(lim.totalAnalysisGbps);
  const planned = paths.reduce((s, p) => s + mbps(p.plannedGbps), 0);
  const useful = input.flows.reduce((s, f) => s + mbps(f.gbps), 0);
  const obs = paths.some((p) => p.observedGbps !== null) ? paths.reduce((s, p) => s + mbps(p.observedGbps ?? 0), 0) : null;
  const totalOver = planned > totalBudget;
  if (totalOver) {
    reasons.push({ code: 'total_over_budget', severity: 'block' });
    blocks.add('out_of_profile');
  }
  const used = input.flows.filter((f) => f.jpegxs).reduce((s, f) => s + (f.paths.length > 1 ? lim.jpegxsRedundantPairCountsAs : 1), 0);
  if (used > lim.jpegxsFlows) {
    reasons.push({ code: lim.jpegxsFlows === 0 ? 'option_missing' : 'jpegxs_flows_exceeded', severity: 'block', detail: `${used}/${lim.jpegxsFlows}` });
    blocks.add(lim.jpegxsFlows === 0 ? 'option_missing' : 'out_of_profile');
  }
  const order: Status[] = ['undocumented', 'out_of_profile', 'option_missing', 'hardware_missing', 'to_confirm'];
  const status = order.find((s) => blocks.has(s)) ?? 'admissible';
  return {
    status,
    paths,
    total: { budgetGbps: gbps(totalBudget), plannedGbps: gbps(planned), usefulGbps: gbps(useful), observedGbps: obs === null ? null : gbps(obs), status: totalOver ? 'over_budget' : 'ok' },
    jpegxs: { used, limit: lim.jpegxsFlows },
    reasons,
  };
}
