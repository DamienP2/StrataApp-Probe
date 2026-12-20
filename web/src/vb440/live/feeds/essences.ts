// Les données lues dans les paquets par l'analyseur passif (GET /api/instrument/essences) : ANC
// ST 2110-40 décodé par le registre, SR Live (brut, format non publié), ST 337 / Dolby E / ED2,
// S-ADM (ST 2116 sur -31, ST 2127 sur -41), JPEG XS (TR-08, TR-07). Mises aux formes de la DEMO
// (demo-anc.ts, demo-audio.ts, demo-video.ts).
import type { AncStat, AncType, Decoded, SrGroup } from '../../anc/demo-anc';
import type { AdmInfo, AdmObject, Ed2Info } from '../../audio/demo-audio';
import type { KV, XsNode, XsSource } from '../../video/demo-video';
import { useLivePoll, type Fresh } from '../feed';

interface Where {
  flow: string;
  name: string;
  path: 'Primary' | 'Secondary';
  address: string;
  lastAt: number | null;
}
export interface AncRow {
  did: number;
  sdid: number;
  line: number;
  c: 'C' | 'Y';
  offset: number;
  stream: number | null;
  decoder: string | null;
  family: string | null;
  name: string | null;
  result: 'ok' | 'truncated' | 'error' | 'unknown' | 'unsupported';
  diagnostic: string;
  decoded: Record<string, unknown>;
  count: number;
  ratePerS: number;
  checksumErrors: number;
  parityErrors: number;
  firstAt: number;
  lastAt: number;
  udw: number[];
  note?: string;
}
export interface AncFlowMeas extends Where {
  packets: number;
  malformed: number;
  lost: number;
  types: AncRow[];
  unpublished: AncRow[];
}
export interface DolbyHeader {
  keyPresent: boolean;
  programConfig: number;
  programConfigName: string;
  channels: number;
  programs: number;
  frameRate: string | null;
  originalFrameRate: string | null;
  channelSizes: number[];
}
export interface St337Pair {
  pair: [number, number];
  standard: string;
  dataType: number | null;
  name: string | null;
  wordLength: number | null;
  stream: number | null;
  bursts: number;
  periodSamples: number | null;
  burstRate: number | null;
  errorFlags: number;
  syncErrors: number;
  truncated: number;
  /** Début de la salve dans l'image (µs, lignes SDI) : horodatage RTP de Pa rapporté à l'époque. */
  positionUs: number | null;
  positionLines: number | null;
  lastAt: number | null;
  dolbyE: DolbyHeader | null;
  dolbyEError: string | null;
  /** Le CRC de la trame Dolby E : format non publié, toujours null. */
  crc: null;
  sadm: SadmContainer | null;
}
export interface SadmContainer {
  compressed: boolean;
  header: string;
  sizeBytes: number;
  standard: string;
}
export interface Sadm {
  root: string;
  frame: { id: string | null; start: string | null; duration: string | null; type: string | null; timeReference: string | null; flowId: string | null } | null;
  programmes: { id: string; name: string | null; language: string | null; contents: string[]; objects: string[] }[];
  contents: { id: string; name: string | null; language: string | null; objects: string[] }[];
  objects: {
    id: string;
    name: string | null;
    packs: string[];
    config: string | null;
    type: string | null;
    tracks: number[];
    gain: number | null;
    position: { X?: number; Y?: number; Z?: number; azimuth?: number; elevation?: number; distance?: number; speakers?: string[] } | null;
    language: string | null;
    dialogue: string | null;
  }[];
  items: { tag: string; count: number }[];
}
export interface AudioFlowMeas extends Where {
  format: 'AM824' | 'L24';
  channels: number | null;
  packetSamples: number | null;
  pairs: St337Pair[];
  misalignment: { intraUs: number; interFrames: null } | null;
  sadm: Sadm | null;
  sadmContainer: SadmContainer | null;
}
export interface FastFlowMeas extends Where {
  items: number;
  dataItemType: number | null;
  errors: number;
  sadm: Sadm | null;
  sadmContainer: SadmContainer | null;
}
export interface Codestream {
  profile: string | null;
  ppih: string;
  level: string;
  sublevel: string;
  width: number;
  height: number;
  bitDepth?: number;
  sampling?: string | null;
  [k: string]: unknown;
}
export interface Tr08Meas extends Where {
  transport: 'TR-08';
  payloadHeader: { t: number; k: number; l: number; i: number; f: number; sep: number; p: number; packetization: string; transmission: string; scan: string } | null;
  frames: number;
  packets: number;
  packetsPerFrame: number | null;
  frameCounterErrors: number;
  packetCounterErrors: number;
  codestream: Codestream | null;
}
export interface Tr07Meas extends Where {
  transport: 'TR-07';
  tsid: number | null;
  pat: { program: number; pmtPid: number }[];
  programs: { program: number; pmtPid: number; pcrPid: number; streams: { pid: number; streamType: number; kind: string; descriptors: number[]; jxs: Record<string, unknown> | null }[] }[];
  pids: { pid: number; packets: number; ccErrors: number }[];
  pcr: { pid: number | null; last: number | null; intervalMaxMs: number | null };
  crcErrors: number;
  codestream: Codestream | null;
}
export interface EssencesSnap {
  provenance: 'LIVE';
  source: string;
  at: number | null;
  now: number;
  anc: AncFlowMeas[];
  audio: AudioFlowMeas[];
  fast: FastFlowMeas[];
  jxs: (Tr08Meas | Tr07Meas)[];
  dolbyAudio: { decoded: false; reason: string };
}

