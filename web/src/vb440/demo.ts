// Le modèle DEMO : services, essences, chemins Primary / Secondary, incidents, mesures.
// Tout se déduit de l'horloge simulée et de la liste des incidents : un incident unique change le
// badge de la ligne, la barre rouge des graphes, les compteurs, le moniteur et le journal.
import { EPOCH, T0, h32, hhmmss, keyOf, vnoise } from './sim';
import type { AdmInfo, Ed2Info, Session } from './audio/demo-audio';
import type { AncStat, AncType, Decoded, SrGroup } from './anc/demo-anc';
import type { PfRow, Timing21 } from './demo-net';
import type { XsSource } from './video/demo-video';

export type Role = 'Primary' | 'Secondary';
export type Path = 'Auto' | Role;
export type Essence = 'video' | 'audio' | 'anc';
export type Transfer = 'sdr' | 'hlg' | 'pq' | 'slog3';
export type Gamut = '601' | '709' | '2020';
export type Tone = 'ok' | 'warn' | 'bad' | 'none';

export const TRANSFER_LABEL: Record<Transfer, string> = { sdr: 'SDR', hlg: 'HDR HLG', pq: 'HDR PQ', slog3: 'HDR S-Log3' };
export const LUT_LABEL: Record<Transfer, string> = { sdr: 'OFF', hlg: 'HLG → sRGB', pq: 'PQ → sRGB', slog3: 'S-Log3 → sRGB' };
export const GAMUT_LABEL: Record<Gamut, string> = { '601': 'Rec. 601', '709': 'Rec. 709', '2020': 'Rec. 2020' };

export interface Flow {
  id: string;
  key: number;
  svc: string;
  /** Le nom de l'essence, tel que l'émetteur le publie. */
  name: string;
  essence: Essence;
  role: Role;
  transport: string;
  ip: string;
  port: number;
  src: string;
  mac: string;
  ttl: number;
  dscp: number;
  pt: number;
  /** Paquets par seconde, octets par paquet (trame Ethernet). */
  pps: number;
  bytes: number;
  /** Début du signal. */
  since: number;
  /** Pertes comptées avant le départ de la DEMO. */
  baseLost: number;
  minIatUs: number;
  maxIatUs: number;
  minBps: number;
  delayMs: [number, number, number];
  /** Un flux mesuré (LIVE, REPLAY) : ses mesures à la place des formules DEMO. */
  live?: FlowLive;
}

/** Les mesures d'un flux réel, lues par les mêmes vues que la DEMO. Une mesure absente : null
 *  (les vues affichent « – » à sa place). */
export interface FlowLive {
  /** Paquets perdus dont l'instant est dans [t0, t1). */
  lostIn(t0: number, t1: number): number;
  /** Aucun paquet reçu à l'instant t. */
  cutAt(t: number): boolean;
  /** Paquets reçus dans [t0, t1) (null : pas de mesure). */
  packetsIn(t0: number, t1: number): number | null;
  /** Remis à zéro à cet instant : les pertes d'avant ne comptent plus. */
  zeroed?: number | null;
  measures(t: number): Measure[];
  signalSince(t: number): number | null;
  /** Le débit (bit/s) et les paquets par seconde à l'instant t, null sans mesure. */
  bps(t: number): number | null;
  pps(t: number): number | null;
  /** Le délai RTP (ms) de la seconde, null sans mesure (ou sans PTP verrouillé). */
  latencyMs(t: number): number | null;
  /** Les pertes de ce chemin (cinq dernières minutes), null sans mesure. */
  lostTotal(t: number): number | null;
  // L'analyseur passif de Probe (l'arrivée de chaque paquet) ; null : pas de mesure.
  /** La case de 80 ms qui commence à t. */
  candle?(t: number): Candle | null;
  /** L'écart le plus long de la seconde qui commence à t (µs). */
  secPeak?(t: number): number | null;
  /** ST 2110-21 : le type mesuré et ses limites ; les pics et l'écart de la seconde qui contient t. */
  t21?(): Timing21;
  vrx?(t: number): number | null;
  cmax?(t: number): number | null;
  troMs?(t: number): number | null;
  rtpOffsetUs?(t: number): number | null;
  /** La rangée de 100 ms du nuage qui commence à t (null : pas lue). */
  pfRow?(t: number): PfRow | null;
  /** L'écart nominal mesuré entre paquets (µs). */
  nominalUs?(): number | null;
}

