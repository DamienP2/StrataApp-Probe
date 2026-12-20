// Les horloges PTP voisines (GET /api/instrument/ptp/neighbors) : Announce et Sync écoutés sur les
// ports 319 / 320, une ligne par port émetteur et par domaine, état du BMCA. Mises à la forme de
// la table Neighbor PTP Clocks (Timing.tsx).
import { useLivePoll, type Fresh } from '../feed';

export interface Clock {
  domain: number;
  clockIdentity: string;
  port: number;
  vendor: string | null;
  interface: string;
  srcIp: string;
  grandmaster: string | null;
  gmVendor: string | null;
  priority1: number | null;
  priority2: number | null;
  clockClass: number | null;
  accuracy: number | null;
  accuracyText: string | null;
  variance: number | null;
  stepsRemoved: number | null;
  timeSource: number | null;
  timeSourceText: string | null;
  utcOffset: number | null;
  role: 'Grandmaster' | 'Boundary' | null;
  /** best : choisi par le BMCA ; candidate ; timeout (plus d'Announce) ; listening (Sync seul). */
  state: 'best' | 'candidate' | 'timeout' | 'listening';
  announceLogInterval: number;
  syncLogInterval: number | null;
  twoStep: boolean;
  announces: number;
  syncs: number;
  announceAgeMs: number | null;
  syncAgeMs: number | null;
  /** Origine du Sync − arrivée (ns) ; null sans PTP local verrouillé. */
  timeDeltaNs: number | null;
}
export interface NeighborsSnap {
  provenance: 'LIVE';
  at: number | null;
  available: boolean;
  reason?: string;
  interfaces?: string[];
  locked?: boolean;
  error?: string | null;
  clocks: Clock[];
}

export function useNeighbors(on = true): { data: NeighborsSnap | null; fresh: Fresh } {
  return useLivePoll<NeighborsSnap>(on ? '/api/instrument/ptp/neighbors' : null, 1000, () => 0);
}

/** Une ligne de la table, comme la DEMO l'affiche. */
export interface NeighborRow {
  domain: number;
  /** Le rang du BMCA dans le domaine (1 = choisi). */
  preference: number;
  best: boolean;
  up: boolean;
  grandmaster: string | null;
  clockIdentity: string;
  vendor: string | null;
  timeDeltaNs: number | null;
  timeSource: string | null;
  priority1: number | null;
  clockClass: number | null;
  accuracy: string | null;
  priority2: number | null;
  network: string;
  role: string | null;
  state: Clock['state'];
}

const hex = (n: number) => n.toString(16).padStart(2, '0');

export function neighborRows(s: NeighborsSnap | null): NeighborRow[] {
  const rank = new Map<number, number>();
  return (s?.clocks ?? []).map((c) => {
    const k = (rank.get(c.domain) ?? 0) + 1;
    rank.set(c.domain, k);
    return {
      domain: c.domain,
      preference: k,
      best: c.state === 'best',
      up: c.state !== 'timeout',
      grandmaster: c.grandmaster,
      clockIdentity: c.clockIdentity,
      vendor: c.vendor,
      timeDeltaNs: c.timeDeltaNs,
      timeSource: c.timeSource === null ? null : `${c.timeSourceText ?? `0x${hex(c.timeSource)}`} (${c.timeSource})`,
      priority1: c.priority1,
      clockClass: c.clockClass,
      accuracy: c.accuracy === null ? null : `±\u202f${c.accuracyText ?? '?'} (${c.accuracy})`,
      priority2: c.priority2,
      network: c.interface,
      role: c.role,
      state: c.state,
    };
  });
}
