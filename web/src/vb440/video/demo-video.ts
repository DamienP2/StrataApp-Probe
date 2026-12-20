// Les ajouts DEMO de l'onglet Video, tous déduits de l'horloge simulée, de la graine et des
// incidents (demo.ts) : le flux de sous-titres (CEA-608, CEA-708, OP-47) qui porte exactement les
// lignes affichées par le moniteur, les écarts audio / vidéo du générateur, les tables JPEG XS.
import { lostIn, type Service } from '../demo';
import { CAPTIONS } from '../Monitor';
import { T0, h32, tcOf, vnoise } from '../sim';

// ---------- Sous-titres ----------

export type CcMode = '608' | '708' | 'op47';
/** La même découpe que le moniteur : une légende toutes les 3,5 s. */
export const CC_PERIOD = 3500;
export const captionIndex = (t: number) => Math.floor((t - T0) / CC_PERIOD);
export function captionLines(k: number, mode: CcMode | 'off'): string[] {
  const lines = CAPTIONS[((k % CAPTIONS.length) + CAPTIONS.length) % CAPTIONS.length];
  return mode === '708' ? lines.map((l) => l.charAt(0) + l.slice(1).toLowerCase()) : lines;
}

/** La grille de chaque service : colonnes × rangées, et les rangées de la légende. */
export const CC_GRID: Record<CcMode, { cols: number; rows: number; first: number }> = {
  '608': { cols: 32, rows: 15, first: 1 },
  '708': { cols: 42, rows: 15, first: 0 },
  op47: { cols: 40, rows: 24, first: 1 },
};
/** Les légendes en place : rangée, colonne, texte (centrées en 708 et en télétexte). */
export function ccScreen(k: number, mode: CcMode): { row: number; col: number; text: string }[] {
  const g = CC_GRID[mode];
  const lines = captionLines(k, mode);
  return lines.map((text, i) => {
    if (mode === '608') return { row: 15 - lines.length + 1 + i, col: 0, text };
    if (mode === '708') return { row: 14 - lines.length + 1 + i, col: Math.floor((g.cols - text.length) / 2), text };
    return { row: 22 - 2 * (lines.length - 1) + 2 * i, col: Math.max(0, Math.floor((g.cols - text.length) / 2)), text };
  });
}

const odd = (b: number) => {
  let n = 0;
  for (let x = b & 0x7f; x; x >>= 1) n += x & 1;
  return n % 2 ? b & 0x7f : (b & 0x7f) | 0x80;
};
const hex = (b: number) => b.toString(16).padStart(2, '0');

interface Word {
  bytes: number[];
  text: string;
  kind: 'cmd' | 'text';
}
/** La file d'une période : afficher la légende chargée, puis charger la suivante. */
function words608(k: number): Word[] {
  const cmd = (a: number, b: number, text: string): Word[] => [
    { bytes: [a, b], text, kind: 'cmd' },
    { bytes: [a, b], text: `${text} (repeat)`, kind: 'cmd' },
  ];
  const out: Word[] = [...cmd(0x14, 0x2f, 'EOC  end of caption'), ...cmd(0x14, 0x20, 'RCL  resume caption loading'), ...cmd(0x14, 0x2e, 'ENM  erase non-displayed memory')];
  const pac: Record<number, [number, number]> = { 13: [0x13, 0x60], 14: [0x14, 0x40], 15: [0x14, 0x60] };
  for (const s of ccScreen(k + 1, '608')) {
    const [a, b] = pac[s.row] ?? [0x14, 0x60];
    out.push(...cmd(a, b, `PAC  row ${s.row}, col ${s.col}, white`));
    for (let i = 0; i < s.text.length; i += 2) {
      const c1 = s.text.charCodeAt(i);
      const c2 = i + 1 < s.text.length ? s.text.charCodeAt(i + 1) : 0;
      out.push({ bytes: [c1, c2], text: `"${s.text.slice(i, i + 2)}"`, kind: 'text' });
    }
  }
  return out;
}
function words708(k: number): Word[] {
  const out: Word[] = [
    { bytes: [0x8b, 0x03], text: 'TGW  toggle windows 0, 1', kind: 'cmd' },
    { bytes: [0x88, 1 << ((k + 1) % 2)], text: `CLW  clear window ${(k + 1) % 2}`, kind: 'cmd' },
    { bytes: [0x80 + ((k + 1) % 2)], text: `CW${(k + 1) % 2}  current window ${(k + 1) % 2}`, kind: 'cmd' },
  ];
  for (const s of ccScreen(k + 1, '708')) {
    out.push({ bytes: [0x92, s.row, s.col], text: `SPL  row ${s.row}, col ${s.col}`, kind: 'cmd' });
    const t = s.text;
    out.push({ bytes: Array.from(t).map((c) => c.charCodeAt(0)), text: `"${t}"`, kind: 'text' });
  }
  return out;
}
const ham84 = [0x15, 0x02, 0x49, 0x5e, 0x64, 0x73, 0x38, 0x2f, 0xd0, 0xc7, 0x8c, 0x9b, 0xa1, 0xb6, 0xfd, 0xea];
function wordsOp47(k: number): Word[] {
  const out: Word[] = [{ bytes: [0x55, 0x55, 0x27, ham84[0], ham84[0], ham84[8], ham84[8]], text: 'X/0  page 888, erase, subtitle', kind: 'cmd' }];
  for (const s of ccScreen(k + 1, 'op47')) {
    const t = s.text;
    out.push({ bytes: [ham84[0], ham84[s.row & 15], ...Array.from(t).map((c) => odd(c.charCodeAt(0)))], text: `X/${s.row}  "${t}"`, kind: 'text' });
  }
  return out;
}
const wordsCache = new Map<string, Word[]>();
function wordsOf(k: number, mode: CcMode): Word[] {
  const key = `${mode}|${k}`;
  let w = wordsCache.get(key);
  if (!w) {
    w = mode === '608' ? words608(k) : mode === '708' ? words708(k) : wordsOp47(k);
    if (wordsCache.size > 64) wordsCache.clear();
    wordsCache.set(key, w);
  }
  return w;
}