/** Ce qu'une source réelle donne en plus de ses flux (son, journal, alarmes, image). */
export interface SvcLive {
  /** Coupée dans le Core : rien n'est reçu, aucun point vert. */
  off?: boolean;
  /** Coupée par son interrupteur (« Off ») ou débranchée par NMOS (« Not connected ») : Probe n'écoute
   *  plus ses flux. */
  cut?: string;
  meter(ch: number, t: number): { level: number; hold: number };
  events(t: number): LogEvent[];
  /** La sortie reconstruite d'une essence a perdu des paquets dans [t0, t1). */
  unrecoveredIn(e: Essence, t0: number, t1: number): number;
  /** Les pertes non rattrapées d'une essence (cinq dernières minutes), null sans mesure. */
  unrecoveredTotal(e: Essence, t: number): number | null;
  /** Les lignes de sous-titres affichées (null : aucune). */
  captions(t: number, mode: '608' | '708' | 'op47'): string[] | null;
  /** Un service de sous-titres : l'écran en place et le journal de ce qui est arrivé. */
  ccLog?(mode: '608' | '708' | 'op47'): Promise<CcLive | null>;
  /** L'état d'une essence d'une source sans flux IP, d'après les mesures de Probe. */
  tone?(e: Essence): Tone;
  /** Le timecode lu dans la source (null : aucun). */
  timecode(t: number): string | null;
  alarms(t: number): { at: number; tone: 'warn' | 'bad'; source: string; msg: string }[];
  /** La session de mesure du son (les instruments Audio) : ce que Probe mesure. */
  session(now: number): Session;
  /** Le décalage image / son mesuré sur les marqueurs (ms), null sans mesure. */
  lipsync(): number | null;
  /** Les données lues dans la source (ST 291 : timecode, sous-titres, AFD, SCTE-104), null sans. */
  data(): LiveData | null;
  // Ce que l'analyseur passif lit dans les paquets ; `reason` : il ne mesure pas ici (le motif).
  reason?: string | null;
  /** ST 2022-7 : l'écart entre chemins (µs) et les paquets reçus en premier, sur la dernière seconde. */
  pathDiffUs?(e: Essence): number | null;
  firstOn?(e: Essence): { Primary: number; Secondary: number } | null;
  /** Les paquets ANC lus (null : pas de mesure). */
  anc?(t: number): { type: AncType; stat: AncStat; decoded: Decoded; head: [string, string][] }[] | null;
  srLive?(): SrGroup[][] | null;
  ed2?(): (Ed2Info & { subs: { pos: number | null; count: number | null; crc: number | null }[] }) | null;
  adm?(): (AdmInfo & { items: { tag: string; name: string; count: number }[] }) | null;
  xs?(): XsSource[] | null;
  /** Video › Canvas : les dispositions gardées par Probe (par utilisateur). */
  canvas?: { load(): Promise<{ layouts: unknown[] | null; active?: string | null }>; save(layouts: unknown[], active: string | null): Promise<unknown> };
  /** Ancillary › Widgets : l'adresse du module JS et les services que le module connaît. */
  widgets?: { moduleUrl: string; services: { key: string; label: string }[] };
}
export interface CcLive {
  on: boolean;
  lines: { row: number; col: number; text: string }[];
  /** La page télétexte suivie. */
  page: string | null;
  /** Sur la dernière minute ; `missing` : null quand le service ne les compte pas. */
  parity: number;
  missing: number | null;
  rows: { n: number; at: number; tc: string; bytes: string; text: string; err: 'parity' | 'missing' | null }[];
}
export interface LiveData {
  timecode?: string | null;
  captions: boolean;
  ccText?: string[];
  afd?: number | null;
  scte104?: string | null;
}

