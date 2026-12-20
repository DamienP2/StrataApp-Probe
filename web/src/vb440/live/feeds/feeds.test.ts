// Les adaptateurs LIVE → formes de la DEMO (sur des réponses de l'analyseur passif).
import { describe, expect, it, vi } from 'vitest';
import type { LegMeas, PairMeas } from './packets';
import type { EssencesSnap } from './essences';
import type { NeighborsSnap } from './ptp';

vi.stubGlobal('location', { search: '' });
const { compliance, cmaxPeakAt, firstOnOf, pathDiffUsOf, pfRowAt, pfScaleOf, timing21Of, troMsAt } = await import('./packets');
const { admOf, ancTypesOf, ed2Of, srLiveOf, xsSourcesOf } = await import('./essences');
const { neighborRows } = await import('./ptp');

const stats = (v: number | null) => ({ last: v, avg: v, min: v, max: v, n: v === null ? 0 : 1 });
const leg = (o: Partial<LegMeas> = {}): LegMeas => ({
  flow: 'cam1',
  name: 'CAM 1',
  path: 'Primary',
  address: '239.0.0.1:5004',
  essence: 'video',
  standard: '2110-20',
  state: 'ok',
  reason: null,
  packets: 1000,
  bytes: 1_200_000,
  lastAt: 10_900,
  seen: true,
  ttl: 64,
  dscp: 34,
  srcIp: '10.0.0.1',
  srcPort: 5004,
  srcMac: '00:90:f9:01:02:03',
  ssrc: 7,
  pt: 96,
  seq: { lost: 0, late: 0, duplicates: 0, ssrcChanges: 0 },
  pps: 216000,
  iat: stats(4.6),
  iatSeries: [],
  iatCandles: [],
  iatHistogram: { edgesUs: [], counts: [] },
  st2110_21: {
    applicable: true,
    absolute: false,
    troDefaultMs: 0.764,
    last: { verdict: { compliant: 'N', gapped: true, cmaxPeak: 2, vrxPeak: 3, narrow: { cmax: 5, vrxFull: 8 }, wide: { cmax: 16, vrxFull: 720 }, underflow: false }, troMs: null, rtpOffsetUs: null, latencyMs: null },
    series: [[10_000, 2, 3, null, null, null]],
  },
  sampled: false,
  cloud: { nominalUs: 4.63, rowMs: 100, rows: [{ t: 10_000, samples: [0.7, 1.8], lost: 1, cut: false }], modes: [0.7, 1.8] },
  ...o,
});

