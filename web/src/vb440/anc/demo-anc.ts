// Les données auxiliaires de la DEMO (ST 2110-40 / ST 291) : les paquets portés par chaque service
// (DID / SDID, ligne, canal C / Y), leur cadence, leurs compteurs et leur décodage, tirés de
// l'horloge simulée, du format du service et des incidents (une perte non rattrapée sur le flux
// ANC compte des paquets manquants). Sony SR Live : les réglages de la caméra.
import { cutAt, incidentsUntil, signalSince, type Service } from '../demo';
import { T0, clock, h32, sim, tcOf } from '../sim';

export interface AncType {
  id: string;
  did: number;
  sdid: number;
  name: string;
  std: string;
  /** La ligne (null : inconnue, LIVE). */
  line: number | null;
  /** Canal de luminance (Y) ou de chrominance (C) ; « – » : inconnu (LIVE). */
  c: 'Y' | 'C' | '–';
  /** Paquets par image ; 0 : par événement. */
  perFrame: number;
}

/** Les paquets que Probe lit dans une source réelle : toujours les mêmes lignes, « – » sans donnée. */
const LIVE_TYPES: AncType[] = [
  { id: 'atc', did: 0x60, sdid: 0x60, name: 'Timecode (ATC_LTC)', std: 'ST 12-2', line: null, c: '–', perFrame: 1 },
  { id: 'cdp', did: 0x61, sdid: 0x01, name: 'CEA-708 (CDP)', std: 'ST 334-2', line: null, c: '–', perFrame: 1 },
  { id: 'afd', did: 0x41, sdid: 0x05, name: 'AFD and Bar Data', std: 'ST 2016-3', line: null, c: '–', perFrame: 1 },
  { id: 'scte', did: 0x41, sdid: 0x07, name: 'SCTE-104', std: 'ST 2010', line: null, c: '–', perFrame: 0 },
];
/** Ce que Probe a lu pour un paquet (LIVE), null : rien. */
function liveValue(svc: Service, id: string): [string, string][] | null {
  const d = svc.live?.data();
  if (!d) return null;
  if (id === 'atc') return d.timecode ? [['Timecode', d.timecode]] : null;
  if (id === 'cdp') return d.captions ? [['cc_data', (d.ccText ?? []).slice(-1)[0] ?? '…']] : null;
  if (id === 'afd') return d.afd != null ? [['AFD', d.afd.toString(2).padStart(4, '0')]] : null;
  if (id === 'scte') return d.scte104 ? [['Message', d.scte104]] : null;
  return null;
}

/** Les paquets lus par l'analyseur passif (LIVE), null : pas de mesure. */
const measured = (svc: Service, t = sim.now()) => svc.live?.anc?.(t) ?? null;

export function ancTypes(svc: Service): AncType[] {
  if (svc.live) return measured(svc)?.map((x) => x.type) ?? (svc.video || svc.anc ? LIVE_TYPES : []);
  const v = svc.video;
  if (!svc.anc || !v) return [];
  const out: AncType[] = [
    { id: 'atc', did: 0x60, sdid: 0x60, name: 'Timecode (ATC_LTC)', std: 'ST 12-2', line: 10, c: 'Y', perFrame: 1 },
    { id: 'vpid', did: 0x41, sdid: 0x01, name: 'Payload ID', std: 'ST 352', line: 10, c: 'Y', perFrame: 1 },
    { id: 'afd', did: 0x41, sdid: 0x05, name: 'AFD and Bar Data', std: 'ST 2016-3', line: 11, c: 'Y', perFrame: 1 },
  ];
  if (v.cc.includes('708')) out.push({ id: 'cdp', did: 0x61, sdid: 0x01, name: 'CEA-708 (CDP)', std: 'ST 334-2', line: 11, c: 'Y', perFrame: 1 });
  if (v.cc.includes('608')) out.push({ id: 'cc608', did: 0x61, sdid: 0x02, name: 'CEA-608', std: 'ST 334-1', line: 11, c: 'Y', perFrame: 1 });
  if (v.cc.includes('op47')) out.push({ id: 'op47', did: 0x43, sdid: 0x02, name: 'OP-47 Teletext (SDP)', std: 'RDD 8', line: 12, c: 'Y', perFrame: 1 });
  if (v.transfer !== 'sdr') out.push({ id: 'hdr', did: 0x41, sdid: 0x0c, name: 'HDR/WCG metadata', std: 'ST 2108-1', line: 12, c: 'Y', perFrame: 1 });
  if (svc.id === 'mcr') out.push({ id: 'scte', did: 0x41, sdid: 0x07, name: 'SCTE-104', std: 'ST 2010', line: 13, c: 'Y', perFrame: 0 });
  return out;
}