export interface Service {
  id: string;
  key: number;
  name: string;
  redundant: boolean;
  /** `label` : ce que le moniteur écrit (LIVE : ce que la mesure dit du format). */
  video?: { codec?: string; w: number; h: number; scan: 'p' | 'i'; fps: number; transfer: Transfer; gamut: Gamut; scene: 0 | 1 | 2 | 3; cc: ('608' | '708' | 'op47')[]; label?: string };
  audio?: { ch: number; rate: number; layout: string; level: number; label?: string };
  /** La source a une image, et son émetteur n'envoie aucun son. */
  noAudio?: boolean;
  anc?: boolean;
  /** Le bandeau ANC du moniteur (défaut : « IP », un flux ST 2110-40). */
  ancLabel?: string;
  flows: Flow[];
  /** Une source réelle (LIVE, REPLAY). */
  live?: SvcLive;
}

const DAY = 86400_000;

function flowsOf(svc: string, name: string, n: number, kinds: Essence[], redundant: boolean, v?: Service['video'], a?: Service['audio']): Flow[] {
  const out: Flow[] = [];
  const roles: Role[] = redundant ? ['Primary', 'Secondary'] : ['Primary'];
  for (const e of kinds) {
    for (const role of roles) {
      const r = role === 'Primary' ? 0 : 1;
      const k = keyOf(`${svc}/${e}/${role}`);
      let pps = 1000;
      let bytes = 1206;
      let transport = 'ST 2110-30 Audio';
      let fname = `${name} A`;
      let pt = 97;
      let port = 50040;
      if (e === 'video' && v) {
        fname = name;
        port = 50020;
        pt = 96;
        if (v.codec === 'JXS') {
          transport = 'ST 2110-22 Video';
          pps = Math.round(1200 * v.fps);
          bytes = 1428;
        } else {
          transport = 'ST 2110-20 Video';
          pps = Math.round(((v.w * v.h * 20) / 8 / 1200) * v.fps * (v.scan === 'i' ? 0.5 : 1));
          bytes = 1262;
        }
      } else if (e === 'audio' && a) {
        bytes = 12 + 8 + 20 + 14 + Math.min(a.ch, 8) * 3 * 48;
        transport = 'ST 2110-30 Audio';
      } else if (e === 'anc') {
        fname = `${name} ANC`;
        transport = 'ST 2110-40 Ancillary';
        pps = Math.round((v?.fps ?? 25) * 2);
        bytes = 310;
        pt = 100;
        port = 50060;
      }
      out.push({
        id: `${svc}/${e}/${role}`,
        key: k,
        svc,
        name: fname,
        essence: e,
        role,
        transport,
        ip: `239.${r}.${20 + n}.${53 + kinds.indexOf(e) * 2}`,
        port,
        src: `10.${r + 1}.3.${250 - n}`,
        mac: `00:90:f9:34:8f:${(0x7d + r + n * 4).toString(16).padStart(2, '0')}`,
        ttl: 64,
        dscp: e === 'video' ? 34 : 46,
        pt,
        pps,
        bytes,
        since: EPOCH - (12 * DAY + Math.floor(h32(k, 1) * 6 * 3600_000)),
        baseLost: role === 'Secondary' && svc === 'mcr' && e === 'video' ? 19440026 : Math.floor(h32(k, 2) * 4) === 0 ? Math.floor(h32(k, 3) * 900) : 0,
        minIatUs: e === 'video' ? 0.064 : 0.512 + h32(k, 4) * 2,
        maxIatUs: 100119,
        minBps: pps * bytes * 8 * (e === 'video' ? 0.0664 : 0.5),
        delayMs: [1.233 + h32(k, 5) * 0.2, -1.866 + h32(k, 6) * 0.3, 101.622],
      });
    }
  }
  return out;
}

function service(id: string, name: string, n: number, redundant: boolean, video: Service['video'], audio: Service['audio'], anc: boolean): Service {
  const kinds: Essence[] = [...(video ? (['video'] as const) : []), ...(audio ? (['audio'] as const) : []), ...(anc ? (['anc'] as const) : [])];
  return { id, key: keyOf(id), name, redundant, video, audio, anc, flows: flowsOf(id, name, n, kinds, redundant, video, audio) };
}