describe('LIVE feeds', () => {
  it('ST 2110-21 and Packet Flow in the DEMO shapes', () => {
    const l = leg();
    expect(timing21Of(l)).toEqual({ type: 'N', cmax: 5, vrxFull: 8, troDefault: 0.764 });
    expect(cmaxPeakAt(l, 10_500)).toBe(2);
    expect(troMsAt(l, 10_500)).toBeNull();
    expect(compliance(l)).toBe('N');
    expect(compliance(leg({ st2110_21: { applicable: true } }))).toBeNull();
    const r = pfRowAt(l, 10_050)!;
    expect(Array.from(r.samples).map((x) => Math.round(x * 10) / 10)).toEqual([0.7, 1.8]);
    expect(r.lost).toBe(1);
    expect(pfScaleOf(l)!.max).toBeCloseTo(16.668);
    const p: PairMeas = { flow: 'cam1', pathDiffUs: stats(1.5), series: [], firstOn: { Primary: 10, Secondary: 90 }, matched: 100 };
    expect(pathDiffUsOf(p)).toBe(1.5);
    expect(firstOnOf(p)).toEqual({ Primary: 10, Secondary: 90 });
    expect(pathDiffUsOf(null)).toBeNull();
  });

  it('ANC, SR Live raw, Dolby E, S-ADM, JPEG XS', () => {
    const w = { flow: 'f', name: 'F', path: 'Primary' as const, address: 'a', lastAt: 1 };
    const e: EssencesSnap = {
      provenance: 'LIVE',
      source: 's',
      at: 1,
      now: 2,
      anc: [
        {
          ...w,
          packets: 2,
          malformed: 0,
          lost: 0,
          types: [{ did: 0x60, sdid: 0x60, line: 9, c: 'Y', offset: 0, stream: null, decoder: 'atc', family: 'timecode', name: 'Timecode (ATC)', result: 'ok', diagnostic: 'ok', decoded: { timecode: '10:20:30:12' }, count: 2, ratePerS: 2, checksumErrors: 0, parityErrors: 0, firstAt: 0, lastAt: 1, udw: [] }],
          unpublished: [{ did: 0x51, sdid: 0x51, line: 12, c: 'Y', offset: 0, stream: null, decoder: null, family: null, name: null, result: 'unknown', diagnostic: 'format_not_published', decoded: {}, count: 1, ratePerS: 1, checksumErrors: 0, parityErrors: 0, firstAt: 0, lastAt: 1, udw: [1, 2] }],
        },
      ],
      audio: [
        {
          ...w,
          format: 'AM824',
          channels: 4,
          packetSamples: 48,
          pairs: [
            { pair: [1, 2], standard: 'ST 337', dataType: 28, name: 'Dolby E', wordLength: 20, stream: 0, bursts: 3, periodSamples: 1920, burstRate: 25, errorFlags: 0, syncErrors: 0, truncated: 0, positionUs: 2000, positionLines: 56.25, lastAt: 1, dolbyE: { keyPresent: false, programConfig: 0, programConfigName: '5.1+2', channels: 8, programs: 2, frameRate: '25', originalFrameRate: '25', channelSizes: [] }, dolbyEError: null, crc: null, sadm: null },
          ],
          misalignment: null,
          sadm: { root: 'frame', frame: null, programmes: [{ id: 'APR_1', name: 'P1', language: 'nor', contents: [], objects: ['AO_2'] }], contents: [], objects: [{ id: 'AO_1', name: 'Bed', packs: ['AP_00010003'], config: '5.1 (0+5+0)', type: 'DirectSpeakers', tracks: [1, 2, 3, 4, 5, 6], gain: null, position: null, language: null, dialogue: null }, { id: 'AO_2', name: 'Obj', packs: [], config: null, type: 'Objects', tracks: [7], gain: 0.5, position: { X: 0.5, Y: 1, Z: 0 }, language: 'nor', dialogue: 'Dialogue' }], items: [] },
          sadmContainer: { compressed: true, header: '00', sizeBytes: 2048, standard: 'ST 2116' },
        },
      ],
      fast: [],
      jxs: [{ ...w, transport: 'TR-08', payloadHeader: { t: 1, k: 0, l: 1, i: 0, f: 3, sep: 0, p: 0, packetization: 'codestream', transmission: 'sequential', scan: 'progressive' }, frames: 3, packets: 9, packetsPerFrame: 3, frameCounterErrors: 0, packetCounterErrors: 1, codestream: { profile: 'Main 422.10', ppih: '0x3540', level: '0x20', sublevel: '0x80', width: 1920, height: 1080, bitDepth: 10, sampling: '4:2:2' } }],
      dolbyAudio: { decoded: false, reason: 'licence' },
    };
    const a = ancTypesOf(e.anc[0], 2);
    expect(a[0].type.did).toBe(0x60);
    expect(a[0].decoded.rows).toEqual([['timecode', '10:20:30:12']]);
    const sr = srLiveOf(e.anc[0])!;
    expect(sr.flat()[0].rows.find((r) => r.label === 'UDW')!.value).toBe('01 02');
    expect(sr.flat()[0].rows[0].value).toBe('Format not published');
    const d = ed2Of(e)!;
    expect(d.info.config).toBe('5.1+2 (8 ch)');
    expect(d.info.fps).toBe(25);
    expect(d.audio.decoded).toBe(false);
    const adm = admOf(e)!;
    expect(adm.bed.chans).toBe('Ch 1–6');
    expect(adm.objects[0]).toMatchObject({ id: 'AO_2', ch: 7, x: 0.5, kind: 'Objects' });
    expect(adm.presentations[0].objects).toEqual(['AO_2']);
    const xs = xsSourcesOf(e);
    expect(xs[0].transport).toBe('TR-08');
    expect(xs[0].nodes[1].groups[0].rows[0].v).toBe('Main 422.10 (0x3540)');
  });

  it('PTP neighbours as table rows', () => {
    const s: NeighborsSnap = {
      provenance: 'LIVE',
      at: 1,
      available: true,
      clocks: [
        { domain: 127, clockIdentity: 'a', port: 1, vendor: 'Arista Networks', interface: 'ens2f0', srcIp: 'x', grandmaster: 'g', gmVendor: null, priority1: 128, priority2: 128, clockClass: 6, accuracy: 33, accuracyText: '100 ns', variance: 1, stepsRemoved: 1, timeSource: 32, timeSourceText: 'GPS', utcOffset: 37, role: 'Boundary', state: 'best', announceLogInterval: -2, syncLogInterval: -3, twoStep: true, announces: 4, syncs: 8, announceAgeMs: 10, syncAgeMs: 5, timeDeltaNs: null },
      ],
    };
    const r = neighborRows(s)[0];
    expect(r).toMatchObject({ preference: 1, best: true, up: true, timeSource: 'GPS (32)', accuracy: '±\u202f100 ns (33)', network: 'ens2f0' });
  });
});