/** Les messages SCTE-104 (début et fin de coupure) : toutes les 2 min, coupure de 30 s. */
const SCTE_EVERY = 120_000;
const SCTE_BREAK = 30_000;
function scteEvents(t: number): { at: number; start: boolean; id: number }[] {
  const out: { at: number; start: boolean; id: number }[] = [];
  const k = Math.floor((t - T0) / SCTE_EVERY);
  for (let i = k - 1; i <= k; i++) {
    const at = T0 + i * SCTE_EVERY + 17_000;
    if (at <= t) out.push({ at, start: true, id: 0x4000 + (i & 0xfff) });
    if (at + SCTE_BREAK <= t) out.push({ at: at + SCTE_BREAK, start: false, id: 0x4000 + (i & 0xfff) });
  }
  return out;
}

export interface AncStat {
  /** Paquets par seconde (null : flux coupé, ou pas de mesure). */
  rate: number | null;
  /** null : pas de mesure (LIVE). */
  count: number | null;
  missing: number | null;
  checksum: number | null;
  last: number | null;
  /** L'état du paquet, quand la mesure ne donne pas la cadence (LIVE). */
  tone?: 'ok' | 'none';
}

export function ancStat(svc: Service, a: AncType, t: number): AncStat {
  const m = measured(svc, t)?.find((x) => x.type.id === a.id);
  if (m) return m.stat;
  if (svc.live) return { rate: null, count: null, missing: null, checksum: null, last: null, tone: liveValue(svc, a.id) ? 'ok' : 'none' };
  const f = svc.flows.find((x) => x.essence === 'anc')!;
  const fps = svc.video!.fps;
  const cut = svc.flows.filter((x) => x.essence === 'anc').every((x) => cutAt(x, t));
  const since = signalSince(f, t) ?? f.since;
  // Pertes non rattrapées sur le flux ANC (toutes les branches) : un paquet manquant par perte.
  const missing = incidentsUntil(t).filter((i) => i.svc === svc.id && i.essences.includes('anc') && (i.roles.length > 1 || !svc.redundant)).reduce((n, i) => n + (i.kind === 'loss' ? i.lost : 0), 0);
  if (a.perFrame === 0) {
    const ev = scteEvents(t);
    const total = Math.floor((t - (f.since + 17_000)) / SCTE_EVERY) * 2 + (ev.length ? 1 : 0);
    return { rate: cut ? null : 0, count: Math.max(0, total), missing: 0, checksum: 0, last: ev.length ? ev[ev.length - 1].at : null };
  }
  const frames = Math.floor(((t - f.since) / 1000) * fps);
  return { rate: cut ? null : fps * a.perFrame, count: Math.max(0, frames * a.perFrame - (a.id === 'atc' ? missing : 0)), missing: a.id === 'atc' ? missing : 0, checksum: 0, last: cut ? since : t };
}

export interface Decoded {
  rows: [string, string][];
  udw: number[];
}

const hex = (n: number, w = 2) => n.toString(16).toUpperCase().padStart(w, '0');
export const hx = hex;

