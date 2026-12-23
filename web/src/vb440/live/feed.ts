// La couche de données de la vue instrument. Trois sources interchangeables :
// - LIVE (par défaut) : le backend de Probe (/api/instrument/flows, /api/analyze/*) ;
// - DEMO : la source déterministe de la maquette, toujours étiquetée DEMO ;
// - REPLAY : un enregistrement de mesures LIVE (fichier JSON) relu avec lecture, pause et position.
// Une mesure LIVE porte son instant : au-delà de STALE_MS (backend coupé, Core muet, mesure
// figée), elle est périmée et montrée comme telle (âge, grisé), jamais comme actuelle.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../../api';
import { useRepeat } from '../../poll';

export type Mode = 'live' | 'demo' | 'replay';
export const MODE_LABEL: Record<Mode, string> = { live: 'LIVE', demo: 'DEMO', replay: 'REPLAY' };
/** Une mesure plus vieille que ça n'est plus actuelle. */
export const STALE_MS = 3000;

// ---------- Les mesures LIVE (contrat de /api/instrument/flows) ----------

export interface Counter {
  interval: number | null;
  /** Depuis l'ouverture du flux ou la remise à zéro, et sur les cinq dernières minutes (pertes). */
  total: number | null;
  recent?: number | null;
  reset?: boolean;
}
export interface Stats {
  last: number | null;
  avg: number | null;
  min: number | null;
  max: number | null;
  n: number;
}
export type PathState = 'ok' | 'loss' | 'down' | 'unknown';
export interface PathMeas {
  role: 'Primary' | 'Secondary';
  address: string | null;
  state: PathState;
  packets: Counter;
  lost: Counter;
  mbps: Stats;
  pps: Stats;
}
export interface Rational {
  num: number;
  den: number;
}
export interface FlowMeas {
  id: string;
  name: string;
  sender?: string | null;
  essence: 'video' | 'audio' | 'anc';
  standard: string | null;
  format: string | null;
  state: string | null;
  error?: string | null;
  redundant: boolean;
  signal: boolean;
  /** Son ou données jamais reçus : l'émetteur ne les envoie pas. */
  absent?: boolean;
  signalSince: number | null;
  paths: PathMeas[];
  output: Counter;
  wrongSsrc: Counter;
  wrongPt: Counter;
  duplicates: Counter;
  delayUs: Stats;
  delayValid: boolean;
  delaySeries?: [number, number | null][];
  rate: { frames: Rational; fields: Rational | null; interlaced: boolean; fps: number; format: string; width: number; height: number } | null;
}
export interface PtpMeas {
  running?: boolean;
  message?: string | null;
  locked: boolean;
  portState?: string | null;
  grandmaster?: string | null;
  domain?: number | null;
  by?: string | null;
  offsetNs?: number | null;
  pathDelayNs?: number | null;
  jitterNs?: number | null;
  offset?: Stats;
  pathDelay?: Stats;
  offsetSeries?: [number, number | null][];
  pathDelaySeries?: [number, number | null][];
}
export interface Snap {
  provenance: 'LIVE';
  source: string;
  /** L'instant de la mesure (ms, horloge du serveur) ; null : aucune mesure encore. */
  at: number | null;
  /** L'heure du serveur à la réponse : l'âge de la mesure sans dépendre de l'horloge du navigateur. */
  now?: number;
  readAt?: number | null;
  dtMs?: number | null;
  windowS?: number;
  redundant?: boolean | null;
  core?: { ok: boolean; error?: string | null };
  ptp: PtpMeas | null;
  flows: FlowMeas[];
  notMeasured?: Record<string, string>;
}

/** Remet à zéro les compteurs et les événements d'une source (ceux de Probe ; le Core garde les siens). */
export const zero = (source: string) => void api('POST', `/api/analyze/zero?source=${encodeURIComponent(source)}`).catch(() => undefined);

