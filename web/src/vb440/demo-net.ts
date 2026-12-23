// La source DEMO, côté réseau : PTP (horloges, verrouillage, écart et délai), mesures de timing
// ST 2110-21 par flux, nuage de paquets Primary / Secondary (ST 2022-7), protection, captures.
// Tout se déduit de l'horloge simulée, des incidents de demo.ts et d'un scénario PTP à graine :
// une perte de paquet, une coupure ou une perte PTP change toutes les vues concernées.
import { EPOCH, SEED, T0, clock, h32, hhmmss, keyOf, vnoise } from './sim';
import { SERVICES, cutAt, eventsOf, iatUs, incidentsUntil, lostIn, countedFrom, signalSince, type Essence, type Flow, type LogEvent, type Role, type Service } from './demo';

const NB = '\u202f';
const ROLES: Role[] = ['Primary', 'Secondary'];

// ---------- PTP ----------

export interface PtpIface {
  role: Role;
  name: string;
  /** L'horloge voisine (Boundary Clock du réseau) vue sur cette interface. */
  bc: string;
  bcVendor: string;
  delayNs: number;
}
export const IFACES: PtpIface[] = [
  { role: 'Primary', name: 'ens2f0', bc: '44:4c:a8:ff:fe:2b:9e:01', bcVendor: 'Arista Networks', delayNs: 486 },
  { role: 'Secondary', name: 'ens2f1', bc: 'b8:59:9f:ff:fe:41:07:c2', bcVendor: 'Mellanox Technologies', delayNs: 531 },
];
export interface Gm {
  id: string;
  vendor: string;
  accuracy: string;
  p1: number;
}
export const GMS: Gm[] = [
  { id: 'ec:46:70:ff:fe:0a:1b:2c', vendor: 'Meinberg Funkuhren', accuracy: `±${NB}100${NB}ns (33)`, p1: 128 },
  { id: '00:1d:c1:ff:fe:5e:33:10', vendor: 'Oscilloquartz SA', accuracy: `±${NB}250${NB}ns (34)`, p1: 129 },
];
export const PTP_DOMAIN = 127;

/** Le PTP d'une source réelle (LIVE, REPLAY), lu par les mêmes vues que la DEMO. */
export interface PtpFeed {
  status(t: number): PtpStatus;
  offsetNs(role: Role, t: number): number | null;
  delayNs(role: Role, t: number): number | null;
  events(t: number): PtpEvent[];
  ifaces: PtpIface[];
  gms: Gm[];
  domain: number | null;
  /** Les horloges voisines écoutées (null : pas de mesure, `reason` : pourquoi). */
  neighbors?: Neighbor[] | null;
  reason?: string | null;
}
/** Une horloge PTP voisine (Neighbor PTP Clocks), telle que la mesure la donne. */
export interface Neighbor {
  domain: number;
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
  stepsRemoved: number | null;
  utcOffset: number | null;
  announceLog: number | null;
  syncLog: number | null;
}
let ptpFeed: PtpFeed | null = null;
/** LIVE, REPLAY : le PTP mesuré à la place du scénario DEMO (null : la DEMO). */
export const setPtpFeed = (f: PtpFeed | null) => void (ptpFeed = f);
export const ifaces = () => ptpFeed?.ifaces ?? IFACES;
export const gms = () => ptpFeed?.gms ?? GMS;
export const ptpDomain = () => (ptpFeed ? ptpFeed.domain : PTP_DOMAIN);
/** Le PTP affiché est mesuré (LIVE, REPLAY) : ce que la mesure ne donne pas reste « – ». */
export const ptpIsLive = () => ptpFeed !== null;
/** Les horloges voisines mesurées (LIVE), null : DEMO ou pas de mesure. */
export const ptpNeighbors = () => ptpFeed?.neighbors ?? null;
/** Pourquoi les horloges voisines ne sont pas mesurées (LIVE). */
export const ptpReason = () => ptpFeed?.reason ?? null;

export interface PtpIncident {
  id: number;
  at: number;
  dur: number;
  /** announce : plus d'Announce sur ces interfaces ; gm : le Grandmaster de secours prend la main. */
  kind: 'announce' | 'gm';
  roles: Role[];
}
let ptpInc: PtpIncident[] = [];
let ptpId = 1;
{
  const k0 = keyOf('ptp');
  let t = EPOCH - 3600_000;
  let k = 0;
  while (t < EPOCH + 8 * 3600_000) {
    t += 240_000 + h32(k0, 1, k) * 300_000;
    k++;
    if (Math.abs(t - EPOCH) < 120_000) continue;
    const r = h32(k0, 2, k);
    if (r < 0.6) ptpInc.push({ id: ptpId++, at: t, dur: 6000 + h32(k0, 3, k) * 6000, kind: 'announce', roles: [h32(k0, 4, k) < 0.5 ? 'Primary' : 'Secondary'] });
    else if (r < 0.8) ptpInc.push({ id: ptpId++, at: t, dur: 9000, kind: 'announce', roles: ['Primary', 'Secondary'] });
    else ptpInc.push({ id: ptpId++, at: t, dur: 90_000, kind: 'gm', roles: ['Primary', 'Secondary'] });
  }
}
const ptpListeners = new Set<() => void>();
export const onPtp = (f: () => void) => (ptpListeners.add(f), () => void ptpListeners.delete(f));
/** Une perte PTP déclenchée à la main (outil de recette : ?debug, window.vbNet). */
export function triggerPtp(kind: 'primary' | 'secondary' | 'both' | 'gm', at: number, dur = kind === 'gm' ? 60_000 : 8000) {
  const roles: Role[] = kind === 'primary' ? ['Primary'] : kind === 'secondary' ? ['Secondary'] : ['Primary', 'Secondary'];
  ptpInc.push({ id: ptpId++, at, dur, kind: kind === 'gm' ? 'gm' : 'announce', roles });
  ptpInc = ptpInc.sort((a, b) => a.at - b.at);
  ptpCache.clear();
  ptpListeners.forEach((f) => f());
}

