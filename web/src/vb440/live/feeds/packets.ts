// Les mesures par paquet de l'analyseur passif de Probe (GET /api/instrument/packets), mises
// aux formes de la DEMO (demo-net.ts) pour les vues : IAT (Flows), ST 2110-21 (Timing), nuages et
// écart entre chemins (Packet Flow). Une mesure absente vaut null (« – »), jamais 0.
import type { PfRow, SenderType, Timing21 } from '../../demo-net';
import { useLivePoll, type Fresh, type Stats } from '../feed';

export interface Limits {
  cmax: number;
  vrxFull: number;
}
export interface Verdict {
  compliant: SenderType | null;
  gapped: boolean | null;
  cmaxPeak: number;
  vrxPeak: number;
  narrow: Limits;
  wide: Limits;
  underflow: boolean;
}
/** Une seconde de ST 2110-21 : [instant ms, CMax pic, VRX pic, TRO ms, écart RTP µs, latence ms]. */
export type Row21 = [number, number, number, number | null, number | null, number | null];
export interface St2110_21 {
  applicable: boolean;
  reason?: string;
  rate?: { num: number; den: number };
  raster?: { active: number; total: number };
  troDefaultMs?: number;
  /** Lecture ancrée sur l'époque PTP (sinon relative, et TRO, écart RTP, latence à null). */
  absolute?: boolean;
  last?: { verdict: Verdict; troMs: number | null; rtpOffsetUs: number | null; latencyMs: number | null } | null;
  series?: Row21[];
}
export interface CloudRow {
  t: number;
  samples: number[];
  lost: number;
  cut: boolean;
}
export type LegState = 'ok' | 'noPackets' | 'notVisible' | 'blind';
export interface LegMeas {
  flow: string;
  name: string;
  path: 'Primary' | 'Secondary';
  address: string;
  essence: 'video' | 'audio' | 'anc';
  standard: string | null;
  state: LegState;
  reason: string | null;
  packets: number;
  bytes: number;
  lastAt: number | null;
  seen: boolean;
  ttl: number | null;
  dscp: number | null;
  srcIp: string | null;
  srcPort: number | null;
  srcMac: string | null;
  ssrc: number | null;
  pt: number | null;
  seq: { lost: number; late: number; duplicates: number; ssrcChanges: number };
  pps: number | null;
  /** IAT (µs) sur la fenêtre : moyenne des moyennes par seconde, min et max. */
  iat: Stats;
  /** Par seconde : [instant ms, min, moyenne, max] (µs), 2 min. */
  iatSeries: [number, number, number, number][];
  /** Bougies de 80 ms : [instant ms, min, q1, médiane, q3, max] (µs), 2 min. */
  iatCandles: [number, number, number, number, number, number][];
  iatHistogram: { edgesUs: number[]; counts: number[] };
  st2110_21: St2110_21;
  sampled: boolean;
  cloud?: { nominalUs: number | null; rowMs: number; rows: CloudRow[]; modes: number[] };
}
export interface PairMeas {
  flow: string;
  /** Arrivée Primary − arrivée Secondary (µs) : positif, Secondary en premier. */
  pathDiffUs: Stats;
  series: [number, number, number, number][];
  firstOn: { Primary: number; Secondary: number };
  matched: number;
}
export interface PacketsSnap {
  provenance: 'LIVE';
  source: string;
  at: number | null;
  now: number;
  available: boolean;
  reason: string | null;
  ptpLocked?: boolean;
  timestamps?: 'hardware' | 'kernel' | null;
  localDrops?: number;
  error?: string | null;
  budget?: { cpuLimit: number; cpu: number; sampling: number; maxLegs: number; legs: number };
  legs: LegMeas[];
  pairs: PairMeas[];
}

const age = (s: PacketsSnap) => (s.at === null ? null : Math.max(0, s.now - s.at));

/** Relit les mesures par paquet d'une source (1 s) ; `cloud` : le flux dont on veut le nuage. */
export function usePackets(source: string | null, cloud?: string | null): { data: PacketsSnap | null; fresh: Fresh } {
  const q = source ? `/api/instrument/packets?source=${encodeURIComponent(source)}${cloud ? `&cloud=${encodeURIComponent(cloud)}` : ''}` : null;
  return useLivePoll<PacketsSnap>(q, 1000, age);
}

export const legOf = (s: PacketsSnap | null, flow: string, path: 'Primary' | 'Secondary') => s?.legs.find((l) => l.flow === flow && l.path === path) ?? null;
export const pairOf = (s: PacketsSnap | null, flow: string) => s?.pairs.find((p) => p.flow === flow) ?? null;

