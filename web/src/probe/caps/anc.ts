// Registre des décodeurs ANC et métadonnées par transport (§6), tiré du catalogue. Chaque
// résultat garde l'identifiant brut, le résultat, le diagnostic et l'horodatage (ns, entier en
// texte). Décodage structurel : identification, longueurs, champs principaux. Même logique que
// src/caps/anc.rs, vérifiée sur catalog/fixtures/anc.json.
import { catalog as defaultCatalog } from './catalog';
import type { AncDecoderDef, Catalog, ProfileId, Proof } from './types';

export type AncKind = 'anc' | 'vbi' | 'st337' | 'sadm';
export interface AncInput {
  transport: string;
  kind: AncKind;
  /** ANC : DID (8 bits utiles) et SDID (absent : paquet de type 1). */
  did?: number;
  sdid?: number;
  /** Mots utiles (ANC, VBI, S-ADM : octets ; ST 337 : mots de wordLength bits). */
  data: number[];
  sd?: boolean;
  line?: number;
  wordLength?: 16 | 20 | 24;
  timestampNs: string;
}

export type AncOutcome = 'ok' | 'truncated' | 'error' | 'unknown' | 'unsupported';
export type Decoded = Record<string, string | number | boolean | string[]>;

export interface AncResult {
  raw: { did: number | null; sdid: number | null; line: number | null; length: number };
  decoder: string | null;
  family: string | null;
  proof: Proof | null;
  result: AncOutcome;
  diagnostic: string;
  timestampNs: string;
  decoded: Decoded;
}

const PCM_TRANSPORTS = ['AES67', 'ST2110-30', 'TR-10-3'];
const hex = (n: number) => n.toString(16).padStart(2, '0');

function find(c: Catalog, i: AncInput): AncDecoderDef | null {
  const ds = c.ancDecoders;
  switch (i.kind) {
    case 'anc':
      if (i.did === undefined) return null;
      if (i.sdid === undefined) return ds.find((d) => d.type1Dids?.includes(i.did!)) ?? null;
      return ds.find((d) => d.did === i.did && d.sdid === i.sdid) ?? null;
    case 'vbi':
      return ds.find((d) => d.kind === 'vbi') ?? null;
    case 'st337':
      return ds.find((d) => d.id === (PCM_TRANSPORTS.includes(i.transport) ? 'st337a' : 'st337')) ?? null;
    case 'sadm':
      return ds.find((d) => d.id === (i.transport === 'ST2110-41' ? 'sadm2127' : 'sadm2116')) ?? null;
  }
}

function hamming84(b: number): number {
  return ((b >> 1) & 1) | (((b >> 3) & 1) << 1) | (((b >> 5) & 1) << 2) | (((b >> 7) & 1) << 3);
}

function utf8(bytes: number[]): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

type Step = { result: AncOutcome; diagnostic: string; decoded?: Decoded };

const ST337_PREAMBLE: Record<number, [number, number]> = { 16: [0xf872, 0x4e1f], 20: [0x6f872, 0x54e1f], 24: [0x96f872, 0xa54e1f] };

function decodeSt337(c: Catalog, i: AncInput, annexA: boolean): Step {
  const wl = i.wordLength ?? 16;
  const pre = ST337_PREAMBLE[wl];
  if (!pre) return { result: 'error', diagnostic: 'bad_word_length' };
  const w = i.data;
  for (let k = 0; k + 1 < w.length; k++) {
    if (w[k] !== pre[0] || w[k + 1] !== pre[1]) continue;
    if (k + 3 >= w.length) return { result: 'truncated', diagnostic: 'preamble_cut' };
    const pc = w[k + 2], pd = w[k + 3];
    const type = pc & 0x1f;
    const name = c.st337DataTypes.find((t) => t.type === type)?.name;
    const need = Math.ceil(pd / wl);
    const have = w.length - (k + 4);
    const decoded: Decoded = { dataType: type, payloadBits: pd, wordLength: wl, annexA };
    if (name) decoded.name = name;
    if (have < need) return { result: 'truncated', diagnostic: 'burst_cut', decoded };
    if (!name) return { result: 'unknown', diagnostic: 'unknown_data_type', decoded };
    return { result: 'ok', diagnostic: annexA ? 'annex_a_non_standard' : 'ok', decoded };
  }
  return { result: 'unknown', diagnostic: 'no_preamble' };
}

function decodeSadm(bytes: number[]): Step {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return { result: 'ok', diagnostic: 'gzip_not_inflated', decoded: { compressed: true } };
  const text = new TextDecoder('utf-8').decode(new Uint8Array(bytes));
  if (!text.includes('<frame')) return { result: 'unknown', diagnostic: 'not_sadm' };
  if (!text.includes('</frame>')) return { result: 'truncated', diagnostic: 'frame_not_closed' };
  const programmes = [...text.matchAll(/audioProgrammeID="([^"]*)"/g)].map((m) => m[1]);
  return { result: 'ok', diagnostic: 'ok', decoded: { compressed: false, programmes } };
}

function decodeTeletext(b: number[]): Step {
  if (b.length >= 3 && (b[0] !== 0x55 || b[1] !== 0x55 || b[2] !== 0x27)) return { result: 'unknown', diagnostic: 'no_framing_code' };
  if (b.length < 45) return { result: 'truncated', diagnostic: 'short_line' };
  const a = hamming84(b[3]), bb = hamming84(b[4]);
  const mag = a & 7;
  return { result: 'ok', diagnostic: 'ok', decoded: { magazine: mag === 0 ? 8 : mag, row: (a >> 3) | (bb << 1) } };
}

