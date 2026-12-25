// Une source réelle (LIVE, REPLAY) vue comme un service de la maquette : ses flux (un par flux et
// par chemin) portent les mesures du Core, le service porte le son, le journal, les alarmes,
// les sous-titres et le timecode de Probe, et le PTP mesuré remplace le scénario DEMO. Les vues
// de la maquette (vb440) les lisent telles quelles : mêmes composants, mêmes cases ; ce que la
// mesure ne donne pas reste « – ».
import { causeText, gravityOf, ranked } from '../../probe/health';
import type { Source, State } from '../../probe/parts';
import { api } from '../../api';
import { fmtBps, fmtDur, fmtIat, fmtPps, type CcLive, type Essence, type Flow, type FlowLive, type LogEvent, type Measure, type Role, type Service, type SvcLive } from '../demo';
import type { Gm, Neighbor, PtpFeed, PtpIface, PtpStatus } from '../demo-net';
import { keyOf } from '../sim';
import { BIN, cmaxPeakAt, firstOnOf, flowFields, latencyMsAt, legOf, pairOf, pathDiffUsOf, indexOf, pfRowAt, rtpOffsetUsAt, timing21Of, troMsAt, vrxPeakAt, type LegMeas, type PacketsSnap } from './feeds/packets';
import { admOf, ancTypesOf, ed2Of, sadmItems, srLiveOf, xsSourcesOf, type EssencesSnap } from './feeds/essences';
import { neighborRows, type NeighborsSnap } from './feeds/ptp';
import { loadLayouts, saveLayouts, type Layout } from './feeds/canvas';
import { moduleUrl, type WidgetService } from './feeds/widgets';
import type { Counter, FlowMeas, PathMeas, Snap } from './feed';
import type { LogLine } from './log';
import { LiveSession, type LiveSound } from './session';

/** Le son mesuré par Probe, par service (la session de mesure le relit à chaque image). */
const sounds = new Map<string, LiveSound>();

const NB = '\u202f';
const NOT_REPORTED = 'Not reported by the Core';
/** Les alarmes qui font l'état d'une essence. */
const ESSENCE_CODES: Record<Essence, string[]> = { video: ['noPicture', 'missing'], audio: ['noSound'], anc: ['dataDown'] };
const TYPE = { video: 'Video', audio: 'Audio', anc: 'Ancillary' } as const;

/** Une mesure d'un chemin à un instant (la seconde qui finit à `at`). */
interface Pt {
  at: number;
  packets: number | null;
  lost: number | null;
  down: boolean;
}

/** Les mesures d'une suite de mesures, rangées par seconde (accès direct pour les graphes). */
class Series {
  private bySec = new Map<number, Pt>();
  readonly list: Pt[] = [];
  add(p: Pt) {
    this.bySec.set(Math.floor(p.at / 1000), p);
    this.list.push(p);
    if (this.list.length > 2000) for (const x of this.list.splice(0, 200)) this.bySec.delete(Math.floor(x.at / 1000));
  }
  /** Les points dont l'instant est dans [t0, t1). */
  each(t0: number, t1: number, f: (p: Pt) => void) {
    if (!(t1 - t0 < 3600_000)) {
      for (const p of this.list) if (p.at >= t0 && p.at < t1) f(p);
      return;
    }
    for (let s = Math.floor(t0 / 1000); s <= Math.floor((t1 - 1) / 1000); s++) {
      const p = this.bySec.get(s);
      if (p && p.at >= t0 && p.at < t1) f(p);
    }
  }
  /** Le point qui couvre l'instant t (la seconde qui suit), ou le dernier s'il est récent. */
  at(t: number): Pt | null {
    const s = Math.floor(t / 1000);
    const p = this.bySec.get(s + 1) ?? this.bySec.get(s);
    if (p) return p;
    const last = this.list[this.list.length - 1];
    return last && t - last.at < 2500 && t >= last.at ? last : null;
  }
}

/** Les séries par chemin et la sortie reconstruite par flux d'une suite de mesures : complétées à
 *  chaque mesure, jamais reconstruites. */