export function useEssences(source: string | null): { data: EssencesSnap | null; fresh: Fresh } {
  const q = source ? `/api/instrument/essences?source=${encodeURIComponent(source)}` : null;
  return useLivePoll<EssencesSnap>(q, 1000, (s) => (s.at === null ? null : Math.max(0, s.now - s.at)));
}

// ---------- Ancillary › Packets ----------

const h2 = (n: number) => `0x${n.toString(16).padStart(2, '0').toUpperCase()}`;

/** Les types ANC vus, comme ancTypes / ancStat / decoded de la DEMO (un service = un flux ANC). */
export function ancTypesOf(f: AncFlowMeas | null, now: number): { type: AncType; stat: AncStat; decoded: Decoded; row: AncRow }[] {
  return (f?.types ?? []).map((r) => ({
    type: {
      id: `${h2(r.did)}/${h2(r.sdid)}/${r.line}/${r.c}`,
      did: r.did,
      sdid: r.sdid,
      name: r.name ?? 'Unknown',
      std: r.family ?? '–',
      line: r.line,
      c: r.c,
      perFrame: 0,
    },
    stat: {
      rate: now - r.lastAt > 3000 ? null : r.ratePerS,
      count: r.count,
      missing: 0,
      checksum: r.checksumErrors,
      last: r.lastAt,
    },
    decoded: {
      rows: Object.entries(r.decoded).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)] as [string, string]),
      udw: r.udw,
    },
    row: r,
  }));
}

// ---------- Ancillary › SR Live ----------

/** SR Live : le format n'est pas publié ; les paquets hors registre sont montrés bruts (DID, SDID,
 *  ligne, mots), avec le diagnostic. Même forme que srLiveOf (groupes de lignes). */
export function srLiveOf(f: AncFlowMeas | null): SrGroup[][] | null {
  const u = f?.unpublished ?? [];
  if (!u.length) return null;
  const groups: SrGroup[] = u.map((r) => ({
    title: `DID ${h2(r.did)} · SDID ${h2(r.sdid)} · line ${r.line} ${r.c}`,
    rows: [
      { label: 'Diagnostic', value: 'Format not published', help: r.note ?? 'DID/SDID not in the registry.' },
      { label: 'Packets', value: String(r.count), help: 'Packets received since the analyser started.' },
      { label: 'Rate', value: `${r.ratePerS}/s`, help: 'Packets in the last second.' },
      { label: 'Checksum errors', value: String(r.checksumErrors), help: 'ST 291 checksum word mismatches.' },
      { label: 'UDW', value: r.udw.map((b) => b.toString(16).padStart(2, '0')).join(' ') || null, help: 'User data words (8 bits each), raw.' },
    ],
  }));
  const half = Math.ceil(groups.length / 2);
  return [groups.slice(0, half), groups.slice(half)];
}

// ---------- Audio › Dolby ED2 ----------