// ---------- La source choisie ----------

const q = new URLSearchParams(location.search);
function initial(): Mode {
  const m = q.get('mode');
  // DEMO : la source de la maquette, pour les tests seulement (l'appli la refuse sans le drapeau).
  if (m === 'demo') return m;
  return 'live';
}
let mode: Mode = initial();
const listeners = new Set<() => void>();
export function setMode(m: Mode) {
  mode = m;
  listeners.forEach((f) => f());
}
export function useMode(): Mode {
  return useSyncExternalStore(
    (f) => (listeners.add(f), () => void listeners.delete(f)),
    () => mode,
  );
}

// ---------- La fraîcheur ----------

export interface Fresh {
  /** Quand la dernière réponse est arrivée (horloge du navigateur). */
  receivedAt: number | null;
  /** L'âge de la mesure à son arrivée (ms) : heure du serveur − instant de la mesure. */
  ageAtReceipt: number;
  error: string | null;
}

/** L'âge d'une mesure maintenant (ms), null sans mesure. */
export function ageOf(f: Fresh, now = Date.now()): number | null {
  return f.receivedAt === null ? null : f.ageAtReceipt + (now - f.receivedAt);
}

/** Relit `path` toutes les `ms` ; garde la dernière réponse, sa fraîcheur et l'erreur. */
export function useLivePoll<T>(path: string | null, ms: number, ageOfData?: (d: T) => number | null): { data: T | null; fresh: Fresh } {
  const [state, setState] = useState<{ data: T | null; fresh: Fresh }>({ data: null, fresh: { receivedAt: null, ageAtReceipt: 0, error: null } });
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (last.current !== path) setState({ data: null, fresh: { receivedAt: null, ageAtReceipt: 0, error: null } });
    last.current = path;
  }, [path]);
  useRepeat(path, ms, async (alive) => {
    try {
      const r = await api<T>('GET', path!);
      if (!alive()) return;
      const age = ageOfData?.(r);
      setState((s) => {
        // Une mesure qui n'a pas avancé garde l'instant d'arrivée de la première fois : elle vieillit.
        const same = age === null && s.data !== null;
        return { data: r, fresh: same ? { ...s.fresh, error: null } : { receivedAt: Date.now(), ageAtReceipt: Math.max(0, age ?? 0), error: null } };
      });
    } catch (e) {
      if (alive()) setState((s) => ({ ...s, fresh: { ...s.fresh, error: e instanceof Error ? e.message : String(e) } }));
    }
  });
  return state;
}

/** L'âge d'une mesure du Core vu par Probe (null : aucune mesure). */
export const snapAge = (s: Snap): number | null => (s.at === null || s.at === undefined ? null : Math.max(0, (s.now ?? s.at) - s.at));

