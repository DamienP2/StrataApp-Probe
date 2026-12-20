// Réservations de ressources (sessions, flux JPEG XS, générateurs, budget par chemin) : tout ou
// rien, libération explicite. Même logique que src/caps/reserve.rs (testée en concurrence côté
// serveur).
import type { Limits } from './catalog';

export type Demand = Record<string, number>;
export interface ReserveError { key: string; requested: number; available: number; capacity: number }
export type ReserveResult = { ok: true } | { ok: false; code: 'duplicate' | 'unknown_resource' | 'exceeded' | 'invalid'; errors: ReserveError[] };

/** Les capacités qu'ouvre un profil. Chemins en Mbit/s : min(budget d'analyse, lien négocié). */
export function capacitiesOf(lim: Limits, interfaces: { id: string; linkGbps: number }[] = []): Record<string, number> {
  const caps: Record<string, number> = {
    iv_users: lim.ivUsers,
    jpegxs_flows: lim.jpegxsFlows,
    generators: lim.generators,
    generator_video: lim.generatorVideo,
    generator_audio: lim.generatorAudio,
    generator_anc: lim.generatorAnc,
    generator_streams: lim.generatorStreams,
    total_mbps: Math.round(lim.totalAnalysisGbps * 1000),
  };
  if (lim.generatorRedundantLegs !== null) caps.generator_legs = lim.generatorRedundantLegs;
  for (const i of interfaces) caps[`path:${i.id}`] = Math.min(Math.round(lim.pathAnalysisGbps * 1000), Math.round(i.linkGbps * 1000));
  return caps;
}

export class ReservationPool {
  private caps: Record<string, number>;
  private held = new Map<string, Demand>();

  constructor(capacities: Record<string, number>) {
    this.caps = { ...capacities };
  }

  used(key: string): number {
    let n = 0;
    for (const d of this.held.values()) n += d[key] ?? 0;
    return n;
  }

  reserve(id: string, demand: Demand): ReserveResult {
    if (this.held.has(id)) return { ok: false, code: 'duplicate', errors: [] };
    const errors: ReserveError[] = [];
    for (const [key, n] of Object.entries(demand)) {
      if (!Number.isSafeInteger(n) || n < 0) return { ok: false, code: 'invalid', errors: [{ key, requested: n, available: 0, capacity: 0 }] };
      if (!(key in this.caps)) return { ok: false, code: 'unknown_resource', errors: [{ key, requested: n, available: 0, capacity: 0 }] };
      const available = this.caps[key] - this.used(key);
      if (n > available) errors.push({ key, requested: n, available: Math.max(0, available), capacity: this.caps[key] });
    }
    if (errors.length) return { ok: false, code: 'exceeded', errors: errors.sort((a, b) => (a.key < b.key ? -1 : 1)) };
    this.held.set(id, { ...demand });
    return { ok: true };
  }

  release(id: string): boolean {
    return this.held.delete(id);
  }

  /** Nouvelles capacités (profil changé) : les réservations restent, les dépassements sont signalés. */
  setCapacities(capacities: Record<string, number>): string[] {
    this.caps = { ...capacities };
    return Object.keys(this.caps).filter((k) => this.used(k) > this.caps[k]).sort();
  }

  usage(): Record<string, { used: number; capacity: number }> {
    return Object.fromEntries(Object.keys(this.caps).sort().map((k) => [k, { used: this.used(k), capacity: this.caps[k] }]));
  }
}