export const SERVICES: Service[] = [
  service('mcr', 'MCR PGM', 0, true, { w: 1920, h: 1080, scan: 'p', fps: 25, transfer: 'pq', gamut: '2020', scene: 1, cc: ['608', '708'] }, { ch: 8, rate: 48000, layout: '7.1', level: -36 }, true),
  service('xs', 'Cam 3 XS', 1, true, { codec: 'JXS', w: 1920, h: 1080, scan: 'p', fps: 24, transfer: 'pq', gamut: '2020', scene: 2, cc: ['op47'] }, { ch: 8, rate: 48000, layout: '7.1', level: -30 }, true),
  service('gen', '1080p50 Signal Gen', 2, true, { w: 1920, h: 1080, scan: 'p', fps: 50, transfer: 'sdr', gamut: '709', scene: 3, cc: [] }, { ch: 6, rate: 48000, layout: '5.1', level: -20 }, true),
  service('st4', 'Studio 4 Audio', 3, false, undefined, { ch: 16, rate: 48000, layout: '2 × 7.1', level: -26 }, false),
];
const svcById = new Map(SERVICES.map((s) => [s.id, s]));
export const serviceOf = (id: string) => svcById.get(id) ?? SERVICES[0];

// ---------- Incidents ----------

export interface Incident {
  id: number;
  at: number;
  svc: string;
  kind: 'loss' | 'cut';
  roles: Role[];
  essences: Essence[];
  /** Paquets perdus par flux (perte), durée en ms (coupure). */
  lost: number;
  dur: number;
}

let incidents: Incident[] = [];
let nextId = 1;
const add = (i: Omit<Incident, 'id'>) => incidents.push({ ...i, id: nextId++ });

// Le scénario : la perte de R01 (une seule, sur Secondary, 67 s avant le départ), puis une perte
// toutes les 2 à 4 minutes, sur un chemin le plus souvent, sur les deux une fois sur six.
add({ at: EPOCH - 67_400, svc: 'mcr', kind: 'loss', roles: ['Secondary'], essences: ['video'], lost: 1, dur: 0 });
for (const s of SERVICES) {
  let t = EPOCH - 3600_000 + h32(s.key, 7) * 60_000;
  let k = 0;
  while (t < EPOCH + 8 * 3600_000) {
    t += 120_000 + h32(s.key, 8, k) * 120_000;
    k++;
    if (s.id === 'mcr' && Math.abs(t - EPOCH) < 150_000) continue;
    const both = s.redundant && h32(s.key, 9, k) < 1 / 6;
    const roles: Role[] = !s.redundant ? ['Primary'] : both ? ['Primary', 'Secondary'] : [h32(s.key, 10, k) < 0.7 ? 'Secondary' : 'Primary'];
    const ess = s.flows.map((f) => f.essence).filter((e, i, a) => a.indexOf(e) === i);
    add({ at: t, svc: s.id, kind: 'loss', roles, essences: [ess[Math.floor(h32(s.key, 11, k) * ess.length)]], lost: 1 + Math.floor(h32(s.key, 12, k) ** 3 * 40), dur: 0 });
  }
}
incidents.sort((a, b) => a.at - b.at);
const listeners = new Set<() => void>();
export const onIncidents = (f: () => void) => (listeners.add(f), () => void listeners.delete(f));

/** Un incident déclenché à la main (menu des incidents), au même instant pour toutes les vues. */
export function trigger(svc: Service, kind: 'loss-secondary' | 'loss-both' | 'cut', at: number) {
  const ess = svc.flows.map((f) => f.essence).filter((e, i, a) => a.indexOf(e) === i);
  if (kind === 'cut') add({ at, svc: svc.id, kind: 'cut', roles: svc.redundant ? ['Primary', 'Secondary'] : ['Primary'], essences: ess, lost: 0, dur: 5000 });
  else add({ at, svc: svc.id, kind: 'loss', roles: kind === 'loss-both' || !svc.redundant ? (svc.redundant ? ['Primary', 'Secondary'] : ['Primary']) : ['Secondary'], essences: [ess[0]], lost: 3, dur: 0 });
  incidents.sort((a, b) => a.at - b.at);
  cache.clear();
  listeners.forEach((f) => f());
}
export const incidentsUntil = (t: number) => incidents.filter((i) => i.at <= t);