/** L'interface n'entend plus son maître (Announce absent) à l'instant t. */
const ifaceLost = (role: Role, t: number) => ptpInc.some((i) => i.kind === 'announce' && i.roles.includes(role) && t >= i.at && t < i.at + i.dur);
const gmAt = (t: number): Gm => (ptpInc.some((i) => i.kind === 'gm' && t >= i.at && t < i.at + i.dur) ? GMS[1] : GMS[0]);
/** Le dernier instant (≤ t) où l'interface a retrouvé un maître ou changé de maître. */
function lastRelock(role: Role, t: number): number {
  let r = -Infinity;
  for (const i of ptpInc) {
    if (i.at > t) break;
    if (!i.roles.includes(role)) continue;
    const end = i.at + i.dur;
    if (i.kind === 'gm') {
      r = Math.max(r, i.at);
      if (end <= t) r = Math.max(r, end);
    } else if (end <= t) r = Math.max(r, end);
  }
  return r;
}

export type PtpState = 'Follow' | 'Locking' | 'Holdover' | 'Free run';
export interface PtpStatus {
  /** « – » : aucune mesure PTP (LIVE). */
  state: PtpState | '–';
  tone: 'ok' | 'warn' | 'bad' | undefined;
  /** L'interface suivie (null : aucune). */
  follow: Role | null;
  gm: Gm | null;
  available: Record<Role, boolean>;
  /** Depuis quand l'état dure. */
  since: number;
  /** Changement de maître ou d'interface dans la dernière minute. */
  lastChange: number;
  /** L'état du port PTP tel que la mesure le donne (LIVE). */
  portState?: string | null;
}
const ptpCache = new Map<number, PtpStatus>();
const LOCKING_MS = 4000;
const HOLDOVER_MS = 60_000;

export function ptpAt(t: number): PtpStatus {
  if (ptpFeed) return ptpFeed.status(t);
  const key = Math.floor(t / 50);
  const c = ptpCache.get(key);
  if (c) return c;
  const available = { Primary: !ifaceLost('Primary', t), Secondary: !ifaceLost('Secondary', t) };
  const follow: Role | null = available.Primary ? 'Primary' : available.Secondary ? 'Secondary' : null;
  // Le dernier changement d'interface suivie, de maître ou de verrouillage.
  let lastChange = -Infinity;
  for (const i of ptpInc) {
    if (i.at > t) break;
    lastChange = Math.max(lastChange, i.at);
    if (i.at + i.dur <= t) lastChange = Math.max(lastChange, i.at + i.dur);
  }
  let state: PtpState;
  let since: number;
  if (follow === null) {
    const lostSince = Math.max(...ptpInc.filter((i) => i.kind === 'announce' && i.roles.length === 2 && i.at <= t && t < i.at + i.dur).map((i) => i.at), lastChange);
    state = t - lostSince < HOLDOVER_MS ? 'Holdover' : 'Free run';
    since = state === 'Holdover' ? lostSince : lostSince + HOLDOVER_MS;
  } else {
    const relock = lastRelock(follow, t);
    if (t - relock < LOCKING_MS) {
      state = 'Locking';
      since = relock;
    } else {
      state = 'Follow';
      since = Math.max(relock + LOCKING_MS, lastChange, EPOCH - 12 * 86400_000);
    }
  }
  const s: PtpStatus = { state, tone: state === 'Follow' ? 'ok' : state === 'Free run' ? 'bad' : 'warn', follow, gm: follow ? gmAt(t) : null, available, since, lastChange };
  if (ptpCache.size > 20000) ptpCache.clear();
  ptpCache.set(key, s);
  return s;
}

const ifKey = (r: Role) => keyOf(`ptp/${r}`) ^ SEED;
/** L'écart au maître mesuré sur une interface (ns) ; null sans maître. */
export function ptpOffsetNs(role: Role, t: number): number | null {
  if (ptpFeed) return ptpFeed.offsetNs(role, t);
  if (ifaceLost(role, t)) return null;
  const k = ifKey(role);
  let v = (vnoise(k, t / 900, 1) - 0.5) * 46 + (h32(k, Math.floor(t / 125), 2) - 0.5) * 14;
  const r = lastRelock(role, t);
  const dt = t - r;
  if (dt >= 0 && dt < 12_000) v += (h32(k, Math.floor(r / 1000), 3) < 0.5 ? -1 : 1) * (1400 + 900 * h32(k, Math.floor(r / 1000), 4)) * Math.exp(-dt / 1300) * Math.cos(dt / 900);
  return v;
}
/** Le délai moyen du chemin vers le maître (ns) ; null sans maître. */
export function ptpDelayNs(role: Role, t: number): number | null {
  if (ptpFeed) return ptpFeed.delayNs(role, t);
  if (ifaceLost(role, t)) return null;
  const k = ifKey(role);
  const i = IFACES.find((x) => x.role === role)!;
  const gmExtra = gmAt(t) === GMS[1] ? 212 : 0;
  return i.delayNs + gmExtra + (vnoise(k, t / 4000, 5) - 0.5) * 14 + (h32(k, Math.floor(t / 125), 6) - 0.5) * 4;
}
export const fmtNs = (ns: number | null) => (ns === null ? '–' : Math.abs(ns) >= 1000 ? `${(ns / 1000).toFixed(3)}${NB}µs` : `${Math.round(ns)}${NB}ns`);