export interface CcRow {
  frame: number;
  tc: string;
  field: 1 | 2;
  bytes: string;
  text: string;
  /** null : correct ; 'parity' : bit de parité faux ; 'missing' : paquet ANC perdu. */
  err: 'parity' | 'missing' | null;
}

/** Ce que transporte l'image f (index depuis T0) : une paire, un paquet DTVCC, un paquet X/n. */
export function ccAt(svc: Service, mode: CcMode, f: number): CcRow | null {
  const fps = svc.video?.fps ?? 25;
  const t = T0 + (f * 1000) / fps;
  const k = captionIndex(t);
  const start = Math.ceil((k * CC_PERIOD * fps) / 1000);
  const pos = f - start;
  const w = wordsOf(k, mode)[pos];
  const anc = svc.flows.find((x) => x.essence === 'anc' && x.role === 'Primary');
  const lost = anc && svc.flows.filter((x) => x.essence === 'anc').every((x) => lostIn(x, t, t + 1000 / fps) > 0);
  if (lost) return { frame: f, tc: tcOf(t, fps), field: 1, bytes: '– –', text: 'no ANC packet', err: 'missing' };
  if (!w) return null;
  let bytes = mode === '708' ? w.bytes : mode === '608' ? w.bytes.map(odd) : w.bytes;
  let text = w.text;
  let err: CcRow['err'] = null;
  if (mode === '608' && w.kind === 'text' && h32(svc.key, f, 91) < 0.012) {
    bytes = [bytes[0] ^ 0x80, bytes[1]];
    text = `"▮${text.slice(2)}`;
    err = 'parity';
  }
  const shown = bytes.slice(0, 12).map(hex).join(' ') + (bytes.length > 12 ? ' …' : '');
  return { frame: f, tc: tcOf(t, fps), field: 1, bytes: shown, text, err };
}

/** Les n dernières données utiles jusqu'à t (les paires nulles 80 80 sont comptées, pas listées). */
export function ccLog(svc: Service, mode: CcMode, t: number, n = 60): { rows: CcRow[]; nulls: number; parity: number; missing: number } {
  const fps = svc.video?.fps ?? 25;
  const f1 = Math.floor(((t - T0) * fps) / 1000);
  const rows: CcRow[] = [];
  let nulls = 0;
  let parity = 0;
  let missing = 0;
  const span = Math.round(fps * 60);
  for (let f = f1; f > f1 - span; f--) {
    const r = ccAt(svc, mode, f);
    if (!r) {
      nulls++;
      continue;
    }
    if (r.err === 'parity') parity++;
    if (r.err === 'missing') missing++;
    if (rows.length < n) rows.push(r);
  }
  return { rows, nulls, parity, missing };
}