const hits = (i: Incident, f: Flow) => i.svc === f.svc && i.roles.includes(f.role) && i.essences.includes(f.essence);
/** Les incidents d'un flux entre t0 et t1. */
export function incidentsIn(f: Flow, t0: number, t1: number): Incident[] {
  const out: Incident[] = [];
  for (const i of incidents) {
    if (i.at >= t1) break;
    if (i.at + i.dur >= t0 && hits(i, f)) out.push(i);
  }
  return out;
}
export function lostIn(f: Flow, t0: number, t1: number): number {
  if (f.live) return f.live.lostIn(t0, t1);
  let n = 0;
  for (const i of incidents) {
    if (i.at >= t1) break;
    if (i.at >= t0 && hits(i, f)) n += i.kind === 'loss' ? i.lost : Math.round((i.dur / 1000) * f.pps);
  }
  return n;
}
export function cutAt(f: Flow, t: number): boolean {
  if (f.live) return f.live.cutAt(t);
  for (const i of incidents) {
    if (i.at > t) break;
    if (i.kind === 'cut' && t < i.at + i.dur && hits(i, f)) return true;
  }
  return false;
}

// ---------- Paquets ----------

/** L'écart nominal entre deux paquets (µs). */
export const iatUs = (f: Flow) => f.live?.nominalUs?.() ?? 1e6 / f.pps;
export const BIN_MS = 80;

export interface Candle {
  min: number;
  lo: number;
  med: number;
  hi: number;
  max: number;
}

const cache = new Map<string, Candle | null | number>();
function cached<T extends Candle | null | number>(k: string, f: () => T): T {
  const v = cache.get(k);
  if (v !== undefined) return v as T;
  const r = f();
  if (cache.size > 60000) cache.clear();
  cache.set(k, r);
  return r;
}

/** La distribution des écarts entre paquets sur une case de 80 ms (index depuis T0). */
export function candle(f: Flow, bin: number): Candle | null {
  if (f.live) return f.live.candle?.(T0 + bin * BIN_MS) ?? null;
  return cached(`c${f.key}:${bin}`, () => {
    const t = T0 + bin * BIN_MS;
    if (cutAt(f, t) || cutAt(f, t + BIN_MS - 1) || t < f.since) return null;
    const n = iatUs(f);
    const u = (c: number) => h32(f.key, bin, c);
    const med = n * (0.76 + 0.08 * u(1));
    const lo = n * (0.14 + 0.1 * u(2));
    const hi = n * (1.62 + 0.14 * u(3));
    // Le plus long écart de la case : une dérive lente, et de rares rafales.
    let max = n * (1.6 + 0.28 * u(4) + 0.4 * vnoise(f.key, bin / 30, 5));
    const r = u(5);
    if (r < 0.002) max = n * (3.0 + 0.9 * u(6));
    else if (r < 0.007) max = n * (2.0 + 0.9 * u(6));
    const min = n * 0.01 * u(7);
    const lost = lostIn(f, t, t + BIN_MS);
    if (lost) max = Math.max(max, n * (lost + 1));
    return { min, lo, med, hi, max };
  });
}

/** L'écart le plus long d'une seconde (index depuis T0), jusqu'à `until` pour la seconde en cours. */
export function secPeak(f: Flow, sec: number, until = Infinity): number | null {
  if (f.live) return f.live.secPeak?.(T0 + sec * 1000) ?? null;
  const t0 = T0 + sec * 1000;
  const full = until >= t0 + 1000;
  const run = () => {
    const b0 = Math.floor((sec * 1000) / BIN_MS);
    const b1 = Math.floor((Math.min(t0 + 1000, until) - T0 - 1) / BIN_MS);
    let m = -1;
    for (let b = b0; b <= b1; b++) {
      const c = candle(f, b);
      if (c) m = Math.max(m, c.max);
    }
    return m;
  };
  const m = full ? cached(`s${f.key}:${sec}`, run) : run();
  return m < 0 ? null : m;
}

// ---------- Mesures ----------

export interface Measure {
  label: string;
  value: string | null;
  dim?: string;
  /** Au survol (LIVE : la fenêtre de la mesure, ou pourquoi elle manque). */
  title?: string;
}