export interface PtpEvent extends LogEvent {}
/** Le journal PTP jusqu'à t (perte d'Announce, maître de secours, retour au verrouillage). */
export function ptpEvents(t: number): PtpEvent[] {
  if (ptpFeed) return ptpFeed.events(t);
  const out: PtpEvent[] = [];
  for (const i of ptpInc) {
    if (i.at > t) break;
    const end = i.at + i.dur;
    if (i.kind === 'gm') {
      out.push({ at: i.at, flow: 'PTP', msg: `grandmaster changed to ${GMS[1].id} (${GMS[1].vendor})`, kind: 'PTP_MASTER' });
      if (end <= t) out.push({ at: end, flow: 'PTP', msg: `grandmaster changed to ${GMS[0].id} (${GMS[0].vendor})`, kind: 'PTP_MASTER' });
    } else {
      for (const r of i.roles) out.push({ at: i.at, flow: `PTP@${r}`, msg: 'announce receipt timeout', kind: 'PTP_LOSS' });
      if (i.roles.length === 2) out.push({ at: i.at, flow: 'PTP', msg: 'no master: holdover', kind: 'PTP_LOSS' });
      else if (i.roles[0] === 'Primary') out.push({ at: i.at, flow: 'PTP', msg: 'following Secondary', kind: 'PTP_MASTER' });
      if (end <= t) {
        for (const r of i.roles) out.push({ at: end, flow: `PTP@${r}`, msg: 'master found, locking', kind: 'PTP_LOCK' });
        if (end + LOCKING_MS <= t) out.push({ at: end + LOCKING_MS, flow: 'PTP', msg: `locked to ${gmAt(end + LOCKING_MS).id}`, kind: 'PTP_LOCK' });
      }
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

// ---------- ST 2110-21 ----------

export type SenderType = 'N' | 'NL' | 'W';
export interface Timing21 {
  /** Type d'émetteur annoncé (SDP), null : la norme ne s'applique pas (audio, ANC). */
  type: SenderType | null;
  cmax: number | null;
  vrxFull: number | null;
  /** TRO par défaut (ms). */
  troDefault: number | null;
}
export function timing21(svc: Service, f: Flow): Timing21 {
  if (f.live) return f.live.t21?.() ?? { type: null, cmax: null, vrxFull: null, troDefault: null };
  if (f.essence !== 'video' || !svc.video) return { type: null, cmax: null, vrxFull: null, troDefault: null };
  const v = svc.video;
  const tFrame = 1 / v.fps;
  const nPackets = f.pps / v.fps;
  const rActive = 1080 / 1125;
  const type: SenderType = v.codec ? 'NL' : svc.id === 'gen' ? 'W' : 'N';
  const narrow = type !== 'W';
  const cmax = narrow ? Math.max(4, Math.floor(nPackets / (43200 * rActive * tFrame))) : Math.max(16, Math.floor(nPackets / (21600 * tFrame)));
  const vrxFull = narrow ? Math.max(8, Math.floor(nPackets / (27000 * tFrame))) : Math.max(720, Math.floor(nPackets / (300 * tFrame)));
  return { type, cmax, vrxFull, troDefault: (43 / 1125) * tFrame * 1000 };
}
const secT = (sec: number) => T0 + sec * 1000;
const flowLive = (f: Flow, sec: number) => !cutAt(f, secT(sec) + 500) && secT(sec) >= f.since;
/** Le pic de VRX de la seconde (paquets). */
export function vrxPeak(svc: Service, f: Flow, sec: number): number | null {
  if (f.live) return f.live.vrx?.(secT(sec)) ?? null;
  const tm = timing21(svc, f);
  if (tm.vrxFull === null || !flowLive(f, sec)) return null;
  const lost = lostIn(f, secT(sec), secT(sec + 1));
  const base = tm.type === 'W' ? 34 : tm.type === 'NL' ? 3.6 : 4.4;
  const span = tm.type === 'W' ? 22 : 1.6;
  return Math.round(base + span * vnoise(f.key, sec / 6, 21) + (h32(f.key, sec, 22) < 0.04 ? span : 0)) - (lost ? Math.min(2, lost) : 0);
}
/** Le pic de CMax de la seconde (paquets). */
export function cmaxPeak(svc: Service, f: Flow, sec: number): number | null {
  if (f.live) return f.live.cmax?.(secT(sec)) ?? null;
  const tm = timing21(svc, f);
  if (tm.cmax === null || !flowLive(f, sec)) return null;
  const base = tm.type === 'W' ? 6 : 2;
  const u = h32(f.key, sec, 23);
  return base + (u < 0.55 ? 0 : u < 0.93 ? 1 : 2) + (tm.type === 'W' && h32(f.key, sec, 24) < 0.08 ? 3 : 0);
}
/** Le TRO mesuré (ms) : écart entre l'instant de l'image et la lecture du premier paquet. */
export function troMs(svc: Service, f: Flow, sec: number): number | null {
  if (f.live) return f.live.troMs?.(secT(sec)) ?? null;
  const tm = timing21(svc, f);
  if (tm.troDefault === null || !flowLive(f, sec) || ptpAt(secT(sec) + 999).follow === null) return null;
  return tm.troDefault + (vnoise(f.key, sec / 8, 25) - 0.5) * 0.004;
}
const RTP_BASE: Record<string, number> = { mcr: 2.3, xs: -14.2, gen: 0.8, st4: 20.8 };
/** L'écart RTP (µs) : horodatage RTP du premier paquet moins l'instant d'alignement de l'image (ou
 *  du bloc audio). Mesure absolue : null sans verrouillage PTP. */
export function rtpOffsetUs(svc: Service, f: Flow, sec: number): number | null {
  if (f.live) return f.live.rtpOffsetUs?.(secT(sec)) ?? null;
  if (!flowLive(f, sec) || ptpAt(secT(sec) + 999).follow === null) return null;
  const base = (RTP_BASE[svc.id] ?? 0) + (f.essence === 'audio' ? 18.5 : f.essence === 'anc' ? -3.1 : 0);
  return base + (vnoise(f.key, sec / 5, 26) - 0.5) * 0.6 + (h32(f.key, sec, 27) - 0.5) * 0.25;
}
/** La latence (ms) : arrivée du premier paquet moins son horodatage RTP. La même mesure que
 *  « Avg delay » de Network › Flows. Absolue : null sans verrouillage PTP. */
export function latencyMs(f: Flow, sec: number): number | null {
  if (f.live) return f.live.latencyMs(secT(sec));
  if (!flowLive(f, sec) || ptpAt(secT(sec) + 999).follow === null) return null;
  const t = secT(sec) + 500;
  return f.delayMs[0] + 0.02 * (vnoise(f.key, t / 4000, 1) - 0.5) + (h32(f.key, sec, 28) - 0.5) * 0.004;
}

// ---------- Packet Flow (ST 2022-7) ----------

export const ROW_MS = 100;
/** Les écarts entre paquets d'une rangée de 100 ms (en écarts nominaux), et les pertes. */
export interface PfRow {
  samples: Float32Array;
  /** Les écarts des modes (bande claire), en écarts nominaux. */
  modes: number[];
  lost: number;
  cut: boolean;
}
const rowCache = new Map<string, PfRow>();
const MAX_SAMPLES = 40;
const NO_SAMPLES = new Float32Array(0);
export function pfRow(svc: Service, f: Flow, row: number): PfRow {
  if (f.live) {
    const t0 = T0 + row * ROW_MS;
    const r = f.live.pfRow?.(t0);
    if (r) return r;
    // Rangée pas lue par l'analyseur : les pertes et les coupures du Core seulement.
    const cut = f.live.cutAt(t0);
    return { samples: NO_SAMPLES, modes: [], lost: cut ? 0 : lostIn(f, t0, t0 + ROW_MS), cut };
  }
  const id = `${f.key}:${row}`;
  const c = rowCache.get(id);
  if (c) return c;
  const t0 = T0 + row * ROW_MS;
  const cut = cutAt(f, t0) || cutAt(f, t0 + ROW_MS - 1) || t0 < f.since;
  const lost = cut ? 0 : lostIn(f, t0, t0 + ROW_MS);
  const n = cut ? 0 : Math.min(MAX_SAMPLES, Math.max(2, Math.round((f.pps * ROW_MS) / 1000)));
  const s = new Float32Array(n);
  const g = (j: number, c2: number) => (h32(f.key, row * 64 + j, c2) + h32(f.key, row * 64 + j, c2 + 1) - 1) * 0.5;
  const linear = svc.video?.codec === 'JXS';
  let modes: number[];
  if (f.essence === 'video' && !linear) modes = [0.68, 1.78];
  else if (f.essence === 'video') modes = [1];
  else if (f.essence === 'anc') modes = [0.04, 1.92];
  else modes = [1];
  for (let j = 0; j < n; j++) {
    const u = h32(f.key, row * 64 + j, 30);
    const v = h32(f.key, row * 64 + j, 31);
    let x: number;
    if (f.essence === 'audio') x = u < 0.8 ? 1 + g(j, 32) * 0.01 : u < 0.98 ? 0.9 + v * 0.2 : 1.1 + v * 0.45;
    else if (f.essence === 'anc') x = u < 0.5 ? 0.04 + v * 0.03 : 1.92 + g(j, 32) * 0.05;
    else if (linear) x = u < 0.55 ? 1 + g(j, 32) * 0.05 : u < 0.95 ? 0.3 + v * 1.3 : 1.6 + v * 1.3;
    else x = u < 0.3 ? 0.68 + g(j, 32) * 0.12 : u < 0.5 ? 1.78 + g(j, 32) * 0.12 : u < 0.93 ? 0.08 + v * 1.8 : u < 0.985 ? 1.88 + v * 0.45 : 2.3 + v * 1.0;
    s[j] = x;
  }
  const r: PfRow = { samples: s, modes, lost, cut };
  if (rowCache.size > 40000) rowCache.clear();
  rowCache.set(id, r);
  return r;
}
/** L'échelle horizontale du nuage (µs) et son pas. */
export function pfScale(f: Flow) {
  const n = iatUs(f);
  const max = 3.6 * n;
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= raw * 0.999) ?? 10 * p;
  return { max, step };
}

const DIFF_BASE: Record<string, number> = { mcr: 1.562, xs: -0.841, gen: 0.118 };
/** L'écart de chemin (µs) : arrivée sur Primary moins arrivée sur Secondary, sur la dernière
 *  seconde. Positif : Secondary arrive en premier. null sans les deux chemins. */
export function pathDiffUs(svc: Service, e: Essence, t: number): number | null {
  const [p, s] = pair(svc, e);
  if (svc.live) return svc.live.pathDiffUs?.(e) ?? null;
  if (!p || !s || cutAt(p, t) || cutAt(s, t)) return null;
  const k = keyOf(`${svc.id}/${e}/diff`);
  return (DIFF_BASE[svc.id] ?? 0) + (e === 'audio' ? -0.08 : e === 'anc' ? 0.05 : 0) + (vnoise(k, t / 3000, 1) - 0.5) * 0.06;
}
export function pair(svc: Service, e: Essence): [Flow | undefined, Flow | undefined] {
  return [svc.flows.find((f) => f.essence === e && f.role === 'Primary'), svc.flows.find((f) => f.essence === e && f.role === 'Secondary')];
}
/** Les paquets reçus en premier sur chaque chemin, sur la dernière seconde. */
export function firstOn(svc: Service, e: Essence, t: number): { Primary: number; Secondary: number } | null {
  const [p, s] = pair(svc, e);
  if (svc.live) return svc.live.firstOn?.(e) ?? null;
  if (!p) return null;
  const pc = cutAt(p, t);
  const sc = !s || cutAt(s, t);
  if (pc && sc) return null;
  const pps = p.pps;
  if (sc) return { Primary: pps, Secondary: 0 };
  if (pc) return { Primary: 0, Secondary: pps };
  const d = pathDiffUs(svc, e, t) ?? 0;
  const sigma = 0.52;
  const share = 0.5 * erfc(d / sigma / Math.SQRT2);
  const k = keyOf(`${svc.id}/${e}/first`);
  const prim = Math.max(0, Math.round(pps * share * (1 + (h32(k, Math.floor(t / 1000), 1) - 0.5) * 0.08)));
  return { Primary: prim, Secondary: pps - prim };
}
function erfc(x: number): number {
  const z = Math.abs(x);
  const tt = 1 / (1 + 0.5 * z);
  const r = tt * Math.exp(-z * z - 1.26551223 + tt * (1.00002368 + tt * (0.37409196 + tt * (0.09678418 + tt * (-0.18628806 + tt * (0.27886807 + tt * (-1.13520398 + tt * (1.48851587 + tt * (-0.82215223 + tt * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

export type Protection = 'Protected' | 'Unprotected' | 'No signal' | 'Single path';
export interface ProtectionStatus {
  status: Protection;
  tone: 'ok' | 'warn' | 'bad' | 'none';
  since: number | null;
  /** Pertes rattrapées par chemin (perdues sur ce chemin, présentes sur l'autre), depuis `since`. */
  recoverable: Record<Role, number | null>;
  /** Pertes communes aux deux chemins, depuis `since`. */
  unrecoverable: number | null;
}
export function protection(svc: Service, e: Essence, t: number): ProtectionStatus {
  const [p, s] = pair(svc, e);
  if (!p) return { status: 'No signal', tone: 'bad', since: null, recoverable: { Primary: null, Secondary: null }, unrecoverable: null };
  if (!s) {
    const since = signalSince(p, t);
    return { status: 'Single path', tone: 'none', since, recoverable: { Primary: null, Secondary: null }, unrecoverable: since === null ? null : svc.live ? svc.live.unrecoveredTotal(e, t) : lostIn(p, since, t) };
  }
  const ps = signalSince(p, t);
  const ss = signalSince(s, t);
  let status: Protection;
  let since: number | null;
  if (ps === null && ss === null) {
    status = 'No signal';
    since = null;
  } else if (ps === null || ss === null) {
    status = 'Unprotected';
    const cut = ps === null ? p : s;
    since = lastCutStart(cut, t);
  } else {
    status = 'Protected';
    since = Math.max(ps, ss);
  }
  const from = since ?? t;
  if (svc.live) {
    const tot = (f: Flow) => f.live?.lostTotal(t) ?? null;
    return {
      status,
      tone: status === 'Protected' ? 'ok' : status === 'Unprotected' ? 'warn' : 'bad',
      since,
      recoverable: { Primary: ps === null ? null : tot(p), Secondary: ss === null ? null : tot(s) },
      unrecoverable: svc.live.unrecoveredTotal(e, t),
    };
  }
  const rec: Record<Role, number> = { Primary: 0, Secondary: 0 };
  let unrec = 0;
  for (const i of incidentsUntil(t)) {
    if (i.at < from || i.svc !== svc.id || i.kind !== 'loss' || !i.essences.includes(e)) continue;
    if (i.roles.length === 2) unrec += i.lost;
    else rec[i.roles[0]] += i.lost;
  }
  // Les pertes d'avant le départ de la DEMO (compteur de Network › Flows) : rattrapées.
  if (status === 'Protected') {
    if (p.since <= from) rec.Primary += p.baseLost;
    if (s.since <= from) rec.Secondary += s.baseLost;
  }
  return {
    status,
    tone: status === 'Protected' ? 'ok' : status === 'Unprotected' ? 'warn' : 'bad',
    since,
    recoverable: { Primary: ps === null ? null : rec.Primary, Secondary: ss === null ? null : rec.Secondary },
    unrecoverable: unrec,
  };
}
function lastCutStart(f: Flow, t: number): number {
  let at = t;
  for (const i of incidentsUntil(t)) if (i.kind === 'cut' && i.svc === f.svc && i.roles.includes(f.role) && i.essences.includes(f.essence) && t < i.at + i.dur) at = i.at;
  return at;
}

// ---------- Synthèse (Status) ----------

export type PathState = 'OK' | 'Errors' | 'No signal';
/** La fenêtre de l'état OK / Errors d'un chemin : celle de la bande d'historique de Flows (≈ 90 s). */
export const ERR_WINDOW = 90_000;
export function pathState(f: Flow, t: number): PathState {
  if (cutAt(f, t)) return 'No signal';
  return lostIn(f, countedFrom(f, t - ERR_WINDOW), t) > 0 ? 'Errors' : 'OK';
}
export interface Alarm {
  at: number;
  tone: 'warn' | 'bad';
  source: string;
  msg: string;
}
/** Les alarmes actives d'un service à l'instant t. */
export function alarmsOf(svc: Service, t: number): Alarm[] {
  if (svc.live) return svc.live.alarms(t);
  const out: Alarm[] = [];
  const ess = svc.flows.map((f) => f.essence).filter((e, i, a) => a.indexOf(e) === i);
  for (const e of ess) {
    const pr = protection(svc, e, t);
    const [p, s] = pair(svc, e);
    if (pr.status === 'No signal') out.push({ at: t, tone: 'bad', source: label(svc, e), msg: 'Signal loss' });
    else if (pr.status === 'Unprotected' && pr.since !== null) out.push({ at: pr.since, tone: 'warn', source: label(svc, e), msg: `Unprotected: ${p && cutAt(p, t) ? 'Primary' : 'Secondary'} down` });
    for (const f of [p, s]) {
      if (!f || cutAt(f, t)) continue;
      const loss = incidentsUntil(t).filter((i) => i.kind === 'loss' && i.svc === svc.id && i.roles.includes(f.role) && i.essences.includes(e) && i.at > t - ERR_WINDOW);
      if (!loss.length) continue;
      const common = loss.some((i) => i.roles.length === 2) || !svc.redundant;
      out.push({ at: loss[loss.length - 1].at, tone: common ? 'bad' : 'warn', source: `${f.name}@${f.role}`, msg: common ? 'Unrecoverable packet loss' : 'Packet loss, recovered (ST 2022-7)' });
    }
  }
  const ptp = ptpAt(t);
  if (ptp.state !== 'Follow') out.push({ at: ptp.since, tone: ptp.tone === 'bad' ? 'bad' : 'warn', source: 'PTP', msg: ptp.state });
  for (const r of ROLES) if (!ptp.available[r]) out.push({ at: ptpLostSince(r, t), tone: 'warn', source: `PTP@${r}`, msg: 'Announce receipt timeout' });
  if (ptp.gm && ptp.gm !== GMS[0]) out.push({ at: ptpInc.filter((i) => i.kind === 'gm' && i.at <= t).pop()?.at ?? t, tone: 'warn', source: 'PTP', msg: `Backup grandmaster ${ptp.gm.id}` });
  return out.sort((a, b) => (a.tone === b.tone ? b.at - a.at : a.tone === 'bad' ? -1 : 1));
}
function ptpLostSince(r: Role, t: number): number {
  return ptpInc.filter((i) => i.kind === 'announce' && i.roles.includes(r) && i.at <= t && t < i.at + i.dur).reduce((m, i) => Math.min(m, i.at), t);
}
export const label = (svc: Service, e: Essence) => `${svc.name} ${e === 'video' ? 'Video' : e === 'audio' ? 'Audio' : 'ANC'}`;
/** Le journal du service et celui de PTP, fusionnés. */
export function journalOf(svc: Service, t: number, n: number): LogEvent[] {
  return [...eventsOf(svc, t).slice(0, n), ...ptpEvents(t).slice(0, n)].sort((a, b) => b.at - a.at).slice(0, n);
}

// ---------- Captures ----------

export interface CaptureOpts {
  timeMs: number;
  frames: number;
  packets: number;
  ptp: boolean;
  align: boolean;
  rolling: boolean;
  errored: boolean;
}
export interface CaptureJob {
  id: number;
  name: string;
  svc: string;
  flows: string[];
  created: number;
  opts: CaptureOpts;
  stoppedAt: number | null;
}
export type CaptureState = 'Armed' | 'Capturing' | 'Writing' | 'Done' | 'Stopped' | 'Failed';
export interface CaptureStatus {
  state: CaptureState;
  start: number;
  end: number | null;
  packets: number;
  frames: number | null;
  progress: number | null;
  bytes: number;
}
/** L'espace de capture de la sonde. */
export const CAPTURE_STORE = 8e9;
const PTP_PPS = 18;
let jobs: CaptureJob[] = [];
let jobId = 1;
const jobListeners = new Set<() => void>();
export const onJobs = (f: () => void) => (jobListeners.add(f), () => void jobListeners.delete(f));
const jobsChanged = () => jobListeners.forEach((f) => f());
export const captureJobs = () => jobs;
const flowById = new Map(SERVICES.flatMap((s) => s.flows).map((f) => [f.id, f]));
const flowsOfJob = (j: CaptureJob) => j.flows.map((id) => flowById.get(id)!).filter(Boolean);
const framePeriod = (j: CaptureJob) => {
  const v = SERVICES.find((s) => s.id === j.svc)?.video;
  return v && flowsOfJob(j).some((f) => f.essence === 'video') ? 1000 / v.fps : null;
};
const rateOf = (fl: Flow[], o: CaptureOpts) => (o.errored ? 0 : fl.reduce((a, f) => a + f.pps, 0)) + (o.ptp ? PTP_PPS * 2 : 0);

/** Les raisons qui empêchent une capture (vide : on peut lancer). */
export function validateCapture(svc: Service, flows: string[], o: CaptureOpts, t: number): string | null {
  for (const v of [o.timeMs, o.frames, o.packets]) if (!Number.isInteger(v) || v < 0) return 'Invalid limit';
  if (!flows.length) return 'No flow selected';
  if (o.rolling && o.packets === 0) return 'Rolling capture requires Packet Limit';
  const fl = flows.map((id) => flowById.get(id)!).filter(Boolean);
  if (o.frames > 0 && !fl.some((f) => f.essence === 'video') && !o.timeMs && !o.packets) return 'Video Frame Limit requires a video flow';
  if (!o.timeMs && !o.packets && !(o.frames > 0 && fl.some((f) => f.essence === 'video'))) return 'Set a limit';
  // La taille au pire : la limite la plus courte en temps, ou la limite de paquets.
  const pps = rateOf(fl, o);
  let packets = o.packets || Infinity;
  if (!o.rolling) {
    if (o.timeMs) packets = Math.min(packets, (pps * o.timeMs) / 1000);
    if (o.frames && svc.video) packets = Math.min(packets, (pps * o.frames) / svc.video.fps);
  }
  const avg = fl.reduce((a, f) => a + f.bytes * f.pps, 0) / Math.max(1, fl.reduce((a, f) => a + f.pps, 0));
  if (packets * (avg + 16) > CAPTURE_STORE) return 'Exceeds capture storage';
  if (jobs.some((j) => ['Armed', 'Capturing', 'Writing'].includes(jobStatus(j, t).state))) return 'Capture in progress';
  return null;
}

function activeMs(f: Flow, a: number, b: number): number {
  if (b <= a) return 0;
  let ms = b - Math.max(a, f.since);
  for (const i of incidentsUntil(b)) {
    if (i.kind !== 'cut' || i.svc !== f.svc || !i.roles.includes(f.role) || !i.essences.includes(f.essence)) continue;
    ms -= Math.max(0, Math.min(b, i.at + i.dur) - Math.max(a, i.at));
  }
  return Math.max(0, ms);
}
function packetsBetween(j: CaptureJob, a: number, b: number): number {
  const fl = flowsOfJob(j);
  let n = j.opts.ptp ? Math.floor(((b - a) / 1000) * PTP_PPS * 2) : 0;
  if (!j.opts.errored) for (const f of fl) n += Math.max(0, Math.floor((activeMs(f, a, b) / 1000) * f.pps) - lostIn(f, a, b));
  return n;
}
/** L'instant où la limite de paquets est atteinte (recherche par dichotomie, coupures comprises). */
const limitCache = new Map<number, { rev: number; start: number; v: number }>();
function packetLimitAt(j: CaptureJob, start: number): number {
  const rev = incidentsUntil(Infinity).length;
  const c = limitCache.get(j.id);
  if (c && c.rev === rev && c.start === start) return c.v;
  const v = packetLimitSearch(j, start);
  limitCache.set(j.id, { rev, start, v });
  return v;
}
function packetLimitSearch(j: CaptureJob, start: number): number {
  const target = j.opts.packets;
  const rate = rateOf(flowsOfJob(j), j.opts);
  if (rate <= 0) return Infinity;
  let lo = start;
  let hi = start + Math.max(1, (target / rate) * 1000) * 4 + 30_000;
  if (packetsBetween(j, start, hi) < target) return Infinity;
  for (let k = 0; k < 40 && hi - lo > 0.01; k++) {
    const mid = (lo + hi) / 2;
    if (packetsBetween(j, start, mid) >= target) hi = mid;
    else lo = mid;
  }
  return hi;
}

export function jobStatus(j: CaptureJob, t: number): CaptureStatus {
  const o = j.opts;
  const fp = framePeriod(j);
  const start = o.align && fp ? Math.ceil((j.created + 150 - T0) / fp) * fp + T0 : j.created + 300;
  const ends: number[] = [];
  if (o.timeMs) ends.push(start + o.timeMs);
  if (o.frames && fp) ends.push(start + o.frames * fp);
  if (o.packets && !o.rolling) ends.push(packetLimitAt(j, start));
  let end = ends.length ? Math.min(...ends) : Infinity;
  let stopped = false;
  if (j.stoppedAt !== null && j.stoppedAt < end) {
    end = Math.max(j.stoppedAt, start);
    stopped = true;
  }
  const upto = Math.min(t, end);
  const raw = upto > start ? packetsBetween(j, start, upto) : 0;
  const packets = o.rolling ? Math.min(raw, o.packets) : o.packets ? Math.min(raw, o.packets) : raw;
  const frames = fp ? Math.max(0, Math.floor((upto - start) / fp)) : null;
  const fl = flowsOfJob(j);
  const avg = fl.reduce((a, f) => a + f.bytes * f.pps, 0) / Math.max(1, fl.reduce((a, f) => a + f.pps, 0));
  const bytes = packets ? 24 + packets * (16 + avg) : 24;
  let state: CaptureState;
  if (t < start) state = 'Armed';
  else if (t < end) state = 'Capturing';
  else if (t < end + 600) state = 'Writing';
  else state = stopped ? 'Stopped' : packets === 0 && !o.errored ? 'Failed' : 'Done';
  const fr: number[] = [];
  if (o.timeMs) fr.push((upto - start) / o.timeMs);
  if (o.frames && fp && frames !== null) fr.push(frames / o.frames);
  if (o.packets) fr.push(packets / o.packets);
  const progress = state === 'Armed' ? 0 : state === 'Capturing' ? (fr.length ? Math.min(1, Math.max(0, ...fr)) : null) : 1;
  return { state, start, end: Number.isFinite(end) ? end : null, packets, frames, progress, bytes };
}
export function newCapture(svc: Service, flows: string[], o: CaptureOpts, t: number): CaptureJob {
  const c = clock(t);
  const p = (n: number) => String(n).padStart(2, '0');
  const name = `${svc.name.replace(/[^A-Za-z0-9]+/g, '-')}-${c.date.replace(/-/g, '')}-${p(c.h)}${p(c.m)}${p(c.s)}.pcap`;
  const j: CaptureJob = { id: jobId++, name, svc: svc.id, flows: [...flows], created: t, opts: { ...o }, stoppedAt: null };
  jobs = [j, ...jobs];
  jobsChanged();
  return j;
}
export function stopCapture(id: number, t: number) {
  jobs = jobs.map((j) => (j.id === id ? { ...j, stoppedAt: t } : j));
  jobsChanged();
}
export function deleteCapture(id: number) {
  jobs = jobs.filter((j) => j.id !== id);
  jobsChanged();
}

/** Le fichier pcap (nanosecondes, Ethernet) d'une capture : en-têtes Ethernet / IPv4 / UDP / RTP
 *  (et en-tête ST 2110-20 pour la vidéo), paquets tronqués à 128 octets (longueur d'origine
 *  conservée), numéros de séquence et horodatages RTP réels, trous aux paquets perdus, PTP en
 *  Sync / Follow_Up si demandé. Au plus `max` paquets (extrait). */
export const PCAP_MAX = 50_000;
export function buildPcap(j: CaptureJob, t: number, max = PCAP_MAX): { data: Uint8Array; packets: number; extract: boolean } {
  const st = jobStatus(j, t);
  const fl = flowsOfJob(j);
  const svc = SERVICES.find((s) => s.id === j.svc)!;
  const SNAP = 128;
  const total = Math.min(st.packets, max);
  // Les paquets de chaque flux, par ordre d'arrivée, jusqu'à `total`.
  type P = { t: number; f: Flow | null; seq: number; kind?: number };
  const out: P[] = [];
  const end = st.end ?? Math.min(t, j.stoppedAt ?? t);
  const from = j.opts.rolling ? Math.max(st.start, end - (j.opts.packets / Math.max(1, rateOf(fl, j.opts))) * 1000) : st.start;
  const heads: { f: Flow | null; k: number; next: number; per: number }[] = [];
  if (!j.opts.errored) for (const f of fl) heads.push({ f, k: Math.ceil(((from - f.since) / 1000) * f.pps), next: 0, per: 1000 / f.pps });
  if (j.opts.ptp) heads.push({ f: null, k: Math.ceil(((from - T0) / 1000) * PTP_PPS * 2), next: 0, per: 1000 / (PTP_PPS * 2) });
  for (const h of heads) h.next = (h.f ? h.f.since : T0) + h.k * h.per;
  while (out.length < total && heads.length) {
    let h = heads[0];
    for (const x of heads) if (x.next < h.next) h = x;
    if (h.next >= end) break;
    const pt = h.next;
    const skip = h.f && (cutAt(h.f, pt) || lostIn(h.f, pt, pt + h.per) > 0);
    if (!skip) out.push({ t: pt + (h.f ? (h32(h.f.key, h.k, 40) - 0.5) * h.per * 0.3 : 0), f: h.f, seq: h.k, kind: h.k });
    h.k++;
    h.next = (h.f ? h.f.since : T0) + h.k * h.per;
  }
  out.sort((a, b) => a.t - b.t);
  const recLen = (p: P) => Math.min(SNAP, p.f ? p.f.bytes : 86);
  const size = 24 + out.reduce((a, p) => a + 16 + recLen(p), 0);
  const buf = new Uint8Array(size);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0xa1b23c4d, true);
  dv.setUint16(4, 2, true);
  dv.setUint16(6, 4, true);
  dv.setUint32(16, SNAP, true);
  dv.setUint32(20, 1, true);
  let o = 24;
  for (const p of out) {
    const f = p.f;
    const orig = f ? f.bytes : 86;
    const len = recLen(p);
    const ms = p.t;
    const sec = Math.floor(ms / 1000);
    dv.setUint32(o, sec, true);
    dv.setUint32(o + 4, Math.round((ms - sec * 1000) * 1e6) % 1e9, true);
    dv.setUint32(o + 8, len, true);
    dv.setUint32(o + 12, orig, true);
    const pkt = new Uint8Array(orig);
    const pv = new DataView(pkt.buffer);
    const dstIp = (f ? f.ip : '224.0.1.129').split('.').map(Number);
    const srcIp = (f ? f.src : '10.1.3.1').split('.').map(Number);
    // Ethernet : MAC multicast de l'adresse IP.
    pkt.set([0x01, 0x00, 0x5e, dstIp[1] & 0x7f, dstIp[2], dstIp[3]], 0);
    pkt.set((f ? f.mac : '44:4c:a8:2b:9e:01').split(':').map((x) => parseInt(x, 16)), 6);
    pv.setUint16(12, 0x0800);
    // IPv4
    pv.setUint8(14, 0x45);
    pv.setUint8(15, (f ? f.dscp : 56) << 2);
    pv.setUint16(16, orig - 14);
    pv.setUint16(18, p.seq & 0xffff);
    pv.setUint16(20, 0x4000);
    pv.setUint8(22, f ? f.ttl : 1);
    pv.setUint8(23, 17);
    pkt.set(srcIp, 26);
    pkt.set(dstIp, 30);
    let sum = 0;
    for (let i = 14; i < 34; i += 2) sum += pv.getUint16(i);
    while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
    pv.setUint16(24, ~sum & 0xffff);
    // UDP (somme de contrôle à 0, permise en IPv4)
    const ptpGeneral = !f && p.seq % 2 === 1;
    pv.setUint16(34, f ? 10000 + (f.key & 0x3fff) : ptpGeneral ? 320 : 319);
    pv.setUint16(36, f ? f.port : ptpGeneral ? 320 : 319);
    pv.setUint16(38, orig - 34);
    if (f) {
      // RTP
      pv.setUint8(42, 0x80);
      pv.setUint8(43, f.pt);
      pv.setUint16(44, p.seq & 0xffff);
      const clk = f.essence === 'audio' ? 48000 : 90000;
      pv.setUint32(46, Math.floor((p.t / 1000) * clk) >>> 0);
      pv.setUint32(50, f.key >>> 0);
      if (f.essence === 'video' && svc.video && !svc.video.codec) {
        pv.setUint16(54, (p.seq >>> 16) & 0xffff);
        const perLine = Math.ceil(f.pps / svc.video.fps / svc.video.h);
        const line = Math.floor((p.seq % Math.round(f.pps / svc.video.fps)) / Math.max(1, perLine));
        pv.setUint16(56, 1200);
        pv.setUint16(58, line & 0x7fff);
        pv.setUint16(60, 0);
      }
    } else {
      // PTPv2 : Sync (319) puis Follow_Up (320), domaine 127
      pv.setUint8(42, ptpGeneral ? 0x08 : 0x00);
      pv.setUint8(43, 0x02);
      pv.setUint16(44, 44);
      pv.setUint8(46, PTP_DOMAIN);
      pkt.set(GMS[0].id.split(':').map((x) => parseInt(x, 16)), 62);
      pv.setUint16(72, (p.seq >> 1) & 0xffff);
    }
    buf.set(pkt.subarray(0, len), o + 16);
    o += 16 + len;
  }
  return { data: buf, packets: out.length, extract: st.packets > out.length };
}
export const fmtBytes = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(2)}${NB}GB` : b >= 1e6 ? `${(b / 1e6).toFixed(1)}${NB}MB` : b >= 1e3 ? `${(b / 1e3).toFixed(1)}${NB}kB` : `${Math.round(b)}${NB}B`);
export const fmtCount = (n: number) => n.toLocaleString('en-US').replace(/,/g, NB);
export const dateTime = (t: number) => (Number.isFinite(t) ? `${clock(t).date} ${hhmmss(t)}` : '–');