/** Les quatre dernières images, pour l'incrustation Debug du moniteur. */
export function ccDebugLines(svc: Service, t: number): string[] {
  const fps = svc.video?.fps ?? 25;
  const f1 = Math.floor(((t - T0) * fps) / 1000);
  const out: string[] = [];
  for (let i = 0; i < 4; i++) {
    const r = ccAt(svc, '608', f1 - i);
    out.push(`${tcOf(T0 + ((f1 - i) * 1000) / fps, fps)}  CC1  ${r ? r.bytes : '80 80'}${r ? `  ${r.text.split('  ')[0]}` : ''}`);
  }
  return out;
}

// ---------- AV Sync ----------

export interface AvRow {
  name: string;
  /** Écart mesuré sur les marqueurs (ms, + : audio en retard), null sans marqueur. */
  marker: number | null;
  /** Écart des horodatages RTP (ms). */
  rtp: number | null;
}
/** Le décalage réglé dans la DEMO : le générateur retarde la paire 5–6 de deux images (40 ms à 50 Hz). */
const AV_SET: Record<string, Record<string, number>> = {
  gen: { 'Ch 1–2': 0, 'Ch 3–4': 0, 'Ch 5–6': 40, ANC: 0 },
  mcr: { 'Ch 1–2': 1.2, 'Ch 3–4': 1.2, 'Ch 5–6': 1.2, 'Ch 7–8': 1.2, ANC: 0 },
  xs: { 'Ch 1–2': -0.6, 'Ch 3–4': -0.6, 'Ch 5–6': -0.6, 'Ch 7–8': -0.6, ANC: 0 },
};
export const hasMarkers = (svc: Service) => svc.id === 'gen';
export function avRows(svc: Service, t: number, cut: boolean): AvRow[] {
  // Une source réelle : le calage mesuré par Probe sur le programme (marqueurs), sans RTP.
  if (svc.live) return [{ name: 'Programme', marker: cut ? null : svc.live.lipsync(), rtp: null }];
  const set = AV_SET[svc.id];
  if (!set) return [];
  return Object.entries(set).map(([name, ms], i) => {
    // Une mesure de marqueur tombe à l'échantillon près (1/48 ms) ; le RTP suit l'horloge PTP.
    const jit = (vnoise(svc.key + i * 7, t / 1700, 3) - 0.5) * 0.5;
    const marker = hasMarkers(svc) && !cut ? Math.round((ms + jit) * 48) / 48 : null;
    const rtp = cut ? null : name === 'ANC' ? 0 : svc.id === 'gen' ? 0 : ms;
    return { name, marker, rtp };
  });
}

// ---------- JPEG XS ----------

export interface KV {
  k: string;
  v: string;
}
export interface XsNode {
  id: string;
  pid?: number;
  name: string;
  groups: { title: string; rows: KV[] }[];
}
export interface XsSource {
  id: string;
  name: string;
  transport: 'TR-07' | 'TR-08';
  head: string;
  nodes: XsNode[];
  foot: KV[];
}

const codestream = (w: number, h: number, bpp: string): { title: string; rows: KV[] } => ({
  title: 'Picture header',
  rows: [
    { k: 'Profile', v: 'High 4:4:4.12' },
    { k: 'Level / Sublevel', v: `${w >= 3840 ? '4k-2' : '2k-1'} / Sublev${bpp}bpp` },
    { k: 'Wf × Hf', v: `${w} × ${h}` },
    { k: 'Cw (columns)', v: '0' },
    { k: 'Hsl (slice height)', v: '16' },
    { k: 'Nc (components)', v: '3' },
    { k: 'Bw / Fq', v: '20 / 8' },
    { k: 'Br (bit depth)', v: '10' },
    { k: 'Fslc / Ppoc', v: '0 / 0' },
    { k: 'Cpih (transform)', v: '0 (none)' },
    { k: 'NL,x / NL,y', v: '5 / 2' },
    { k: 'Lh / Rl', v: '0 / 1' },
    { k: 'Qpih / Fs / Rm', v: '0 / 0 / 0' },
  ],
});

