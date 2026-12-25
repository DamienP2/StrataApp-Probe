// L'état d'une source tel que l'interface le montre : la règle est celle du serveur
// (analyze/health.rs), l'interface ne fait que la lire. Et les courbes au bout desquelles les
// mesures s'ajoutent.
import { describe, expect, it, vi } from 'vitest';
import type { Counter, FlowMeas, Snap } from './feed';
import type { PacketsSnap } from './feeds/packets';
import type { Source, State } from '../../probe/parts';

vi.stubGlobal('location', { search: '', href: 'http://localhost/' });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
const { liveService } = await import('./model');
const { cutAt, essenceTone, flowTone, logTone, measures, videoCut } = await import('../demo');
const { pathState, protection } = await import('../demo-net');
const { toneOf } = await import('../../probe/health');
const { lostOf } = await import('../../probe/parts');
const { PacketStore, legOf, indexOf } = await import('./feeds/packets');
const { StableScale } = await import('../scroll');

const src: Source = { key: '2110in/cam1', label: 'CAM 1', kind: '2110', way: 'in', video: 'v', audio: [] };
const stats = { last: 1000, avg: 1000, min: 1000, max: 1000, n: 1 };
const c = (interval: number, recent = interval, total = recent): Counter => ({ interval, recent, total });
const T = 1_000_000_000;
/** Une seconde de mesures : les pertes de chaque réseau et de la sortie. */
const snap = (at: number, red: Counter, blue: Counter | null, out: Counter): Snap => ({
  provenance: 'LIVE',
  source: src.key,
  at,
  ptp: null,
  flows: [
    {
      id: 'cam1', name: 'CAM 1', essence: 'video', standard: '2110-20', format: null, state: 'running', redundant: !!blue, signal: true, signalSince: T - 60_000,
      paths: ([['Primary', red], ['Secondary', blue]] as const).flatMap(([role, lost]) => (lost ? [{ role, address: '239.0.0.1:5004', state: 'ok' as const, packets: c(1000), lost, mbps: stats, pps: stats }] : [])),
      output: out, wrongSsrc: c(0), wrongPt: c(0), duplicates: c(0), delayUs: stats, delayValid: true, rate: null,
    } as FlowMeas,
  ],
});
const service = (s: Snap, st: State | null = null) => liveService({ src, snap: s, snaps: [s], st, log: [], levels: [], now: T });