const fix = (v: number, d: number) => v.toFixed(d);
const NB = '\u202f';
export function fmtIat(us: number): string {
  if (us >= 1000) return `${fix(us / 1000, 3)}${NB}ms`;
  return `${fix(us, us < 1 ? 3 : 2)}${NB}µs`;
}
export function fmtBps(b: number): string {
  if (b >= 1e9) return `${fix(b / 1e9, 2)}${NB}Gbps`;
  if (b >= 1e6) return `${fix(b / 1e6, 2)}${NB}Mbps`;
  return `${fix(b / 1e3, 2)}${NB}kbps`;
}
export function fmtPps(p: number): string {
  if (p >= 1000) return `${fix(p / 1000, 2)}${NB}kpps`;
  return `${fix(p, 0)}${NB}pps`;
}
export function fmtDur(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s >= 2 * 86400) return `${Math.floor(s / 86400)} days`;
  if (s >= 7200) return `${Math.floor(s / 3600)} hours`;
  if (s >= 120) return `${Math.floor(s / 60)} min`;
  return `${s} s`;
}

/** Depuis quand le flux est reçu sans coupure. */
export function signalSince(f: Flow, t: number): number | null {
  if (f.live) return f.live.signalSince(t);
  if (cutAt(f, t)) return null;
  let since = f.since;
  for (const i of incidents) {
    if (i.at > t) break;
    if (i.kind === 'cut' && hits(i, f) && i.at + i.dur <= t) since = i.at + i.dur;
  }
  return since;
}

export function measures(f: Flow, t: number): Measure[] {
  if (f.live) return f.live.measures(t);
  const n = iatUs(f);
  const cut = cutAt(f, t);
  const lost = f.baseLost + lostIn(f, -Infinity, t);
  const longestCut = incidentsIn(f, -Infinity, t).reduce((m, i) => (i.kind === 'cut' ? Math.max(m, i.dur * 1000) : m), 0);
  const w = vnoise(f.key, t / 4000, 1) - 0.5;
  const bps = f.pps * f.bytes * 8;
  const since = signalSince(f, t);
  const live = (v: string) => (cut ? null : v);
  return [
    { label: 'Transport format', value: f.transport },
    { label: 'Signal', value: since === null ? null : fmtDur(t - since) },
    { label: 'IP address', value: f.ip, dim: `:${f.port}` },
    { label: 'Interface', value: f.role, dim: cut ? 'down' : 'up' },
    { label: 'Errors', value: String(lost) },
    { label: 'Packet loss', value: String(lost) },
    { label: 'Malformed headers', value: null },
    { label: 'Queue overflows', value: null },
    { label: 'FEC status', value: null },
    { label: 'IP source', value: f.src },
    { label: 'MAC source', value: f.mac },
    { label: 'IP TTL', value: String(f.ttl) },
    { label: 'Avg IAT', value: live(fmtIat(n * (1 + 0.004 * w))) },
    { label: 'Min IAT', value: fmtIat(f.minIatUs) },
    { label: 'Max IAT', value: fmtIat(Math.max(f.maxIatUs, longestCut)) },
    { label: 'IP DSCP', value: String(f.dscp) },
    { label: 'Avg bitrate', value: live(fmtBps(bps * (1 + 0.0006 * w))) },
    { label: 'Min bitrate', value: fmtBps(f.minBps) },
    { label: 'Max bitrate', value: fmtBps(bps * 1.0009) },
    { label: 'Avg packet rate', value: live(fmtPps(f.pps * (1 + 0.0006 * w))) },
    { label: 'Avg delay', value: live(`${fix(f.delayMs[0] + 0.02 * w, 3)}${NB}ms`) },
    { label: 'Min delay', value: `${fix(f.delayMs[1], 3)}${NB}ms` },
    { label: 'Max delay', value: `${fix(f.delayMs[2], 3)}${NB}ms` },
    { label: 'RTP payload type', value: String(f.pt) },
  ];
}

/** Le débit d'un flux (bit/s) et ses paquets par seconde ; null sans mesure. */
export const flowBps = (f: Flow, t: number): number | null => (f.live ? f.live.bps(t) : cutAt(f, t) ? null : f.pps * f.bytes * 8);
export const flowPps = (f: Flow, t: number): number | null => (f.live ? f.live.pps(t) : f.pps);