/** Relu toutes les `ms` : l'heure du navigateur (pour l'âge affiché). */
export function useTick(ms = 500): number {
  const [t, setT] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setT(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return t;
}

// ---------- L'enregistrement (pour REPLAY) ----------

export interface Recording {
  format: 'strata-probe-instrument';
  version: 1;
  source: string;
  label: string;
  snaps: Snap[];
}
const KEEP = 1800;
const rec = new Map<string, Snap[]>();
/** Garde une mesure LIVE (une par instant). */
export function record(s: Snap) {
  if (s.at === null) return;
  const l = rec.get(s.source) ?? [];
  if (l.length && l[l.length - 1].at === s.at) return;
  l.push(s);
  if (l.length > KEEP) l.splice(0, l.length - KEEP);
  // Les dernières sources regardées gardent leurs courbes.
  rec.delete(s.source);
  rec.set(s.source, l);
  while (rec.size > 16) rec.delete(rec.keys().next().value!);
}
export const recorded = (source: string) => rec.get(source)?.length ?? 0;
/** Les mesures LIVE gardées d'une source (les courbes). */
export const recordedSnaps = (source: string): Snap[] => rec.get(source) ?? [];
/** Télécharge l'enregistrement d'une source (JSON). */
export function saveRecording(source: string, label: string) {
  const r: Recording = { format: 'strata-probe-instrument', version: 1, source, label, snaps: rec.get(source) ?? [] };
  const url = URL.createObjectURL(new Blob([JSON.stringify(r)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `probe-${label.replace(/[^A-Za-z0-9]+/g, '-')}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
export function parseRecording(text: string): Recording {
  const r = JSON.parse(text) as Recording;
  if (r?.format !== 'strata-probe-instrument' || r.version !== 1 || !Array.isArray(r.snaps)) throw new Error('Not a Probe recording');
  r.snaps = r.snaps.filter((s) => typeof s.at === 'number').sort((a, b) => (a.at as number) - (b.at as number));
  if (!r.snaps.length) throw new Error('Empty recording');
  return r;
}

// ---------- La relecture ----------

export interface Player {
  rec: Recording;
  /** La position (ms, horloge de l'enregistrement). */
  pos: number;
  playing: boolean;
}
let player: Player | null = null;
let wall = 0;
const pListeners = new Set<() => void>();
const notify = () => pListeners.forEach((f) => f());
export function openReplay(r: Recording) {
  player = { rec: r, pos: r.snaps[0].at as number, playing: false };
  setMode('replay');
  notify();
}
export const replayStart = () => (player ? (player.rec.snaps[0].at as number) : 0);
export const replayEnd = () => (player ? (player.rec.snaps[player.rec.snaps.length - 1].at as number) : 0);
export function replayPos(): number {
  if (!player) return 0;
  return player.playing ? Math.min(replayEnd(), player.pos + (performance.now() - wall)) : player.pos;
}
export function replayPlay(on: boolean) {
  if (!player) return;
  player.pos = replayPos();
  wall = performance.now();
  player.playing = on;
  notify();
}
export function replaySeek(ms: number) {
  if (!player) return;
  player.pos = Math.max(replayStart(), Math.min(replayEnd(), ms));
  wall = performance.now();
  notify();
}
export function usePlayer(): Player | null {
  const [, set] = useState(0);
  useEffect(() => {
    const f = () => set((n) => n + 1);
    pListeners.add(f);
    const id = setInterval(() => player?.playing && f(), 250);
    return () => {
      pListeners.delete(f);
      clearInterval(id);
    };
  }, []);
  return player;
}
/** La mesure de l'enregistrement à la position (la dernière avant elle). */
export function replaySnap(p: Player, at: number): Snap | null {
  let lo = 0;
  let hi = p.rec.snaps.length - 1;
  if ((p.rec.snaps[0].at as number) > at) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((p.rec.snaps[mid].at as number) <= at) lo = mid;
    else hi = mid - 1;
  }
  return p.rec.snaps[lo];
}

// ---------- La fraîcheur, vue de la barre du haut ----------

/** L'état de la mesure LIVE affichée (l'horloge de la barre du haut le montre). */
export interface Staleness {
  stale: boolean;
  age: number | null;
  error: string | null;
}
let staleness: Staleness = { stale: false, age: null, error: null };
const sListeners = new Set<() => void>();
export function setStaleness(s: Staleness) {
  if (s.stale === staleness.stale && s.age === staleness.age && s.error === staleness.error) return;
  staleness = s;
  sListeners.forEach((f) => f());
}
export function useStaleness(): Staleness {
  return useSyncExternalStore(
    (f) => (sListeners.add(f), () => void sListeners.delete(f)),
    () => staleness,
  );
}
/** « Stale 5 s », « Stale 2 min », ou « Stale » sans âge connu. */
export const staleText = (age: number | null) => `Stale${age == null ? '' : age >= 60_000 ? ` ${Math.floor(age / 60_000)} min` : ` ${Math.floor(age / 1000)} s`}`;