export interface Ed2Live {
  /** Les sous-flux (une paire de canaux chacun). */
  substreams: St337Pair[];
  misalignment: { intraUs: number; interFrames: null } | null;
  /** Le son Dolby n'est pas décodé (licence) : le motif. */
  audio: { decoded: false; reason: string };
  /** La forme Ed2Info de la DEMO, avec ce qui se mesure (objets et présentations : null, format
   *  Dolby non publié ; Metadata ID : null). */
  info: Omit<Ed2Info, 'metadataId' | 'objects' | 'presentations' | 'fps'> & { metadataId: null; fps: number | null; objects: null; presentations: null };
}

export function ed2Of(e: EssencesSnap | null, flow?: string): Ed2Live | null {
  const a = e?.audio.find((x) => (!flow || x.flow === flow) && x.pairs.some((p) => p.dataType === 28 || p.dataType === 31));
  if (!a || !e) return null;
  const subs = a.pairs.filter((p) => p.dataType === 28 || p.dataType === 31);
  const d = subs.find((p) => p.dolbyE)?.dolbyE ?? null;
  const fps = d?.frameRate ? Number(d.frameRate) : subs[0]?.burstRate ?? null;
  return {
    substreams: subs,
    misalignment: a.misalignment,
    audio: e.dolbyAudio,
    info: {
      metadataId: null,
      fps,
      pos: [subs[0]?.positionUs ?? NaN, subs[1]?.positionUs ?? NaN],
      config: d ? `${d.programConfigName} (${d.channels} ch)` : '–',
      objects: null,
      presentations: null,
    },
  };
}

// ---------- Audio › S-ADM ----------

/** La première trame S-ADM lue (-31 ST 2116, sinon -41 ST 2127), comme admOf de la DEMO. */
export function admOf(e: EssencesSnap | null): (AdmInfo & { standard: string; compressed: boolean; programmes: Sadm['programmes'] }) | null {
  const src = e?.audio.find((a) => a.sadm) ?? e?.fast.find((f) => f.sadm);
  const s = src?.sadm;
  if (!src || !s) return null;
  const c = src.sadmContainer;
  const chans = (t: number[]) => (t.length ? (t.length === 1 ? `Ch ${t[0]}` : `Ch ${Math.min(...t)}–${Math.max(...t)}`) : '–');
  const content = (id: string) => s.contents.find((x) => x.objects.includes(id));
  const obj = (o: Sadm['objects'][number]): AdmObject => ({
    id: o.id,
    ch: o.tracks[0] ?? 0,
    name: o.name ?? o.id,
    language: o.language ?? content(o.id)?.language ?? '–',
    kind: o.type ?? '–',
    dialogue: o.dialogue ?? '–',
    x: o.position?.X ?? NaN,
    y: o.position?.Y ?? NaN,
    z: o.position?.Z ?? NaN,
    gain: o.gain ?? 0,
  });
  const bedObj = s.objects.find((o) => o.type === 'DirectSpeakers');
  return {
    flowId: s.frame?.flowId ?? src.flow,
    sizeKb: c ? c.sizeBytes / 1024 : 0,
    bed: bedObj
      ? { id: bedObj.id, chans: chans(bedObj.tracks), name: bedObj.name ?? bedObj.id, language: bedObj.language ?? '–', kind: 'DirectSpeakers', dialogue: bedObj.dialogue ?? '–', config: bedObj.config ?? bedObj.packs[0] ?? '–', gain: bedObj.gain ?? 0 }
      : { id: '–', chans: '–', name: '–', language: '–', kind: '–', dialogue: '–', config: '–', gain: 0 },
    objects: s.objects.filter((o) => o !== bedObj).map(obj),
    presentations: s.programmes.map((p) => ({ id: p.id, name: p.name ?? p.id, language: p.language ?? '–', objects: p.objects })),
    standard: c?.standard ?? '–',
    compressed: c?.compressed ?? false,
    programmes: s.programmes,
  };
}

/** Les éléments de la trame S-ADM, comme pmdItems (tag, nom, nombre). */
export const sadmItems = (e: EssencesSnap | null) => (e?.audio.find((a) => a.sadm)?.sadm ?? e?.fast.find((f) => f.sadm)?.sadm)?.items.map((i) => ({ tag: i.tag, name: i.tag, count: i.count })) ?? [];

// ---------- Video › JPEG XS ----------

const kv = (k: string, v: unknown): KV => ({ k, v: v === null || v === undefined ? '–' : String(v) });