interface Lines {
  last: number;
  paths: Map<string, Series>;
  output: Map<string, Series>;
}
const lines = new WeakMap<Snap[], Lines>();
function linesOf(snaps: Snap[], snap: Snap | null): Lines {
  let l = lines.get(snaps);
  if (!l) lines.set(snaps, (l = { last: -Infinity, paths: new Map(), output: new Map() }));
  let k = snaps.length;
  while (k > 0 && (snaps[k - 1].at ?? -Infinity) > l.last) k--;
  for (const s of [...snaps.slice(k), ...(snap ? [snap] : [])]) {
    if (s.at === null || s.at <= l.last) continue;
    l.last = s.at;
    for (const f of s.flows) {
      let o = l.output.get(f.id);
      if (!o) l.output.set(f.id, (o = new Series()));
      o.add({ at: s.at, packets: null, lost: f.output.interval, down: false });
      for (const p of f.paths) {
        const key = `${f.id}/${p.role}`;
        let ser = l.paths.get(key);
        if (!ser) l.paths.set(key, (ser = new Series()));
        // Aucun paquet sans coupure dite par le serveur : le Core n'a pas encore compté cette seconde.
        const waiting = p.packets.interval === 0 && p.state !== 'down';
        ser.add({ at: s.at, packets: waiting ? null : p.packets.interval, lost: p.lost.interval, down: p.state === 'down' });
      }
    }
  }
  return l;
}
/** La dernière mesure à `t` ou avant (`snaps` rangées par instant). */
function lastAt(snaps: Snap[], t: number): Snap | null {
  let lo = 0;
  let hi = snaps.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if ((snaps[m].at ?? -Infinity) <= t) lo = m + 1;
    else hi = m;
  }
  return lo ? snaps[lo - 1] : null;
}

const parseFormat = (f: string | null | undefined) => {
  const m = /^(\d+)([ip])([\d.]+)/.exec(f ?? '');
  return m ? { h: Number(m[1]), scan: m[2] as 'p' | 'i', fps: Number(m[3]) } : null;
};
export const layoutOf = (ch: number) => (ch === 2 ? '2.0' : ch === 6 ? '5.1' : ch === 8 ? '7.1' : ch === 16 ? '2 × 7.1' : ch ? `${ch}ch` : '–');
const prefixOf = (src: Source, type?: string) => (src.kind === '2110' ? 'IP' : (type ?? (src.kind === 'stream' ? 'TS' : src.kind.toUpperCase())));

/** Les crêtes tenues 2 s, par source et par canal (les vumètres du moniteur). */
const holds = new Map<string, { v: number; at: number }[]>();

export interface LiveInput {
  src: Source;
  snap: Snap | null;
  snaps: Snap[];
  st: State | null;
  log: LogLine[];
  /** Les niveaux mesurés, et ceux du son joué en ce moment (relus à chaque image). */
  levels: { peak: number; rms?: number }[];
  played?: () => { peak: number; rms?: number }[] | null;
  /** L'heure des mesures (serveur, ou position de lecture). */
  now: number;
  /** L'analyseur passif de Probe (LIVE seulement) : paquets, essences ; `reason` s'il ne mesure pas. */
  pk?: PacketsSnap | null;
  ess?: EssencesSnap | null;
  widgets?: WidgetService[] | null;
  /** Coupée dans le Core. */
  off?: boolean;
  /** Le type de la source (SDI, NDI, SRT…), comme la barre du bas le dit. */
  type?: string;
}

/** Le flux dont Packet Flow montre le nuage (demandé à l'analyseur). */
let cloudFlow: string | null = null;
const cloudListeners = new Set<() => void>();
export const cloudWanted = () => cloudFlow;
export const onCloudWanted = (f: () => void) => (cloudListeners.add(f), () => void cloudListeners.delete(f));
function wantCloud(flow: string) {
  if (flow === cloudFlow) return;
  cloudFlow = flow;
  cloudListeners.forEach((f) => f());
}