/** OK ou Errors : une perte dans la fenêtre de l'historique de la ligne. */
export function flowHasErrors(f: Flow, t: number, windowMs: number): boolean {
  return lostIn(f, countedFrom(f, t - windowMs), t) > 0 || cutAt(f, t);
}
/** À partir de quand compter les pertes d'une fenêtre : pas avant la remise à zéro. */
export const countedFrom = (f: Flow, t0: number) => Math.max(t0, f.live?.zeroed ?? -Infinity);
/** Un chemin en erreur : rouge, sauf si l'autre a tout rattrapé (2022-7). */
export function flowTone(svc: Service, f: Flow, t: number, windowMs: number): 'ok' | 'warn' | 'bad' {
  if (!flowHasErrors(f, t, windowMs)) return 'ok';
  if (!svc.live || !svc.flows.some((x) => x !== f && x.name === f.name && x.essence === f.essence && !cutAt(x, t))) return 'bad';
  return svc.live.unrecoveredIn(f.essence, countedFrom(f, t - windowMs), t) > 0 ? 'bad' : 'warn';
}

// ---------- L'état d'une essence, vu du moniteur ----------

const RECENT = 2500;
export function essenceTone(svc: Service, e: Essence, path: Path, t: number): Tone {
  if (svc.live?.off) return 'none';
  const fl = svc.flows.filter((f) => f.essence === e);
  // Pas de flux IP (SDI, NDI, flux réseau) : ce que Probe mesure de l'image, du son, des données.
  if (!fl.length) return svc.live?.tone?.(e) ?? 'none';
  const pick = path === 'Auto' ? fl : fl.filter((f) => f.role === path);
  if (!pick.length) return 'bad';
  const cut = pick.map((f) => cutAt(f, t));
  if (cut.every(Boolean)) return 'bad';
  const lost = pick.map((f) => lostIn(f, countedFrom(f, t - RECENT), t) > 0);
  if (path === 'Auto') {
    if (pick.length > 1 && (svc.live ? svc.live.unrecoveredIn(e, t - RECENT, t) > 0 : commonLoss(pick, t - RECENT, t))) return 'bad';
    if (pick.length === 1 && lost[0]) return 'bad';
    return lost.some(Boolean) || cut.some(Boolean) ? 'warn' : 'ok';
  }
  // Un seul réseau : rien n'a rattrapé la perte.
  return lost[0] ? (svc.live && fl.length === 1 ? 'bad' : 'warn') : 'ok';
}
/** Une perte au même instant sur tous les chemins : la sortie reconstruite est atteinte. */
function commonLoss(fl: Flow[], t0: number, t1: number): boolean {
  return incidents.some((i) => i.at >= t0 && i.at < t1 && i.kind === 'loss' && fl.every((f) => hits(i, f)));
}
/** La vidéo montrée est abîmée maintenant (perte non rattrapée) : l'image se déchire un instant. */
export function videoTorn(svc: Service, path: Path, t: number): number {
  if (svc.live) return 0;
  const fl = svc.flows.filter((f) => f.essence === 'video' && (path === 'Auto' || f.role === path));
  if (!fl.length) return 0;
  for (const i of incidents) {
    if (i.at > t) break;
    if (i.kind === 'loss' && t - i.at < 160 && fl.every((f) => hits(i, f))) return 1 - (t - i.at) / 160;
  }
  return 0;
}
export const videoCut = (svc: Service, path: Path, t: number) => {
  const fl = svc.flows.filter((f) => f.essence === 'video' && (path === 'Auto' || f.role === path));
  return fl.length > 0 && fl.every((f) => cutAt(f, t));
};

// ---------- Le son ----------