function decodeAncPacket(d: AncDecoderDef, i: AncInput): Step {
  const u = i.data;
  const short = (n: number): Step | null => (u.length < n ? { result: 'truncated', diagnostic: `udw_${u.length}_of_${n}` } : null);
  switch (d.id) {
    case 'atc': {
      const s = short(16);
      if (s) return s;
      const nib = (k: number, mask: number) => (u[k] >> 4) & mask;
      const digits = [nib(14, 3), nib(12, 15), nib(10, 7), nib(8, 15), nib(6, 7), nib(4, 15), nib(2, 3), nib(0, 15)];
      if (digits.some((x) => x > 9)) return { result: 'error', diagnostic: 'invalid_bcd' };
      const t = digits.map(String);
      return { result: 'ok', diagnostic: 'ok', decoded: { timecode: `${t[0]}${t[1]}:${t[2]}${t[3]}:${t[4]}${t[5]}:${t[6]}${t[7]}` } };
    }
    case 'cdp': {
      if (u.length >= 2 && (u[0] !== 0x96 || u[1] !== 0x69)) return { result: 'error', diagnostic: 'bad_cdp_identifier' };
      const s = short(3);
      if (s) return s;
      if (u.length < u[2]) return { result: 'truncated', diagnostic: 'cdp_length' };
      return { result: 'ok', diagnostic: 'ok', decoded: { cdpLength: u[2] } };
    }
    case 'cea608': {
      const s = short(3);
      if (s) return s;
      return { result: 'ok', diagnostic: 'ok', decoded: { field: (u[0] & 0x80) !== 0 ? 1 : 2, cc1: u[1] & 0x7f, cc2: u[2] & 0x7f } };
    }
    case 'st352': {
      const s = short(4);
      if (s) return s;
      return { result: 'ok', diagnostic: 'ok', decoded: { payloadId: u.slice(0, 4).map(hex).join('') } };
    }
    case 'scte104': {
      const s = short(5);
      if (s) return s;
      const size = (u[3] << 8) | u[4];
      if (u.length - 1 < size) return { result: 'truncated', diagnostic: 'message_size' };
      return { result: 'ok', diagnostic: 'ok', decoded: { opId: hex(u[1]) + hex(u[2]), messageSize: size } };
    }
    case 'afd': {
      const s = short(8);
      if (s) return s;
      return { result: 'ok', diagnostic: 'ok', decoded: { afd: (u[0] >> 3) & 0xf, wide: ((u[0] >> 2) & 1) === 1 } };
    }
    case 'op47': {
      if (u.length >= 2 && (u[0] !== 0x51 || u[1] !== 0x15)) return { result: 'error', diagnostic: 'bad_identifier' };
      const s = short(3);
      if (s) return s;
      if (u.length < u[2]) return { result: 'truncated', diagnostic: 'sdp_length' };
      return { result: 'ok', diagnostic: 'ok', decoded: { length: u[2] } };
    }
    case 'service_id': {
      const s = short(1);
      if (s) return s;
      const t = utf8(u);
      return t === null ? { result: 'error', diagnostic: 'invalid_utf8' } : { result: 'ok', diagnostic: 'ok', decoded: { serviceId: t } };
    }
    case 'st272': {
      const control = i.did! >= 0xec && i.did! <= 0xef;
      const group = control ? 0xef - i.did! + 1 : i.did! >= 0xf8 ? Math.floor((0xff - i.did!) / 2) + 1 : 0;
      if (control) return short(11) ?? { result: 'ok', diagnostic: 'ok', decoded: { group, control } };
      if (u.length === 0 || u.length % 3 !== 0) return { result: 'truncated', diagnostic: 'sample_words' };
      return { result: 'ok', diagnostic: 'ok', decoded: { group, control, samples: u.length / 3 } };
    }
    case 'st299': {
      const control = i.did! <= 0xe3;
      const group = control ? 0xe3 - i.did! + 1 : 0xe7 - i.did! + 1;
      return short(control ? 11 : 24) ?? { result: 'ok', diagnostic: 'ok', decoded: { group, control } };
    }
    default:
      return short(d.minUdw ?? 1) ?? { result: 'ok', diagnostic: 'identified', decoded: {} };
  }
}

export function decodeAnc(i: AncInput, profile: ProfileId, c: Catalog = defaultCatalog): AncResult {
  const raw = { did: i.did ?? null, sdid: i.sdid ?? null, line: i.line ?? null, length: i.data.length };
  const base = { raw, timestampNs: i.timestampNs, decoded: {} as Decoded };
  if (!/^[0-9]+$/.test(i.timestampNs)) return { ...base, decoder: null, family: null, proof: null, result: 'error', diagnostic: 'invalid_timestamp' };
  const d = find(c, i);
  if (!d) return { ...base, decoder: null, family: null, proof: null, result: 'unknown', diagnostic: i.kind === 'anc' ? 'unregistered_did' : 'no_decoder' };
  const p = d.profiles[profile];
  const head = { ...base, decoder: d.id, family: d.family, proof: p?.proof ?? null };
  if (!p || !p.transports.includes(i.transport)) return { ...head, result: 'unsupported', diagnostic: 'transport_not_listed' };
  if (d.scope === 'sd' && i.sd === false) return { ...head, result: 'unsupported', diagnostic: 'sd_only' };
  if (d.scope === 'hd' && i.sd === true) return { ...head, result: 'unsupported', diagnostic: 'hd_only' };
  const step = i.kind === 'vbi' ? decodeTeletext(i.data) : i.kind === 'st337' ? decodeSt337(c, i, d.id === 'st337a') : i.kind === 'sadm' ? decodeSadm(i.data) : decodeAncPacket(d, i);
  return { ...head, result: step.result, diagnostic: step.diagnostic, decoded: step.decoded ?? {} };
}