/** Les pertes des cinq dernières minutes, le total à côté. */
const recent = (c: Counter): Pick<Measure, 'value' | 'dim' | 'title'> => ({ value: c.total === null ? null : String(c.recent ?? c.total), dim: c.total ? `/ ${c.total}` : undefined, title: c.total === null ? undefined : '5 min / total' });
/** Un compteur sur les cinq dernières minutes. */
const lately = (c: Counter | undefined): number | null => c?.recent ?? c?.total ?? null;

function measuresOf(f: FlowMeas, p: PathMeas, snap: Snap, leg: LegMeas | null, why: string | null): Measure[] {
  const nm = snap.notMeasured ?? {};
  const lf = flowFields(leg);
  const pk = (v: string | number | null, t: string | undefined) => ({ value: v === null ? null : String(v), title: v === null ? (why ?? t) : undefined });
  const iat = (v: number | null) => pk(v === null ? null : fmtIat(v), nm.iat);
  const win = `${snap.windowS ?? 60} s`;
  const [ip, port] = (p.address ?? '').split(/:(?=\d+$)/);
  const ms = (us: number | null) => (f.delayValid && us !== null && Number.isFinite(us) ? `${(us / 1000).toFixed(3)}${NB}ms` : null);
  const delayTitle = f.delayValid ? win : 'PTP not locked';
  const bps = (m: number | null) => (m === null || !Number.isFinite(m) ? null : fmtBps(m * 1e6));
  return [
    { label: 'Transport format', value: f.standard ? `ST ${f.standard.replace(/^ST /, '')} ${TYPE[f.essence]}` : null },
    { label: 'Signal', value: f.signal && f.signalSince !== null && snap.at !== null ? fmtDur(snap.at - f.signalSince) : null },
    { label: 'IP address', value: ip || null, dim: port ? `:${port}` : undefined },
    { label: 'Interface', value: p.role, dim: p.state === 'down' ? 'down' : p.state === 'unknown' ? undefined : 'up' },
    { label: 'Errors', ...recent(p.lost) },
    { label: 'Packet loss', ...recent(p.lost) },
    { label: 'Malformed headers', value: null, title: nm.malformed ?? NOT_REPORTED },
    { label: 'Queue overflows', value: null, title: nm.overflows ?? NOT_REPORTED },
    { label: 'FEC status', value: null, title: nm.fec ?? NOT_REPORTED },
    { label: 'IP source', ...pk(lf.srcIp, nm.srcIp) },
    { label: 'MAC source', ...pk(lf.mac, nm.mac) },
    { label: 'IP TTL', ...pk(lf.ttl, nm.ttl) },
    { label: 'Avg IAT', ...iat(lf.avgIatUs) },
    { label: 'Min IAT', ...iat(lf.minIatUs) },
    { label: 'Max IAT', ...iat(lf.maxIatUs) },
    { label: 'IP DSCP', ...pk(lf.dscp, nm.dscp) },
    { label: 'Avg bitrate', value: bps(p.mbps.avg), title: win },
    { label: 'Min bitrate', value: bps(p.mbps.min), title: win },
    { label: 'Max bitrate', value: bps(p.mbps.max), title: win },
    { label: 'Avg packet rate', value: p.pps.avg === null ? null : fmtPps(p.pps.avg), title: win },
    { label: 'Avg delay', value: ms(f.delayUs.avg), title: delayTitle },
    { label: 'Min delay', value: ms(f.delayUs.min), title: delayTitle },
    { label: 'Max delay', value: ms(f.delayUs.max), title: delayTitle },
    { label: 'RTP payload type', ...pk(leg?.pt ?? null, nm.pt ?? NOT_REPORTED) },
  ];
}