/** Les champs de la grille de Network › Flows que le Core ne donne pas. */
export function flowFields(l: LegMeas | null) {
  return {
    avgIatUs: l?.iat.avg ?? null,
    minIatUs: l?.iat.min ?? null,
    maxIatUs: l?.iat.max ?? null,
    ttl: l?.ttl ?? null,
    dscp: l?.dscp ?? null,
    srcIp: l?.srcIp ?? null,
    mac: l?.srcMac ?? null,
    ssrc: l?.ssrc ?? null,
  };
}

/** La barre IAT de la seconde (le plus long écart) : [instant ms, max µs] (graphe IAT / Drops). */
export const iatBars = (l: LegMeas | null): [number, number][] => (l?.iatSeries ?? []).map((s) => [s[0], s[3]]);

/** Comme `timing21` de la DEMO : type conforme mesuré, limites (étroites pour N / NL, larges pour W). */
export function timing21Of(l: LegMeas | null): Timing21 {
  const st = l?.st2110_21;
  const v = st?.last?.verdict;
  if (!st?.applicable || !v) return { type: null, cmax: null, vrxFull: null, troDefault: st?.troDefaultMs ?? null };
  const lim = v.compliant === 'W' ? v.wide : v.narrow;
  return { type: v.compliant, cmax: lim.cmax, vrxFull: lim.vrxFull, troDefault: st.troDefaultMs ?? null };
}

function rowAt(l: LegMeas | null, tMs: number): Row21 | null {
  const s = l?.st2110_21.series;
  if (!s?.length) return null;
  const sec = Math.floor(tMs / 1000);
  for (let i = s.length - 1; i >= 0; i--) {
    const k = Math.floor(s[i][0] / 1000);
    if (k === sec) return s[i];
    if (k < sec) return null;
  }
  return null;
}
/** Les valeurs de la seconde qui contient `tMs` (comme vrxPeak, cmaxPeak, troMs, rtpOffsetUs, latencyMs). */
export const vrxPeakAt = (l: LegMeas | null, tMs: number) => rowAt(l, tMs)?.[2] ?? null;
export const cmaxPeakAt = (l: LegMeas | null, tMs: number) => rowAt(l, tMs)?.[1] ?? null;
export const troMsAt = (l: LegMeas | null, tMs: number) => rowAt(l, tMs)?.[3] ?? null;
export const rtpOffsetUsAt = (l: LegMeas | null, tMs: number) => rowAt(l, tMs)?.[4] ?? null;
export const latencyMsAt = (l: LegMeas | null, tMs: number) => rowAt(l, tMs)?.[5] ?? null;
/** La conformité : N, NL, W, « Non-compliant », ou null (pas mesuré). */
export function compliance(l: LegMeas | null): SenderType | 'Non-compliant' | null {
  const v = l?.st2110_21.last?.verdict;
  if (!v) return null;
  return v.compliant ?? 'Non-compliant';
}

/** La rangée de 100 ms qui commence à `tMs` (comme pfRow) ; null si elle n'a pas été lue. */
export function pfRowAt(l: LegMeas | null, tMs: number): PfRow | null {
  const c = l?.cloud;
  if (!c) return null;
  const t = tMs - (tMs % c.rowMs);
  const r = c.rows.find((x) => x.t === t);
  if (!r) return null;
  return { samples: Float32Array.from(r.samples), modes: c.modes, lost: r.lost, cut: r.cut };
}
/** Les rangées gardées, les plus récentes d'abord (le nuage se lit du haut vers le bas). */
export const pfRows = (l: LegMeas | null): (PfRow & { t: number })[] =>
  (l?.cloud?.rows ?? [])
    .slice()
    .reverse()
    .map((r) => ({ t: r.t, samples: Float32Array.from(r.samples), modes: l?.cloud?.modes ?? [], lost: r.lost, cut: r.cut }));

/** L'échelle du nuage (µs) comme pfScale : 0 à 3,6 × l'écart nominal, pas arrondi. */
export function pfScaleOf(l: LegMeas | null): { max: number; step: number } | null {
  const n = l?.cloud?.nominalUs;
  if (!n) return null;
  const max = 3.6 * n;
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= raw * 0.999) ?? 10 * p;
  return { max, step };
}

/** L'écart entre chemins (µs), comme pathDiffUs : la dernière seconde, null sans les deux chemins. */
export const pathDiffUsOf = (p: PairMeas | null): number | null => p?.pathDiffUs.last ?? null;
/** Les paquets reçus en premier sur chaque chemin (dernière seconde complète), comme firstOn. */
export const firstOnOf = (p: PairMeas | null): { Primary: number; Secondary: number } | null => (p && p.matched > 0 ? p.firstOn : null);