/** Les sources JPEG XS : le flux ST 2110-22 du service (TR-08) et un flux MPEG-TS (TR-07). */
export function xsSources(svcs: Service[]): XsSource[] {
  const out: XsSource[] = [];
  for (const s of svcs) {
    const v = s.video;
    if (v?.codec !== 'JXS') continue;
    const f = s.flows.find((x) => x.essence === 'video' && x.role === 'Primary')!;
    const mbps = Math.round((f.pps * f.bytes * 8) / 1e6);
    out.push({
      id: s.id,
      name: s.name,
      transport: 'TR-08',
      head: `${s.name} · ST 2110-22 · RTP PT ${f.pt}`,
      nodes: [
        {
          id: 'sdp',
          name: 'SDP',
          groups: [
            {
              title: 'a=rtpmap / a=fmtp',
              rows: [
                { k: 'Encoding', v: 'jxsv/90000' },
                { k: 'packetmode / transmode', v: '0 / 1' },
                { k: 'profile', v: 'High444.12' },
                { k: 'level / sublevel', v: '2k-1 / Sublev3bpp' },
                { k: 'sampling', v: 'YCbCr-4:2:2' },
                { k: 'depth', v: '10' },
                { k: 'width / height', v: `${v.w} / ${v.h}` },
                { k: 'exactframerate', v: String(v.fps) },
                { k: 'TCS / colorimetry', v: `${v.transfer === 'pq' ? 'PQ' : v.transfer === 'hlg' ? 'HLG' : 'SDR'} / BT${v.gamut === '2020' ? '2020' : '709'}` },
                { k: 'SSN / TP', v: 'ST2110-22:2019 / 2110TPN' },
                { k: 'b=AS', v: `${mbps} Mbps` },
              ],
            },
          ],
        },
        {
          id: 'rtp',
          name: 'RTP payload header (RFC 9134)',
          groups: [
            {
              title: 'Last packet',
              rows: [
                { k: 'T / K / L', v: '1 / 0 / 0' },
                { k: 'I (interlaced)', v: '00 (progressive)' },
                { k: 'Packets per frame', v: String(Math.round(f.pps / v.fps)) },
              ],
            },
          ],
        },
        { id: 'cs', name: 'JPEG XS codestream', groups: [codestream(v.w, v.h, '3')] },
      ],
      foot: [
        { k: 'Source', v: `${f.src} → ${f.ip}:${f.port}` },
        { k: 'Transport', v: 'TR-08 (ST 2110-22)' },
      ],
    });
  }
  out.push({
    id: 'tr07',
    name: 'XS TR07 3',
    transport: 'TR-07',
    head: '5 · 4k XS TS · Service type: MPEG2 SD',
    nodes: [
      {
        id: 'v',
        pid: 502,
        name: 'JPEG XS Video',
        groups: [
          { title: 'JPEG XS Descriptor', rows: [{ k: 'Length', v: '27 bytes' }, { k: 'Version', v: '0' }] },
          {
            title: 'Video information',
            rows: [
              { k: 'Size', v: '3840x2160' },
              { k: 'Max bitrate', v: '2200 Mbps' },
              { k: 'Frame rate', v: '50' },
              { k: 'Interlaced mode', v: 'Progressive' },
              { k: 'Sampling characteristics', v: 'YCbCr 4:2:2' },
              { k: 'Bit depth', v: '10' },
            ],
          },
          codestream(3840, 2160, '4'),
        ],
      },
      { id: 'a', pid: 503, name: 'SMPTE ST 302 AES3 Audio', groups: [{ title: 'Audio', rows: [{ k: 'Channels', v: '2' }, { k: 'Bits per sample', v: '24' }, { k: 'Sampling rate', v: '48 kHz' }] }] },
      { id: 'anc', pid: 520, name: 'SMPTE ST 2038', groups: [{ title: 'Ancillary', rows: [{ k: 'Stream type', v: '0x06 (PES private)' }, { k: 'DID / SDID', v: '60/60 (ATC), 61/01 (CEA-708)' }] }] },
      {
        id: 'pmt',
        pid: 500,
        name: 'PMT',
        groups: [
          {
            title: 'Program map',
            rows: [
              { k: 'Program number', v: '5' },
              { k: 'PCR PID', v: '501' },
              { k: 'Version', v: '3' },
              { k: '502', v: 'stream_type 0x32 (JPEG XS)' },
              { k: '503', v: 'stream_type 0x06 (ST 302)' },
              { k: '520', v: 'stream_type 0x06 (ST 2038)' },
            ],
          },
        ],
      },
      {
        id: 'pcr',
        pid: 501,
        name: 'PCR',
        groups: [
          {
            title: 'Program clock reference',
            rows: [
              { k: 'Interval', v: '20.0 ms' },
              { k: 'Accuracy', v: '±12 ns' },
              { k: 'Discontinuities', v: '0' },
            ],
          },
        ],
      },
    ],
    foot: [
      { k: 'Transport Stream ID', v: '2' },
      { k: 'Provider', v: '10.150.100.31' },
    ],
  });
  return out;
}