/** La somme de contrôle ST 291 (9 bits) : DID, SDID, DC et UDW. */
export function checksum(did: number, sdid: number, udw: number[]): number {
  let s = did + sdid + udw.length;
  for (const w of udw) s += w;
  return s & 0x1ff;
}

export function decode(svc: Service, a: AncType, t: number): Decoded {
  const m = measured(svc, t)?.find((x) => x.type.id === a.id);
  if (m) return m.decoded;
  if (svc.live) {
    // Les mêmes lignes que la DEMO ; seules les valeurs lues par Probe sont remplies.
    const known = new Map(liveValue(svc, a.id) ?? []);
    const rows = svc.video ? decodeDemo(svc, a, t).rows : [];
    return { rows: (rows.length ? rows : [...known]).map(([k]) => [k, known.get(k) ?? '–'] as [string, string]), udw: [] };
  }
  return decodeDemo(svc, a, t);
}
function decodeDemo(svc: Service, a: AncType, t: number): Decoded {
  const v = svc.video!;
  const fps = v.fps;
  const frame = Math.floor((t - T0) / (1000 / fps));
  switch (a.id) {
    case 'atc': {
      const tc = tcOf(t, fps);
      const d = tc.replace(/:/g, '').split('').map(Number);
      const udw = [d[7], d[6], d[5], d[4], d[3], d[2], d[1], d[0]].flatMap((n) => [n << 4, 0x00]).slice(0, 16);
      return {
        rows: [
          ['Timecode', tc],
          ['DBB1', '00h (ATC_LTC)'],
          ['DBB2', '00h'],
          ['Drop frame', 'No'],
          ['Colour frame', 'No'],
          ['Binary groups', '00000000'],
        ],
        udw,
      };
    }
    case 'vpid': {
      const rate: Record<number, number> = { 24: 0x3, 25: 0x5, 30: 0x7, 50: 0x9, 60: 0xb };
      const tr = { sdr: 0, hlg: 1, pq: 2, slog3: 3 }[v.transfer];
      const b1 = 0x89;
      const b2 = 0xc0 | (tr << 4) | (rate[fps] ?? 0);
      const b3 = (v.gamut === '2020' ? 0x20 : 0x00) | 0x00;
      const b4 = 0x01;
      return {
        rows: [
          ['Payload', '1080-line, 3 Gb/s (Level A)'],
          ['Picture rate', `${fps}`],
          ['Scan', 'Progressive'],
          ['Transfer', { sdr: 'SDR-TV', hlg: 'HLG', pq: 'PQ', slog3: 'Unspecified' }[v.transfer]],
          ['Colorimetry', v.gamut === '2020' ? 'Rec. 2020' : 'Rec. 709'],
          ['Sampling', '4:2:2 Y′C′bC′r'],
          ['Bit depth', '10-bit'],
        ],
        udw: [b1, b2, b3, b4],
      };
    }
    case 'afd': {
      const code = 0b1000;
      return {
        rows: [
          ['AFD', `${code.toString(2).padStart(4, '0')} (Full frame)`],
          ['Aspect ratio', '16:9'],
          ['Bar data flags', '0000'],
          ['Bar values', '–'],
        ],
        udw: [code << 3 | 0x04, 0, 0, 0, 0, 0, 0, 0],
      };
    }
    case 'cdp': {
      const seq = frame & 0xffff;
      const cc = [0xfc, 0x94, 0x2c, 0xfd, 0x80, 0x80, 0xff, 0x02, 0x21];
      return {
        rows: [
          ['cdp_identifier', '9669h'],
          ['cdp_frame_rate', `${fps} fps`],
          ['ccdata_present', '1'],
          ['svcinfo_present', '1'],
          ['caption_service_active', '1'],
          ['cdp_hdr_sequence_cntr', String(seq)],
          ['cc_count', String(Math.round(600 / fps))],
          ['cc_data', '608 F1 14 2C · 608 F2 80 80 · DTVCC 02 21'],
          ['Services', 'CC1 (eng), Service 1 (eng)'],
        ],
        udw: [0x96, 0x69, 0x49, 0x50 | (fps === 25 ? 0x3 : 0x4), 0x43, seq >> 8, seq & 0xff, 0x72, 0xea, ...cc],
      };
    }
    case 'cc608': {
      const pair = [0x14, 0x2c, 0x14, 0x20, 0x14, 0x70, 0x13, 0x2f];
      const k = (frame % 4) * 2;
      return {
        rows: [
          ['Field', '1'],
          ['Line', '21'],
          ['Bytes', `${hex(pair[k])} ${hex(pair[k + 1])}`],
          ['Channel', 'CC1'],
        ],
        udw: [0x81, pair[k], pair[k + 1]],
      };
    }
    case 'op47': {
      return {
        rows: [
          ['Magazine / page', '8 / 88'],
          ['Rows', '20, 22'],
          ['Language', 'English'],
          ['Packets per frame', '1'],
        ],
        udw: [0x51, 0x15, 0x08, 0x88, 0x14, 0x16, ...Array.from({ length: 10 }, (_, i) => (h32(frame, i) * 0x7f) | 0)],
      };
    }
    case 'hdr': {
      return {
        rows: [
          ['Frame type', '00h · HDR static metadata type 1'],
          ['Display primaries', 'G 0.170, 0.797 · B 0.131, 0.046 · R 0.708, 0.292'],
          ['White point', '0.3127, 0.3290'],
          ['Max mastering luminance', '1000 cd/m²'],
          ['Min mastering luminance', '0.0001 cd/m²'],
          ['MaxCLL', '1000 cd/m²'],
          ['MaxFALL', '400 cd/m²'],
        ],
        udw: [0x00, 0x1a, 0x21, 0x34, 0x9e, 0x3e, 0x0a, 0x16, 0x09, 0x2a, 0x1a, 0xbf, 0x3d, 0x13, 0x03, 0xe8, 0x00, 0x01],
      };
    }
    case 'scte': {
      const ev = scteEvents(t);
      const e = ev[ev.length - 1];
      if (!e) return { rows: [['Message', '–']], udw: [] };
      const c = clock(e.at);
      return {
        rows: [
          ['Received', `${String(c.h).padStart(2, '0')}:${String(c.m).padStart(2, '0')}:${String(c.s).padStart(2, '0')}`],
          ['Message', 'multiple_operation_message'],
          ['opID', '0101h · splice_request_data'],
          ['splice_insert_type', e.start ? '1 · spliceStart_normal' : '3 · spliceEnd_normal'],
          ['splice_event_id', String(e.id)],
          ['unique_program_id', '22211'],
          ['pre_roll_time', e.start ? '4000 ms' : '0 ms'],
          ['break_duration', e.start ? '300 (30.0 s)' : '–'],
          ['auto_return', e.start ? '1' : '0'],
        ],
        udw: [0x08, 0xff, 0xff, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x01, 0x01, 0x00, 0x0e, e.start ? 0x01 : 0x03, 0x00, 0x00, e.id >> 8, e.id & 0xff],
      };
    }
  }
  return { rows: [], udw: [] };
}