/** Le service de la maquette qui porte une source réelle. */
export function liveService(i: LiveInput): Service {
  const { src, snap, st } = i;
  const id = `live:${src.key}`;
  const cur = (t: number): Snap | null => {
    const s = lastAt(i.snaps, t + 1000);
    return snap?.at != null && snap.at <= t + 1000 && snap.at > (s?.at ?? -Infinity) ? snap : (s ?? snap);
  };
  const { paths, output } = linesOf(i.snaps, snap);
  const flows: Flow[] = [];
  for (const f of snap?.flows ?? []) {
    if (f.absent) continue;
    const delays = secondsOf(f.delaySeries);
    for (const p of f.paths) {
      const fid = `${f.id}/${p.role}`;
      const ser = paths.get(fid) ?? new Series();
      const pathOf = (t: number) => cur(t)?.flows.find((x) => x.id === f.id)?.paths.find((x) => x.role === p.role) ?? null;
      const flowOf = (t: number) => cur(t)?.flows.find((x) => x.id === f.id) ?? null;
      const [ip, port] = (p.address ?? '').split(/:(?=\d+$)/);
      const pps = p.pps.avg ?? p.pps.last ?? (f.essence === 'video' ? 100_000 : 1000);
      const role = p.role as Role;
      const leg = legOf(i.pk ?? null, f.id, role);
      const ix = leg ? indexOf(leg) : null;
      const why = i.pk ? (i.pk.available ? (leg?.reason ?? null) : i.pk.reason) : null;
      const live: FlowLive = {
        zeroed: st?.zeroed,
        lostIn(t0, t1) {
          let n = 0;
          ser.each(t0, t1, (x) => (n += x.lost ?? 0));
          return n;
        },
        cutAt(t) {
          const x = ser.at(t);
          return !!x?.down;
        },
        packetsIn(t0, t1) {
          let n: number | null = null;
          ser.each(t0, t1, (x) => x.packets !== null && (n = (n ?? 0) + x.packets));
          return n;
        },
        measures(t) {
          const s = cur(t);
          const ff = flowOf(t);
          const pp = pathOf(t);
          return s && ff && pp ? measuresOf(ff, pp, s, leg, why) : measuresOf(f, p, snap!, leg, why);
        },
        signalSince(t) {
          const ff = flowOf(t);
          return ff?.signal ? ff.signalSince : null;
        },
        bps(t) {
          const m = pathOf(t)?.mbps.last;
          return m == null || !Number.isFinite(m) ? null : m * 1e6;
        },
        pps(t) {
          return pathOf(t)?.pps.last ?? null;
        },
        latencyMs(t) {
          const ff = flowOf(t);
          if (!ff?.delayValid) return null;
          const s = Math.floor(t / 1000);
          const v = delays.get(s);
          return v == null ? null : v / 1000;
        },
        lostTotal(t) {
          return lately(pathOf(t)?.lost);
        },
        candle: (t) => ix?.candles.get(Math.round(t / BIN)) ?? null,
        secPeak: (t) => ix?.peaks.get(Math.floor(t / 1000)) ?? null,
        t21: () => timing21Of(leg),
        vrx: (t) => vrxPeakAt(leg, t),
        cmax: (t) => cmaxPeakAt(leg, t),
        troMs: (t) => troMsAt(leg, t),
        rtpOffsetUs: (t) => rtpOffsetUsAt(leg, t),
        pfRow(t) {
          wantCloud(f.id);
          return pfRowAt(leg, t);
        },
        nominalUs: () => ix?.nominal ?? null,
      };
      // L'heure d'arrivée par paquet donne la latence même quand le Core ne la donne pas.
      const coreLatency = live.latencyMs;
      live.latencyMs = (t) => coreLatency(t) ?? latencyMsAt(leg, t);
      flows.push({
        id: fid,
        key: keyOf(fid),
        svc: id,
        name: f.name,
        essence: f.essence,
        role: p.role as Role,
        transport: f.standard ? `ST ${f.standard.replace(/^ST /, '')} ${TYPE[f.essence]}` : `– ${TYPE[f.essence]}`,
        ip: ip || '–',
        port: Number(port) || 0,
        src: leg?.srcIp ?? '–',
        mac: leg?.srcMac ?? '–',
        ttl: leg?.ttl ?? 0,
        dscp: leg?.dscp ?? 0,
        pt: leg?.pt ?? 0,
        pps,
        bytes: p.mbps.avg && pps ? (p.mbps.avg * 1e6) / 8 / pps : 1200,
        since: f.signalSince ?? 0,
        baseLost: 0,
        minIatUs: 0,
        maxIatUs: 0,
        minBps: 0,
        delayMs: [0, 0, 0],
        live,
      });
    }
  }
  const redundant = !!snap?.flows.some((f) => f.redundant);
  const vflow = snap?.flows.find((f) => f.essence === 'video');
  const fmt = parseFormat(vflow?.rate?.format ?? vflow?.format ?? st?.format ?? st?.stream?.format ?? st?.receiver?.format);
  const hasVideo = !!src.video || !!vflow;
  const levels = i.levels;
  const heard = () => i.played?.() ?? levels;
  const sound = snap?.flows.filter((f) => f.essence === 'audio') ?? [];
  // Une image ST 2110 sans son envoyé : pas d'essence audio, rien à montrer ni à signaler.
  const noAudio = hasVideo && sound.length > 0 && sound.every((f) => f.absent);
  const hasAudio = !noAudio && (src.audio.length > 0 || sound.length > 0);
  const d = st?.data;
  const hasData = !!d && (d.timecode != null || d.captions || d.afd != null || d.scte104 != null);
  const prefix = prefixOf(src, i.type);
  const hold = holds.get(src.key) ?? [];
  holds.set(src.key, hold);
  const loud = st?.audio?.loudness;
  sounds.set(id, {
    get levels() {
      return heard();
    },
    momentary: loud?.momentary ?? null, shortTerm: loud?.shortTerm ?? null, integrated: loud?.integrated ?? null, lra: loud?.lra ?? null, truePeak: loud?.truePeak ?? null, phase: st?.audio?.phase ?? null, programmes: st?.audio?.programmes ?? [] });
  const svcLive: SvcLive = {
    off: i.off,
    cut: st?.disconnected ? 'Not connected' : i.off ? 'Off' : undefined,
    session(now) {
      return new LiveSession(svc, now, () => sounds.get(id) ?? null);
    },
    meter(ch, t) {
      const lv = heard()[ch]?.peak;
      const level = lv == null || !Number.isFinite(lv) ? -Infinity : lv;
      const h = hold[ch];
      if (!h || level >= h.v || t - h.at > 2000) hold[ch] = { v: level, at: t };
      return { level, hold: hold[ch].v };
    },
    events(t) {
      return i.log.filter((e) => e.at <= t).map<LogEvent>((e) => ({ at: e.at, flow: e.flow, msg: e.msg, kind: e.kind, level: e.level }));
    },
    unrecoveredIn(e, t0, t1) {
      let n = 0;
      for (const f of snap?.flows ?? []) if (f.essence === e) output.get(f.id)?.each(t0, t1, (x) => (n += x.lost ?? 0));
      return n;
    },
    unrecoveredTotal(e, t) {
      const fl = (cur(t)?.flows ?? []).filter((f) => f.essence === e);
      if (!fl.length || fl.every((f) => lately(f.output) === null)) return null;
      return fl.reduce((a, f) => a + (lately(f.output) ?? 0), 0);
    },
    captions(_t, mode) {
      return st?.data?.cc?.[mode]?.map((l) => l.text) ?? null;
    },
    ccLog: (mode) => api<CcLive | null>('GET', `/api/analyze/captions?source=${encodeURIComponent(src.key)}&cc=${mode}`).catch(() => null),
    tone(e) {
      if (!st || st.starting || !st.health || st.health === 'idle') return 'none';
      const worst = gravityOf(st.alarms?.filter((a) => ESSENCE_CODES[e].includes(a.code)));
      const there = e === 'video' ? hasVideo : e === 'audio' ? hasAudio && !st.soundless : hasData;
      return worst === 'error' ? 'bad' : worst === 'warn' ? 'warn' : there ? 'ok' : 'none';
    },
    timecode() {
      return st?.data?.timecode ?? null;
    },
    data() {
      return st?.data ?? null;
    },
    lipsync() {
      return st?.lipsync?.detected && st.lipsync.offset != null ? st.lipsync.offset : null;
    },
    alarms(t) {
      return ranked(st?.alarms).map((a) => ({ at: t - a.s * 1000, tone: a.level === 'error' ? 'bad' : 'warn', source: src.label, msg: causeText(a) }));
    },
    ...essenceFeeds(i, snap),
  };
  const svc: Service = {
    id,
    key: keyOf(id),
    name: src.label,
    redundant,
    video: hasVideo
      ? {
          w: fmt ? Math.round((fmt.h * 16) / 9) : 1920,
          h: fmt?.h ?? 1080,
          scan: fmt?.scan ?? 'p',
          fps: fmt?.fps ?? 25,
          transfer: 'sdr',
          gamut: '709',
          scene: 0,
          cc: (['608', '708', 'op47'] as const).filter((c) => st?.data?.cc?.[c]),
          label: `${prefix} ${fmt ? `${fmt.h}${fmt.scan}${fmt.fps}` : '–'}`,
        }
      : undefined,
    audio: hasAudio ? { ch: levels.length, rate: 48000, layout: layoutOf(levels.length), level: 0, label: `${prefix} ${levels.length ? `${levels.length}ch ` : ''}48kHz` } : undefined,
    noAudio,
    anc: !!snap?.flows.some((f) => f.essence === 'anc' && !f.absent) || (src.kind === '2110' ? hasData : !!st?.data),
    // Hors ST 2110 : ce que l'analyse lit dans les données (comme l'ancien bandeau ANC).
    ancLabel: src.kind === '2110' ? undefined : [prefix, st?.data?.timecode ? 'TC' : null, st?.data?.captions ? 'CC' : null, st?.data?.afd != null ? 'AFD' : null, st?.data?.scte104 ? 'SCTE-104' : null].filter(Boolean).join(' · '),
    flows,
    live: svcLive,
  };
  return svc;
}

