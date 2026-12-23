// Les mesures par paquet de l'analyseur passif de Probe (GET /api/instrument/packets), mises
// aux formes de la DEMO (demo-net.ts) pour les vues : IAT (Flows), ST 2110-21 (Timing), nuages et
// écart entre chemins (Packet Flow). Une mesure absente vaut null (« – »), jamais 0.
import type { PfRow, SenderType, Timing21 } from '../../demo-net';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../../api';
import { useRepeat } from '../../../poll';
import type { Candle } from '../../demo';
import type { Fresh, Stats } from '../feed';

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
  /** Les courbes ne portent que la suite de la lecture d'avant (`since`). */
  partial?: boolean;
  ptpLocked?: boolean;
  timestamps?: 'hardware' | 'kernel' | null;
  localDrops?: number;
  error?: string | null;
  budget?: { cpuLimit: number; cpu: number; sampling: number; maxLegs: number; legs: number };
  legs: LegMeas[];
  pairs: PairMeas[];
}

const age = (s: PacketsSnap) => (s.at === null ? null : Math.max(0, s.now - s.at));

// ---------- Les courbes, gardées hors de React ----------

/** Les mesures par paquet d'un chemin, rangées pour un accès direct : complétées à chaque lecture,
 *  lues par les graphes à chaque image. */
export interface LegIndex {
  /** Bougies, par case de 80 ms. */
  candles: Map<number, Candle>;
  /** Le plus long écart, par seconde. */
  peaks: Map<number, number>;
  /** Les rangées du nuage, par instant (ms). */
  rows: Map<number, PfRow>;
  /** ST 2110-21, par seconde. */
  secs: Map<number, Row21>;
  /** L'écart nominal (µs), stable : l'échelle des graphes ne tremble pas avec la mesure. */
  nominal: number | null;
}
export const BIN = 80;
const newIndex = (): LegIndex => ({ candles: new Map(), peaks: new Map(), rows: new Map(), secs: new Map(), nominal: null });
const trim = (m: Map<number, unknown>, max: number) => {
  for (const k of m.keys()) {
    if (m.size <= max) break;
    m.delete(k);
  }
};
/** Ajoute une lecture : les cases déjà connues gardent leur objet si rien n'a changé. */
export function mergeLeg(ix: LegIndex, l: LegMeas) {
  for (const [t, min, lo, med, hi, max] of l.iatCandles) {
    const k = Math.round(t / BIN);
    if (!ix.candles.has(k)) ix.candles.set(k, { min, lo, med, hi, max });
  }
  for (const [t, , , max] of l.iatSeries) ix.peaks.set(Math.floor(t / 1000), max);
  for (const x of l.st2110_21.series ?? []) ix.secs.set(Math.floor(x[0] / 1000), x);
  const c = l.cloud;
  for (const x of c?.rows ?? []) {
    const o = ix.rows.get(x.t);
    if (!o || o.lost !== x.lost || o.cut !== x.cut) ix.rows.set(x.t, { samples: Float32Array.from(x.samples), modes: c!.modes, lost: x.lost, cut: x.cut });
  }
  const n = c?.nominalUs ?? (l.pps ? 1e6 / l.pps : null);
  if (n && (!ix.nominal || Math.abs(n / ix.nominal - 1) > 0.1)) ix.nominal = n;
  trim(ix.candles, 1600);
  trim(ix.peaks, 700);
  trim(ix.rows, 400);
  trim(ix.secs, 700);
}
const indexes = new WeakMap<LegMeas, LegIndex>();
/** Les courbes d'un chemin (d'une seule lecture si elle n'est pas suivie). */
export function indexOf(l: LegMeas): LegIndex {
  let ix = indexes.get(l);
  if (!ix) {
    ix = newIndex();
    mergeLeg(ix, l);
    indexes.set(l, ix);
  }
  return ix;
}

/** Les lectures d'une source, l'une à la suite de l'autre. */
export class PacketStore {
  private legs = new Map<string, LegIndex>();
  private since: number | null = null;
  private cloud: string | null = null;
  constructor(readonly source: string) {}
  /** L'adresse de la prochaine lecture : la suite, ou tout (première fois, autre nuage). */
  query(cloud: string | null): string {
    const full = this.since === null || cloud !== this.cloud;
    return `/api/instrument/packets?source=${encodeURIComponent(this.source)}${cloud ? `&cloud=${encodeURIComponent(cloud)}` : ''}${full ? '' : `&since=${this.since}`}`;
  }
  take(s: PacketsSnap, cloud: string | null) {
    for (const l of s.legs) {
      const k = `${l.flow}/${l.path}/${l.address}`;
      let ix = this.legs.get(k);
      if (!ix) this.legs.set(k, (ix = newIndex()));
      mergeLeg(ix, l);
      indexes.set(l, ix);
    }
    this.since = s.at;
    this.cloud = cloud;
  }
}

/** La cadence de lecture : les courbes suivent de près ; les chiffres sont rendus chaque seconde. */
const READ_MS = 200;
const SHOW_MS = 1000;
/** Relit les mesures par paquet d'une source ; `cloud` : le flux dont on veut le nuage. */
export function usePackets(source: string | null, cloud: string | null = null): { data: PacketsSnap | null; fresh: Fresh } {
  const [state, setState] = useState<{ data: PacketsSnap | null; fresh: Fresh }>({ data: null, fresh: { receivedAt: null, ageAtReceipt: 0, error: null } });
  const store = useRef<PacketStore | null>(null);
  const shown = useRef(0);
  useEffect(() => {
    store.current = source ? new PacketStore(source) : null;
    shown.current = 0;
    setState({ data: null, fresh: { receivedAt: null, ageAtReceipt: 0, error: null } });
  }, [source]);
  useRepeat(source && `${source}|${cloud ?? ''}`, READ_MS, async (alive) => {
    const st = store.current;
    if (!st) return;
    try {
      const r = await api<PacketsSnap>('GET', st.query(cloud));
      if (!alive() || store.current !== st) return;
      st.take(r, cloud);
      const t = performance.now();
      if (shown.current && t - shown.current < SHOW_MS - READ_MS / 2) return;
      shown.current = t;
      setState({ data: r, fresh: { receivedAt: Date.now(), ageAtReceipt: age(r) ?? 0, error: null } });
    } catch (e) {
      if (alive()) setState((s) => ({ ...s, fresh: { ...s.fresh, error: e instanceof Error ? e.message : String(e) } }));
    }
  });
  return state;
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

/** Comme `timing21` de la DEMO : type conforme mesuré, limites (étroites pour N / NL, larges pour W). */
export function timing21Of(l: LegMeas | null): Timing21 {
  const st = l?.st2110_21;
  const v = st?.last?.verdict;
  if (!st?.applicable || !v) return { type: null, cmax: null, vrxFull: null, troDefault: st?.troDefaultMs ?? null };
  const lim = v.compliant === 'W' ? v.wide : v.narrow;
  return { type: v.compliant, cmax: lim.cmax, vrxFull: lim.vrxFull, troDefault: st.troDefaultMs ?? null };
}

const rowAt = (l: LegMeas | null, tMs: number): Row21 | null => (l ? (indexOf(l).secs.get(Math.floor(tMs / 1000)) ?? null) : null);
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

/** La rangée de 100 ms qui contient `tMs` (comme pfRow) ; null si elle n'a pas été lue. */
export const pfRowAt = (l: LegMeas | null, tMs: number): PfRow | null => (l ? (indexOf(l).rows.get(tMs - (tMs % (l.cloud?.rowMs ?? 100))) ?? null) : null);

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