// ---------- Sony SR Live ----------

export interface SrGroup {
  title: string;
  rows: { label: string; value: string | null; help: string; range?: string }[];
}

/** L'en-tête ST 2110-40 lu (LIVE), null : pas de mesure. */
export const ancHead = (svc: Service, a: AncType, t: number) => measured(svc, t)?.find((x) => x.type.id === a.id)?.head ?? null;

export function srLiveOf(svc: Service): SrGroup[][] | null {
  if (svc.live) return svc.live.srLive?.() ?? null;
  if (svc.id !== 'xs') return null;
  return [
    [
      {
        title: 'Signal Profile',
        rows: [
          { label: 'OETF', value: 'S-Log3', help: 'Transfer function of the HDR output.', range: 'S-Log3, HLG, PQ' },
          { label: 'Transfer Matrix', value: 'BT.2020', help: 'Y′C′bC′r matrix of the HDR output.', range: 'BT.709, BT.2020' },
          { label: 'Color Gamut', value: 'WIDE-BC', help: 'Colour gamut of the camera processing.', range: 'BT.709, BT.2020, S-Gamut3, WIDE-BC' },
        ],
      },
      {
        title: 'HDR/SDR Relationship',
        rows: [
          { label: 'Conversion Mode', value: 'SR AIR ON', help: 'How the SDR output is derived from HDR.', range: 'SR AIR ON, SR AIR OFF, SR Live' },
          { label: 'HDR Look', value: 'Live', help: 'Look applied to the HDR output.', range: 'Live, Cinema' },
          { label: 'HDR Black Compression', value: 'OFF', help: 'Compression of HDR blacks.', range: 'ON, OFF' },
          { label: 'SDR Gain', value: '-6.0 dB', help: 'Gain of SDR relative to HDR.', range: '-12.0 dB to 0.0 dB' },
          { label: 'Master Black', value: '0.86%', help: 'Master black level.', range: '-3.00% to +15.00%' },
          { label: 'HDR Black Offset', value: 'Δ 0.00%', help: 'Offset of HDR black from SDR black.', range: '-30.00% to +30.00%' },
        ],
      },
      {
        title: 'HDR Adjustment',
        rows: [
          { label: 'HDR Knee', value: 'OFF', help: 'Knee on the HDR output.', range: 'ON, OFF' },
          { label: 'HDR Knee Point', value: '350%', help: 'Start of the HDR knee.', range: '100% to 1000%' },
          { label: 'HDR Knee Slope', value: '0.65', help: 'Slope above the HDR knee point.', range: '0.00 to 1.00' },
        ],
      },
    ],
    [
      {
        title: 'SDR Adjustment',
        rows: [
          { label: 'Gamma Table', value: 'STD 5', help: 'SDR gamma curve.', range: 'STD 1 to STD 6, HYPER 1 to HYPER 4' },
          { label: 'Gamma Step', value: '0.45', help: 'Gamma exponent.', range: '0.35 to 0.90' },
          { label: 'Gamma Level', value: '1.00', help: 'Gamma level.', range: '-99 to +99' },
          { label: 'Knee', value: 'ON', help: 'Knee on the SDR output.', range: 'ON, OFF' },
          { label: 'Knee Point', value: '90%', help: 'Start of the SDR knee.', range: '50% to 109%' },
          { label: 'Knee Slope', value: '0.25', help: 'Slope above the knee point.', range: '0.00 to 1.00' },
          { label: 'Knee Saturation', value: 'OFF', help: 'Saturation control above the knee.', range: 'ON, OFF' },
          { label: 'Knee Saturation Level', value: '0.50', help: 'Saturation above the knee.', range: '0.00 to 1.00' },
          { label: 'Soft Knee', value: null, help: 'Not sent in this profile.' },
          { label: 'Knee Radius', value: null, help: 'Not sent in this profile.' },
          { label: 'SDR White Clip', value: 'ON', help: 'White clip on the SDR output.', range: 'ON, OFF' },
          { label: 'SDR White Clip Level', value: '104.66%', help: 'SDR white clip level.', range: '90.00% to 109.00%' },
        ],
      },
      {
        title: 'Information',
        rows: [
          { label: 'Table Version', value: 'V1.10', help: 'Version of the SR Live metadata table.' },
          { label: 'HDR Target White', value: '228 nits', help: 'Reference white of the HDR output.', range: '100 to 1000 nits' },
        ],
      },
    ],
  ];
}