describe('health of a source', () => {
  it('says a sound never sent is no essence, not a lost signal', () => {
    const s = snap(T, c(0), null, c(0));
    const audio = { ...s.flows[0], id: 'a1', essence: 'audio' as const, state: 'idle', signal: false, absent: true };
    const v = service({ ...s, flows: [...s.flows, audio] });
    expect([v.noAudio, v.audio, v.flows.length]).toEqual([true, undefined, 1]);
    const lost = service({ ...s, flows: [...s.flows, { ...audio, absent: false }] });
    expect([lost.noAudio, !!lost.audio, lost.flows.length]).toEqual([false, true, 2]);
  });

  it('gives a source without IP flows its lights from what Probe measures', () => {
    const ndi = { ...src, key: 'ndi/a', kind: 'ndi', audio: ['a'] } as Source;
    const tones = (st: State | null) => {
      const v = liveService({ src: ndi, snap: null, snaps: [], st, log: [], levels: [], now: T });
      return (['video', 'audio', 'anc'] as const).map((e) => essenceTone(v, e, 'Auto', T));
    };
    const data = { timecode: null, captions: false } as unknown as State['data'];
    expect(tones(null)).toEqual(['none', 'none', 'none']);
    expect(tones({ health: 'ok', alarms: [], data } as State)).toEqual(['ok', 'ok', 'none']);
    const bad = { health: 'error', data, alarms: [{ code: 'noSound', level: 'error', s: 1, args: {} }] } as State;
    expect(tones(bad)).toEqual(['ok', 'bad', 'none']);
  });

  it('reads the verdict of the server', () => {
    expect([toneOf('ok'), toneOf('idle'), toneOf(undefined), toneOf('warn'), toneOf('error')]).toEqual(['ok', 'ok', 'ok', 'warn', 'error']);
  });

  it('keeps what a flow carries out of the alarms', () => {
    const info = ['black', 'frozen', 'silence', 'gamut', 'clip', 'loudness', 'lipsync', 'ptpUnlocked'].map((code) => ({ code, level: 'info' as const, s: 3, args: {} }));
    const s = snap(T, c(0), c(0), c(0));
    expect(service(s, { alarms: info, health: 'ok' }).live!.alarms(T)).toEqual([]);
    expect(service(s, { alarms: [...info, { code: 'missing', level: 'error', s: 2, args: { n: 4 } }], health: 'error' }).live!.alarms(T)).toHaveLength(1);
    expect(logTone({ at: 1, flow: '', msg: '', kind: 'BLACK', level: 'info' }, 'bad')).toBe('');
    expect(logTone({ at: 1, flow: '', msg: '', kind: 'PACKET_LOSS' }, 'bad')).toBe('bad');
  });

  it('a second the Core has not counted yet is no cut', () => {
    const at = (state: 'ok' | 'down') => {
      const s = snap(T, c(0), null, c(0));
      Object.assign(s.flows[0].paths[0], { state, packets: c(0, 5000) });
      const v = service(s);
      const f = v.flows[0];
      return [cutAt(f, T), videoCut(v, 'Primary', T), pathState(f, T), essenceTone(v, 'video', 'Primary', T), flowTone(v, f, T, 90_000)];
    };
    expect(at('ok')).toEqual([false, false, 'OK', 'ok', 'ok']);
    expect(at('down')).toEqual([true, true, 'No signal', 'bad', 'bad']);
  });

  it('shows no light for an input switched off in the Core, even with packets on the network', () => {
    const at = (off: boolean) => essenceTone(liveService({ src, snap: snap(T, c(0), null, c(0)), snaps: [], st: null, log: [], levels: [], now: T, off }), 'video', 'Primary', T);
    expect([at(false), at(true)]).toEqual(['ok', 'none']);
  });

  it('tells an input switched off from one NMOS disconnected', () => {
    const cut = (off: boolean, st: State | null) => liveService({ src, snap: snap(T, c(0), null, c(0)), snaps: [], st, log: [], levels: [], now: T, off }).live!.cut;
    const gone = { disconnected: true, alarms: [] } as unknown as State;
    expect([cut(false, null), cut(true, null), cut(true, gone)]).toEqual([undefined, 'Off', 'Not connected']);
  });

  it('a loss made up by the other network is a warning, a real one an error', () => {
    const tone = (s: Snap, st?: State) => {
      const v = service(s, st);
      return v.flows.map((f) => flowTone(v, f, T + 500, 90_000));
    };
    expect(tone(snap(T, c(0), c(0), c(0)))).toEqual(['ok', 'ok']);
    expect(tone(snap(T, c(0), c(7), c(0)))).toEqual(['ok', 'warn']);
    expect(tone(snap(T, c(5), c(7), c(5)))).toEqual(['bad', 'bad']);
    expect(tone(snap(T, c(5), null, c(5)))).toEqual(['bad']);
    // Remis à zéro après la perte : plus rien.
    expect(tone(snap(T, c(5), null, c(5)), { zeroed: T + 100 })).toEqual(['ok']);
  });

  it('shows recent losses first, the total beside', () => {
    const v = service(snap(T, c(0, 0, 0), c(0, 0, 12), c(0, 0, 3)));
    const m = measures(v.flows[1], T).find((x) => x.label === 'Packet loss')!;
    expect([m.value, m.dim]).toEqual(['0', '/ 12']);
    const p = protection(v, 'video', T);
    expect([p.recoverable.Secondary, p.unrecoverable]).toEqual([0, 0]);
  });

  it('packets out of order are not lost', () => {
    const io = { state: 'running', frames: 1, packets: 1, lost: 40, unrecovered: 0, legs: [{ packets: 1, lost: 40 }], recent: { lost: 40, unrecovered: 0, legs: [40] } };
    expect(lostOf(io)).toBe(0);
    expect(lostOf({ ...io, recent: { ...io.recent, unrecovered: 2 } })).toBe(2);
  });
});

describe('scrolling curves', () => {
  it('adds the new measures at the end, keeps what was drawn', () => {
    const read = (at: number, t: number) =>
      ({
        provenance: 'LIVE', source: 's', at, available: true, pairs: [],
        legs: [{ flow: 'v', path: 'Primary', address: 'a', pps: 1000, iatCandles: [[t, 1, 2, 3, 4, 5]], iatSeries: [], st2110_21: {}, cloud: { nominalUs: 5, rowMs: 100, modes: [1], rows: [{ t, samples: [1], lost: 0, cut: false }] } }],
      }) as unknown as PacketsSnap;
    const st = new PacketStore('s');
    expect(st.query('v')).not.toContain('since');
    const a = read(1000, 800);
    st.take(a, 'v');
    expect(st.query('v')).toContain('since=1000');
    // Un autre nuage : tout est relu.
    expect(st.query('w')).not.toContain('since');
    const first = indexOf(legOf(a, 'v', 'Primary')!).rows.get(800);
    const b = read(1100, 900);
    st.take(b, 'v');
    const ix = indexOf(legOf(b, 'v', 'Primary')!);
    expect([...ix.rows.keys()]).toEqual([800, 900]);
    expect(ix.rows.get(800)).toBe(first);
    // Une seconde jamais mesurée reste un trou.
    expect(ix.candles.get(500)).toBeUndefined();
  });

  it('vertical scale: grows at once, shrinks late', () => {
    const s = new StableScale();
    const fit = (now: number, hi: number) => s.fit(now, 'k', { lo: 0, hi, st: 1 }).hi;
    expect(fit(0, 10)).toBe(10);
    expect(fit(100, 40)).toBe(40);
    expect(fit(200, 10)).toBe(40);
    expect(fit(9_000, 10)).toBe(40);
    expect(fit(10_300, 10)).toBe(10);
  });
});