/** Ce que l'analyseur passif lit dans les paquets d'une source, aux formes de la maquette. */
function essenceFeeds(i: LiveInput, snap: Snap | null): Partial<SvcLive> {
  const pk = i.pk ?? null;
  const e = i.ess ?? null;
  const reason = pk && !pk.available ? pk.reason : null;
  const pairFor = (ess: Essence) => pairOf(pk, snap?.flows.find((f) => f.essence === ess && f.redundant)?.id ?? '');
  const ancFlow = e?.anc[0] ?? null;
  return {
    reason,
    pathDiffUs: (ess) => pathDiffUsOf(pairFor(ess)),
    firstOn: (ess) => firstOnOf(pairFor(ess)),
    anc(t) {
      if (!e || !ancFlow) return null;
      return ancTypesOf(ancFlow, t).map((x) => ({
        // Une cadence mesurée : par seconde (pas « event »).
        type: { ...x.type, perFrame: x.stat.rate ? 1 : 0 },
        stat: { ...x.stat, missing: null, tone: x.stat.rate === null ? 'none' : x.stat.checksum ? undefined : 'ok' },
        decoded: x.decoded,
        head: [
          ['C', x.row.c === 'C' ? '1' : '0'],
          ['Line_Number', String(x.row.line)],
          ['Horizontal_Offset', String(x.row.offset)],
          ['StreamNum', x.row.stream === null ? '–' : String(x.row.stream)],
          ['DID', `${hex2(x.row.did)}h`],
          ['SDID', `${hex2(x.row.sdid)}h`],
          ['Data_Count', String(x.row.udw.length)],
          ['Checksum_Word', x.row.checksumErrors ? `${x.row.checksumErrors} errors` : 'OK'],
        ],
      }));
    },
    srLive: () => (ancFlow ? srLiveOf(ancFlow) : null),
    ed2() {
      const d = ed2Of(e);
      if (!d) return null;
      const fps = d.info.fps ?? 25;
      return {
        metadataId: null,
        fps,
        pos: [d.info.pos[0], d.info.pos[1]],
        config: d.info.config,
        objects: [],
        presentations: [],
        subs: [0, 1].map((k) => {
          const p = d.substreams[k];
          return { pos: p?.positionUs ?? null, count: null, crc: null };
        }),
      };
    },
    adm() {
      const a = admOf(e);
      return a ? { ...a, items: sadmItems(e) } : null;
    },
    xs: () => (e ? xsSourcesOf(e) : null),
    canvas: {
      load: () => loadLayouts(),
      save: (layouts, active) => saveLayouts(layouts as Layout[], active),
    },
    widgets: { moduleUrl: moduleUrl(), services: (i.widgets ?? []).map((w) => ({ key: w.key, label: w.label })) },
  };
}
const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, '0');