/** La crête d'un canal à l'instant t (dBFS), −∞ en coupure. */
export function chanPeak(svc: Service, ch: number, t: number): number {
  if (svc.live) return svc.live.meter(ch, t).level;
  const a = svc.audio;
  if (!a) return -Infinity;
  const f = svc.flows.find((x) => x.essence === 'audio');
  if (f && cutAt(f, t)) return -Infinity;
  const k = svc.key * 31 + ch;
  const lfe = a.ch >= 6 && ch === 3 ? -8 : 0;
  const slow = (vnoise(k, t / 2300, 1) - 0.5) * 14;
  const mid = (vnoise(k, t / 330, 2) - 0.5) * 9;
  const fast = (h32(k, Math.floor(t / 40), 3) - 0.5) * 5;
  return Math.min(-0.5, a.level + lfe + slow + mid + fast);
}
/** Le niveau affiché (montée immédiate, retombée de 20 dB/s) et la crête tenue 2 s. */
export function meter(svc: Service, ch: number, t: number): { level: number; hold: number } {
  if (svc.live) return svc.live.meter(ch, t);
  const g = Math.floor(t / 20) * 20;
  let level = -Infinity;
  let hold = -Infinity;
  for (let k = 0; k <= 100; k++) {
    const tau = g - k * 20;
    const p = chanPeak(svc, ch, tau);
    if (k <= 75) level = Math.max(level, p - (20 * (t - tau)) / 1000);
    hold = Math.max(hold, p);
  }
  return { level, hold };
}

// ---------- Le journal ----------

export interface LogEvent {
  at: number;
  flow: string;
  msg: string;
  kind: string;
  /** La gravité dite par le serveur (LIVE). */
  level?: 'info' | 'warn' | 'error';
}

/** La couleur d'une ligne du journal : la gravité du serveur, sinon (DEMO) selon l'événement. */
export const logTone = (e: LogEvent, demo: '' | 'warn' | 'bad'): string => (e.level ? { info: '', warn: 'warn', error: 'bad' }[e.level] : demo);

/** Le journal d'un service jusqu'à t : arrivée des flux, formats, pertes, coupures, reprises. */
export function eventsOf(svc: Service, t: number): LogEvent[] {
  if (svc.live) return svc.live.events(t);
  const out: LogEvent[] = [];
  const tag = (f: Flow) => `${f.name}@${f.role}`;
  for (const f of svc.flows) {
    if (f.since > t) continue;
    out.push({ at: f.since, flow: tag(f), msg: 'first packet received', kind: 'DEBUG' });
    out.push({ at: f.since + 40, flow: tag(f), msg: formatMsg(svc, f), kind: 'FORMAT_CHANGE' });
  }
  for (const i of incidents) {
    if (i.at > t) break;
    if (i.svc !== svc.id) continue;
    const fl = svc.flows.filter((f) => hits(i, f));
    if (i.kind === 'cut') {
      for (const f of fl) {
        out.push({ at: i.at, flow: tag(f), msg: 'signal lost: no packet for 100 ms', kind: 'SIGNAL_LOSS' });
        if (i.at + i.dur <= t) {
          out.push({ at: i.at + i.dur, flow: tag(f), msg: 'first packet received', kind: 'DEBUG' });
          out.push({ at: i.at + i.dur + 40, flow: tag(f), msg: formatMsg(svc, f), kind: 'FORMAT_CHANGE' });
        }
      }
    } else {
      const common = svc.redundant && i.roles.length > 1;
      for (const f of fl) {
        const seq = Math.floor(((i.at - f.since) / 1000) * f.pps) & 0xffff;
        const range = i.lost > 1 ? `seq ${seq}–${(seq + i.lost - 1) & 0xffff}` : `seq ${seq}`;
        out.push({ at: i.at, flow: tag(f), msg: `rtp: ${i.lost} packet${i.lost > 1 ? 's' : ''} lost (${range})${common ? ', not recoverable' : svc.redundant ? ', recovered (ST 2022-7)' : ''}`, kind: common || !svc.redundant ? 'PACKET_LOSS' : 'PATH_LOSS' });
      }
    }
  }
  return out.sort((a, b) => b.at - a.at || a.flow.localeCompare(b.flow)).slice(0, 2000);
}
function formatMsg(svc: Service, f: Flow): string {
  if (f.essence === 'video' && svc.video) {
    const v = svc.video;
    return v.codec ? `video format changed to JPEG XS ${v.w}x${v.h}${v.scan}${v.fps}` : `video format changed to 20bpp 4:2:2 10b ${v.w}x${v.h}${v.scan}${v.fps}`;
  }
  if (f.essence === 'audio' && svc.audio) return `audio format changed to ${Math.min(svc.audio.ch, 8)}ch 24b ${svc.audio.rate / 1000}kHz`;
  return 'ancillary data: ST 291 packets, DID/SDID 61/01 (CEA-708), 60/60 (ATC)';
}
export const timeOf = hhmmss;