function codestreamGroup(c: Codestream | null): { title: string; rows: KV[] } {
  if (!c) return { title: 'Picture header', rows: [kv('Codestream', null)] };
  return {
    title: 'Picture header',
    rows: [
      kv('Profile', c.profile ? `${c.profile} (${c.ppih})` : c.ppih),
      kv('Level / Sublevel', `${c.level} / ${c.sublevel}`),
      kv('Wf × Hf', `${c.width} × ${c.height}`),
      kv('Cw (columns)', c.cw),
      kv('Hsl (slice height)', c.hsl),
      kv('Nc (components)', c.nc),
      kv('Sampling', c.sampling),
      kv('Bw / Fq', `${c.bw} / ${c.fq}`),
      kv('Br (bit depth)', c.bitDepth ?? c.br),
      kv('Fslc / Ppoc', `${c.fslc} / ${c.ppoc}`),
      kv('Cpih (transform)', c.cpih),
      kv('NL,x / NL,y', `${c.nlx} / ${c.nly}`),
      kv('Lh / Rl', `${c.lh} / ${c.rl}`),
      kv('Qpih / Fs / Rm', `${c.qpih} / ${c.fs} / ${c.rm}`),
    ],
  };
}

/** Les sources JPEG XS lues dans les paquets, comme xsSources de la DEMO. */
export function xsSourcesOf(e: EssencesSnap | null): XsSource[] {
  return (e?.jxs ?? []).map((x) => {
    const id = `${x.flow}/${x.path}`;
    if (x.transport === 'TR-08') {
      const h = x.payloadHeader;
      const nodes: XsNode[] = [
        {
          id: 'rtp',
          name: 'RTP payload header (RFC 9134)',
          groups: [
            {
              title: 'Last packet',
              rows: h
                ? [kv('T / K / L', `${h.t} / ${h.k} / ${h.l}`), kv('Packetization', h.packetization), kv('I (interlaced)', `${h.i.toString(2).padStart(2, '0')} (${h.scan})`), kv('F / SEP / P', `${h.f} / ${h.sep} / ${h.p}`), kv('Packets per frame', x.packetsPerFrame)]
                : [kv('Header', null)],
            },
            { title: 'Counters', rows: [kv('Frames', x.frames), kv('Packets', x.packets), kv('Frame counter errors', x.frameCounterErrors), kv('Packet counter errors', x.packetCounterErrors)] },
          ],
        },
        { id: 'cs', name: 'JPEG XS codestream', groups: [codestreamGroup(x.codestream)] },
      ];
      return { id, name: x.name, transport: 'TR-08', head: `${x.name} · ST 2110-22 · ${x.path}`, nodes, foot: [kv('Destination', x.address), kv('Transport', 'TR-08 (ST 2110-22)')] };
    }
    const nodes: XsNode[] = [];
    for (const p of x.programs) {
      nodes.push({ id: `pmt${p.pmtPid}`, pid: p.pmtPid, name: `PMT (program ${p.program})`, groups: [{ title: 'Program', rows: [kv('Program', p.program), kv('PCR PID', p.pcrPid), kv('Streams', p.streams.length)] }] });
      for (const st of p.streams) {
        const j = st.jxs;
        const rows: KV[] = [kv('Stream type', `0x${st.streamType.toString(16).padStart(2, '0')}`), kv('Descriptors', st.descriptors.map((d) => `0x${d.toString(16)}`).join(', ') || '–')];
        const groups: XsNode['groups'] = [{ title: st.kind, rows }];
        if (j) groups.push({ title: 'JPEG XS video descriptor', rows: Object.entries(j).map(([k, v]) => kv(k, v)) });
        if (st.streamType === 0x32) groups.push(codestreamGroup(x.codestream));
        nodes.push({ id: `pid${st.pid}`, pid: st.pid, name: st.kind, groups });
      }
    }
    if (x.pcr.pid !== null) nodes.push({ id: 'pcr', pid: x.pcr.pid, name: 'PCR', groups: [{ title: 'PCR', rows: [kv('Last (27 MHz)', x.pcr.last), kv('Max interval (ms)', x.pcr.intervalMaxMs?.toFixed(1))] }] });
    return {
      id,
      name: x.name,
      transport: 'TR-07',
      head: `${x.name} · MPEG-2 TS · TSID ${x.tsid ?? '–'}`,
      nodes,
      foot: [kv('Destination', x.address), kv('PIDs', x.pids.length), kv('CC errors', x.pids.reduce((n, p) => n + p.ccErrors, 0)), kv('CRC errors', x.crcErrors)],
    };
  });
}