const secondsOf = (l: [number, number | null][] | undefined) => new Map((l ?? []).map(([at, v]) => [Math.floor(at / 1000), v]));

/** Le PTP mesuré par le Core, vu comme celui de la maquette (une seule horloge : l'interface
 *  Primary ; ce que le Core ne donne pas reste « – »). */
export function livePtp(snap: Snap | null, snaps: Snap[], nb: NeighborsSnap | null = null): PtpFeed {
  const withPtp = snaps.filter((s) => s.ptp && s.at !== null);
  const ptpAt = (t: number) => (lastAt(withPtp, t + 1000) ?? snap)?.ptp ?? null;
  const points = { offsetSeries: secondsOf(snap?.ptp?.offsetSeries), pathDelaySeries: secondsOf(snap?.ptp?.pathDelaySeries) };
  const series = (key: 'offsetSeries' | 'pathDelaySeries', last: 'offsetNs' | 'pathDelayNs') => (role: Role, t: number) => {
    if (role !== 'Primary') return null;
    const p = ptpAt(t);
    if (!p?.locked) return null;
    const s = Math.floor(t / 1000);
    const hit = points[key].get(s);
    if (hit !== undefined) return hit;
    return t > (snap?.at ?? 0) - 1500 ? (p[last] ?? null) : null;
  };
  const gms = new Map<string, Gm>();
  const gmOf = (id: string): Gm => gms.get(id) ?? (gms.set(id, { id, vendor: '–', accuracy: '–', p1: 0 }), gms.get(id)!);
  const IF: PtpIface[] = [
    { role: 'Primary', name: '–', bc: '–', bcVendor: '–', delayNs: 0 },
    { role: 'Secondary', name: '–', bc: '–', bcVendor: '–', delayNs: 0 },
  ];
  const gm = snap?.ptp?.grandmaster;
  return {
    status(t): PtpStatus {
      const p = ptpAt(t);
      const state = !p ? '–' : p.locked ? 'Follow' : p.running ? 'Locking' : 'Free run';
      const follow: Role | null = p?.locked ? 'Primary' : null;
      return {
        state: state as PtpStatus['state'],
        tone: !p ? undefined : p.locked ? 'ok' : p.running ? 'warn' : 'bad',
        follow,
        gm: p?.grandmaster && p.locked ? gmOf(p.grandmaster) : null,
        available: { Primary: !!p?.locked, Secondary: false },
        since: NaN,
        lastChange: NaN,
        portState: p?.portState ?? null,
      };
    },
    offsetNs: series('offsetSeries', 'offsetNs'),
    delayNs: series('pathDelaySeries', 'pathDelayNs'),
    events: () => [],
    ifaces: IF,
    get gms() {
      return [gmOf(gm ?? '–')];
    },
    domain: snap?.ptp?.domain ?? null,
    neighbors: nb?.available ? neighborsOf(nb) : null,
    reason: nb && !nb.available ? (nb.reason ?? null) : null,
  };
}

function neighborsOf(nb: NeighborsSnap): Neighbor[] {
  const rows = neighborRows(nb);
  return rows.map((r, k) => {
    const c = nb.clocks[k];
    return { ...r, stepsRemoved: c.stepsRemoved, utcOffset: c.utcOffset, announceLog: c.announceLogInterval, syncLog: c.syncLogInterval };
  });
}

/** Les essences d'une source réelle (l'ordre de la maquette). */
export const essencesOf = (svc: Service): Essence[] => (['video', 'audio', 'anc'] as Essence[]).filter((e) => svc.flows.some((f) => f.essence === e));
