// Une source réelle (LIVE, REPLAY) vue comme un service de la maquette : ses flux (un par flux et
// par chemin) portent les mesures du Core, le service porte le son, le journal, les alarmes,
// les sous-titres et le timecode de Probe, et le PTP mesuré remplace le scénario DEMO. Les vues
// de la maquette (vb440) les lisent telles quelles : mêmes composants, mêmes cases ; ce que la
// mesure ne donne pas reste « – ».
import { causeText, ranked } from '../../probe/health';
import type { Source, State } from '../../probe/parts';
import { fmtBps, fmtDur, fmtPps, type Essence, type Flow, type FlowLive, type LogEvent, type Measure, type Role, type Service, type SvcLive } from '../demo';
import type { Gm, PtpFeed, PtpIface, PtpStatus } from '../demo-net';
import { keyOf } from '../sim';
import type { FlowMeas, PathMeas, Snap } from './feed';
import type { LogLine } from './log';
import { LiveSession, type LiveSound } from './session';

/** Le son mesuré par Probe, par service (la session de mesure le relit à chaque image). */
const sounds = new Map<string, LiveSound>();

const NB = '\u202f';
const NOT_REPORTED = 'Not reported by the Core';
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

const parseFormat = (f: string | null | undefined) => {
  const m = /^(\d+)([ip])([\d.]+)/.exec(f ?? '');
  return m ? { h: Number(m[1]), scan: m[2] as 'p' | 'i', fps: Number(m[3]) } : null;
};
const layoutOf = (ch: number) => (ch === 2 ? '2.0' : ch === 6 ? '5.1' : ch === 8 ? '7.1' : ch === 16 ? '2 × 7.1' : ch ? `${ch}ch` : '–');
const prefixOf = (src: Source) => (src.kind === '2110' ? 'IP' : src.kind === 'stream' ? 'TS' : src.kind.toUpperCase());

/** Les crêtes tenues 2 s, par source et par canal (les vumètres du moniteur). */
const holds = new Map<string, { v: number; at: number }[]>();

export interface LiveInput {
  src: Source;
  snap: Snap | null;
  snaps: Snap[];
  st: State | null;
  log: LogLine[];
  levels: { peak: number; rms?: number }[];
  /** L'heure des mesures (serveur, ou position de lecture). */
  now: number;
}

function measuresOf(f: FlowMeas, p: PathMeas, snap: Snap): Measure[] {
  const nm = snap.notMeasured ?? {};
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
    { label: 'Errors', value: p.lost.total === null ? null : String(p.lost.total) },
    { label: 'Packet loss', value: p.lost.total === null ? null : String(p.lost.total) },
    { label: 'Malformed headers', value: null, title: nm.malformed ?? NOT_REPORTED },
    { label: 'Queue overflows', value: null, title: nm.overflows ?? NOT_REPORTED },
    { label: 'FEC status', value: null, title: nm.fec ?? NOT_REPORTED },
    { label: 'IP source', value: null, title: nm.srcIp },
    { label: 'MAC source', value: null, title: nm.mac },
    { label: 'IP TTL', value: null, title: nm.ttl },
    { label: 'Avg IAT', value: null, title: nm.iat },
    { label: 'Min IAT', value: null, title: nm.iat },
    { label: 'Max IAT', value: null, title: nm.iat },
    { label: 'IP DSCP', value: null, title: nm.dscp },
    { label: 'Avg bitrate', value: bps(p.mbps.avg), title: win },
    { label: 'Min bitrate', value: bps(p.mbps.min), title: win },
    { label: 'Max bitrate', value: bps(p.mbps.max), title: win },
    { label: 'Avg packet rate', value: p.pps.avg === null ? null : fmtPps(p.pps.avg), title: win },
    { label: 'Avg delay', value: ms(f.delayUs.avg), title: delayTitle },
    { label: 'Min delay', value: ms(f.delayUs.min), title: delayTitle },
    { label: 'Max delay', value: ms(f.delayUs.max), title: delayTitle },
    { label: 'RTP payload type', value: null, title: nm.pt ?? NOT_REPORTED },
  ];
}

/** Le service de la maquette qui porte une source réelle. */
export function liveService(i: LiveInput): Service {
  const { src, snap, st } = i;
  const id = `live:${src.key}`;
  const snaps = [...i.snaps];
  if (snap?.at != null && !snaps.some((s) => s.at === snap.at)) snaps.push(snap);
  const cur = (t: number): Snap | null => {
    let best: Snap | null = null;
    for (const s of snaps) if (s.at !== null && s.at <= t + 1000 && (!best || (s.at as number) > (best.at as number))) best = s;
    return best ?? snap;
  };
  // Les séries par chemin et la sortie reconstruite par flux.
  const paths = new Map<string, Series>();
  const output = new Map<string, Series>();
  for (const s of snaps) {
    if (s.at === null) continue;
    for (const f of s.flows) {
      const o = output.get(f.id) ?? new Series();
      o.add({ at: s.at, packets: null, lost: f.output.interval, down: false });
      output.set(f.id, o);
      for (const p of f.paths) {
        const k = `${f.id}/${p.role}`;
        const ser = paths.get(k) ?? new Series();
        ser.add({ at: s.at, packets: p.packets.interval, lost: p.lost.interval, down: p.state === 'down' });
        paths.set(k, ser);
      }
    }
  }
  const flows: Flow[] = [];
  for (const f of snap?.flows ?? []) {
    for (const p of f.paths) {
      const fid = `${f.id}/${p.role}`;
      const ser = paths.get(fid) ?? new Series();
      const pathOf = (t: number) => cur(t)?.flows.find((x) => x.id === f.id)?.paths.find((x) => x.role === p.role) ?? null;
      const flowOf = (t: number) => cur(t)?.flows.find((x) => x.id === f.id) ?? null;
      const [ip, port] = (p.address ?? '').split(/:(?=\d+$)/);
      const pps = p.pps.avg ?? p.pps.last ?? (f.essence === 'video' ? 100_000 : 1000);
      const live: FlowLive = {
        lostIn(t0, t1) {
          let n = 0;
          ser.each(t0, t1, (x) => (n += x.lost ?? 0));
          return n;
        },
        cutAt(t) {
          const x = ser.at(t);
          return !!x && (x.down || x.packets === 0);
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
          return s && ff && pp ? measuresOf(ff, pp, s) : measuresOf(f, p, snap!);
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
          const v = ff.delaySeries?.find(([at]) => Math.floor(at / 1000) === s)?.[1];
          return v == null ? null : v / 1000;
        },
        lostTotal(t) {
          return pathOf(t)?.lost.total ?? null;
        },
      };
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
        src: '–',
        mac: '–',
        ttl: 0,
        dscp: 0,
        pt: 0,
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
  const fmt = parseFormat(vflow?.rate?.format ?? vflow?.format ?? st?.format);
  const hasVideo = !!src.video || !!vflow;
  const levels = i.levels;
  const hasAudio = src.audio.length > 0 || !!snap?.flows.some((f) => f.essence === 'audio');
  const prefix = prefixOf(src);
  const hold = holds.get(src.key) ?? [];
  holds.set(src.key, hold);
  const loud = st?.audio?.loudness;
  sounds.set(id, { levels, momentary: loud?.momentary ?? null, shortTerm: loud?.shortTerm ?? null, integrated: loud?.integrated ?? null, lra: loud?.lra ?? null, truePeak: loud?.truePeak ?? null, phase: st?.audio?.phase ?? null });
  const svcLive: SvcLive = {
    session(now) {
      return new LiveSession(svc, now, () => sounds.get(id) ?? null);
    },
    meter(ch, t) {
      const lv = levels[ch]?.peak;
      const level = lv == null || !Number.isFinite(lv) ? -Infinity : lv;
      const h = hold[ch];
      if (!h || level >= h.v || t - h.at > 2000) hold[ch] = { v: level, at: t };
      return { level, hold: hold[ch].v };
    },
    events(t) {
      return i.log.filter((e) => e.at <= t).map<LogEvent>((e) => ({ at: e.at, flow: e.flow, msg: e.msg, kind: e.kind }));
    },
    unrecoveredIn(e, t0, t1) {
      let n = 0;
      for (const f of snap?.flows ?? []) if (f.essence === e) output.get(f.id)?.each(t0, t1, (x) => (n += x.lost ?? 0));
      return n;
    },
    unrecoveredTotal(e, t) {
      const fl = (cur(t)?.flows ?? []).filter((f) => f.essence === e);
      if (!fl.length || fl.every((f) => f.output.total === null)) return null;
      return fl.reduce((a, f) => a + (f.output.total ?? 0), 0);
    },
    captions() {
      return st?.data?.captions ? (st.data.ccText ?? []).slice(-2) : null;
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
          cc: st?.data?.captions ? ['608'] : [],
          label: `${prefix} ${fmt ? `${fmt.h}${fmt.scan}${fmt.fps}` : '–'}`,
        }
      : undefined,
    audio: hasAudio ? { ch: levels.length, rate: 48000, layout: layoutOf(levels.length), level: 0, label: `${prefix} ${levels.length ? `${levels.length}ch ` : ''}48kHz` } : undefined,
    anc: !!snap?.flows.some((f) => f.essence === 'anc') || !!st?.data,
    flows,
    live: svcLive,
  };
  return svc;
}

/** Le PTP mesuré par le Core, vu comme celui de la maquette (une seule horloge : l'interface
 *  Primary ; ce que le Core ne donne pas reste « – »). */
export function livePtp(snap: Snap | null, snaps: Snap[]): PtpFeed {
  const ptpAt = (t: number) => {
    let best: Snap | null = null;
    for (const s of snaps) if (s.ptp && s.at !== null && s.at <= t + 1000 && (!best || (s.at as number) > (best.at as number))) best = s;
    return (best ?? snap)?.ptp ?? null;
  };
  const series = (key: 'offsetSeries' | 'pathDelaySeries', last: 'offsetNs' | 'pathDelayNs') => (role: Role, t: number) => {
    if (role !== 'Primary') return null;
    const p = ptpAt(t);
    if (!p?.locked) return null;
    const s = Math.floor(t / 1000);
    const hit = (snap?.ptp?.[key] ?? []).find(([at]) => Math.floor(at / 1000) === s);
    if (hit) return hit[1];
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
  };
}

/** Les essences d'une source réelle (l'ordre de la maquette). */
export const essencesOf = (svc: Service): Essence[] => (['video', 'audio', 'anc'] as Essence[]).filter((e) => svc.flows.some((f) => f.essence === e));
