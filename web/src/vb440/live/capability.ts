// Le point d'accroche des capacités : ce qu'un instrument peut faire dans la source choisie.
// Chaque instrument de la vue est rapporté à une opération du catalogue (catalog/vb440.catalog.json)
// et évalué par evaluateCapability avec le profil actif et le runtime du serveur (GET /api/caps),
// complété par ce que la machine dit d'elle-même (GET /api/instrument/runtime : Core, MXL,
// capture brute, heure d'arrivée par paquet). Les vues ne lisent que `capability(id, mode, runtime)`.
// Les données par paquet (analyseur passif de Probe) : feeds/*.ts.
import { useEffect, useState } from 'react';
import { catalog, evaluateCapability, defaultProfile, type CapabilityProfile, type CapabilityRequest, type CapsSnapshot, type Runtime as CapsRuntime, type Status } from '../../probe/caps';
import { api } from '../../api';
import type { Mode } from './feed';

export type CapStatus = 'available' | 'notImplemented' | 'unavailable' | 'notMeasured';
export interface Cap {
  status: CapStatus;
  /** La raison, montrée là où l'instrument est désactivé. */
  reason?: string;
  /** Le statut du catalogue (absent en DEMO et en REPLAY). */
  catalog?: Status;
}

/** Ce que la machine dit d'elle-même (/api/instrument/runtime). */
export interface Runtime {
  core: boolean;
  mxl: boolean;
  capture: { ok: boolean; reason?: string | null };
  /** L'heure d'arrivée de chaque paquet (analyseur passif : CAP_NET_RAW, noyau qui voit les paquets). */
  packets?: { ok: boolean; reason?: string | null };
  captureStore?: number;
  captureUsed?: number;
}

/** Ce que la machine apporte : Core, MXL, capture brute, heure d'arrivée par paquet. */
type Need = 'core' | 'mxl' | 'capture' | 'packet_timestamps';

interface Entry {
  /** L'opération du catalogue ; absente : seulement les besoins de la machine (`local`), sinon
   *  non implémenté. */
  req?: CapabilityRequest;
  /** Une fonction de l'interface ou de Probe, hors catalogue : disponible si la machine suit. */
  local?: boolean;
  needs?: Need[];
  /** Le motif quand un besoin de la machine manque (sinon celui du besoin). */
  missing?: string;
  /** Le motif quand l'opération n'est pas implémentée. */
  ni?: string;
  /** Matériel absent : une mesure en tableau dit « non mesuré ». */
  measured?: boolean;
}

const VIDEO = { codec: 'uncompressed', width: 1920, height: 1080, scan: 'progressive', rate: '50', rateUnit: 'frames', sampling: 'YCbCr-4:2:2', bitDepth: 10 } as const;
const detect = (transport: string): CapabilityRequest => ({ operation: 'detection', transport });
const ANALYSIS_31: CapabilityRequest = { operation: 'analysis', transport: 'ST2110-31' };

/** Les instruments de la vue → le catalogue. */
export const ENTRIES: Record<string, Entry> = {
  status: { req: detect('ST2110-20'), needs: ['core'] },
  'network.flows': { req: detect('ST2110-20'), needs: ['core'] },
  'network.flows.iat': { req: { operation: 'analysis', transport: 'ST2110-30' }, needs: ['core', 'packet_timestamps'], measured: true },
  'network.capture': { req: detect('ST2110-20'), needs: ['capture'] },
  'network.timing.ptp': { req: detect('ST2110-20'), needs: ['core'] },
  'network.timing.rtp': { req: detect('ST2110-20'), needs: ['core'] },
  'network.timing.st2110-21': { req: { operation: 'analysis', transport: 'ST2110-20', video: VIDEO }, needs: ['core', 'packet_timestamps'], measured: true },
  'network.timing.neighbors': { local: true, needs: ['capture'] },
  'network.events': { req: detect('ST2110-20'), needs: ['core'] },
  'packet.counters': { req: detect('ST2110-20'), needs: ['core'] },
  'packet.cloud': { req: { operation: 'analysis', transport: 'ST2110-20', redundant: true, video: VIDEO }, needs: ['core', 'packet_timestamps'] },
  'packet.differential': { req: { operation: 'analysis', transport: 'ST2110-20', redundant: true, video: VIDEO }, needs: ['core', 'packet_timestamps'] },
  'video.scopes': { req: { operation: 'preview', transport: 'ST2110-20', video: VIDEO }, needs: ['mxl'] },
  'video.hdr': { req: { operation: 'preview', transport: 'ST2110-20', video: VIDEO }, needs: ['mxl'] },
  'video.cc': { req: { operation: 'decode', transport: 'ST2110-40', anc: { standard: 'CEA-608' } }, needs: ['mxl', 'core'] },
  'video.jxs': { req: { operation: 'analysis', transport: 'TR-08', video: { ...VIDEO, codec: 'JPEG-XS' } }, needs: ['packet_timestamps'] },
  'video.jxs.image': { local: true, needs: ['mxl'], missing: 'The JPEG XS picture comes from the Core (MXL)' },
  'video.avsync': { req: { operation: 'preview', transport: 'ST2110-20', video: VIDEO }, needs: ['mxl'] },
  'video.canvas': { local: true },
  'audio.meters': { req: { operation: 'audio_measure', transport: 'ST2110-30', audio: { codec: 'PCM', bitDepth: 24, sampleRate: 48000, channels: 2, layout: 'stereo' } }, needs: ['core'] },
  'audio.ed2': { req: { operation: 'decode', transport: 'ST2110-31', anc: { standard: 'ST 337' } }, needs: ['packet_timestamps'] },
  'audio.ed2.decode': { req: { operation: 'decode', transport: 'ST2110-31', audio: { codec: 'ED2', sampleRate: 48000 } }, missing: 'Dolby E / ED2 audio decoding needs a Dolby licence' },
  'audio.ed2.stream': { req: ANALYSIS_31, needs: ['packet_timestamps'] },
  'audio.sadm': { req: { operation: 'decode', transport: 'ST2110-31', anc: { standard: 'ST 2116' } }, needs: ['packet_timestamps'] },
  'audio.sadm.41': { req: { operation: 'decode', transport: 'ST2110-41', anc: { standard: 'ST 2127-2' } }, needs: ['packet_timestamps'] },
  'anc.packets': { req: detect('ST2110-40'), needs: ['core'] },
  'anc.packets.decoded': { req: { operation: 'decode', transport: 'ST2110-40', anc: { standard: 'ST 12-1' } }, needs: ['packet_timestamps'] },
  'anc.srlive': { req: { operation: 'decode', transport: 'ST2110-40', anc: { standard: 'SR Live' } }, needs: ['packet_timestamps'] },
  'anc.widgets': { local: true },
};

/** Les instruments relus d'un enregistrement (REPLAY) : les mesures de flux et le PTP seulement. */
const REPLAY = new Set(['status', 'network.flows', 'network.timing.ptp', 'network.timing.rtp', 'packet.counters']);

const NEED_REASON: Record<Need, string> = {
  core: 'The Core does not answer',
  mxl: 'MXL is not available',
  capture: 'Capture is not possible here',
  packet_timestamps: 'Per-packet arrival times are not available here',
};

// ---------- L'état connu : le profil et le runtime du serveur, la machine ----------

let caps: { snap: CapsSnapshot; at: number } | null = null;
let machine: Runtime | null = null;

/** Le dernier GET /api/caps (le profil actif, ce que le serveur déclare). */
export function setCapsSnapshot(s: CapsSnapshot | null, at = Date.now()) {
  caps = s ? { snap: s, at } : null;
}

/** Le dernier GET /api/instrument/runtime. */
export function setMachine(rt: Runtime | null) {
  if (rt) machine = rt;
}

export function activeProfile(): CapabilityProfile {
  return caps?.snap.active ?? defaultProfile();
}

/** Les moyens présents : ceux du serveur, corrigés par la machine. Inconnus : présumés là. */
function features(rt: Runtime | null): Set<string> {
  const f = new Set(caps?.snap.runtime.features ?? []);
  const m = rt ?? machine;
  const facts: [Need, boolean | undefined][] = [
    ['core', m?.core],
    ['mxl', m?.mxl],
    ['capture', m?.capture.ok],
    ['packet_timestamps', m?.packets?.ok],
  ];
  for (const [k, v] of facts) {
    if (v === undefined ? !caps : v) f.add(k);
    else if (v === false) f.delete(k);
  }
  return f;
}

const MAP: Record<Status, CapStatus> = {
  admissible: 'available',
  to_confirm: 'available',
  not_implemented: 'notImplemented',
  hardware_missing: 'unavailable',
  option_missing: 'unavailable',
  out_of_profile: 'unavailable',
  undocumented: 'unavailable',
};

/** Un instrument en LIVE : le catalogue d'abord (profil, option), puis la machine, puis le code. */
export function liveCap(id: string, rt: Runtime | null): Cap {
  const e = ENTRIES[id];
  if (!e) return { status: 'notImplemented', reason: 'Not implemented', catalog: 'not_implemented' };
  const f = features(rt);
  if (!e.req) {
    if (!e.local) return { status: 'notImplemented', reason: e.ni ?? 'Not implemented', catalog: 'not_implemented' };
    const miss = (e.needs ?? []).find((n) => !f.has(n));
    if (!miss) return { status: 'available', catalog: 'admissible' };
    return { status: e.measured ? 'notMeasured' : 'unavailable', reason: needReason(miss, rt, e), catalog: 'hardware_missing' };
  }
  const runtime: CapsRuntime = {
    provenance: 'LIVE',
    connected: true,
    fresh: true,
    options: caps?.snap.runtime.options,
    features: [...f],
    implemented: caps?.snap.runtime.implemented,
  };
  const r = evaluateCapability(e.req, activeProfile(), runtime, catalog);
  let status: Status = r.status;
  let reason: string | undefined;
  const missing = (e.needs ?? []).find((n) => !f.has(n));
  // La machine ne change rien à un refus du profil ou d'une option.
  if (missing && ['admissible', 'to_confirm', 'hardware_missing', 'not_implemented'].includes(status)) {
    status = 'hardware_missing';
    reason = needReason(missing, rt, e);
  } else if (status === 'hardware_missing') reason = e.missing ?? 'Hardware not present';
  else if (status === 'not_implemented') reason = e.ni ?? 'Not implemented';
  else if (status === 'option_missing') {
    const o = r.reasons.find((x) => x.code === 'option_missing' || x.code === 'option_not_declared')?.detail;
    reason = o ? `Option ${o} is not active` : 'Option not active';
  } else if (status === 'out_of_profile' || status === 'undocumented') reason = 'Not in the active profile';
  const cs = status === 'hardware_missing' && e.measured ? 'notMeasured' : MAP[status];
  return { status: cs, reason, catalog: status };
}

/** Le motif d'un besoin de la machine qui manque : celui que la machine donne, sinon celui de
 *  l'instrument, sinon le motif générique. */
function needReason(n: Need, rt: Runtime | null, e: Entry): string {
  const m = rt ?? machine;
  if (n === 'capture' && m?.capture.reason) return m.capture.reason;
  if (n === 'packet_timestamps' && m?.packets?.reason) return m.packets.reason;
  return e.missing ?? NEED_REASON[n];
}

let lookup = (id: string, mode: Mode, rt: Runtime | null): Cap => {
  if (mode === 'demo') return { status: 'available' };
  if (mode === 'replay') return REPLAY.has(id) ? { status: 'available' } : { status: 'unavailable', reason: 'Not in the recording' };
  return liveCap(id, rt);
};

/** Branche une autre source de capacités. */
export function setCapabilitySource(f: typeof lookup) {
  lookup = f;
}

export function capability(id: string, mode: Mode, rt: Runtime | null = null): Cap {
  return lookup(id, mode, rt);
}

/** Tient le profil actif et le runtime du serveur à jour (GET /api/caps toutes les 10 s). */
export function useCapabilities(on: boolean, rt: Runtime | null): CapsSnapshot | null {
  const [snap, setSnap] = useState<CapsSnapshot | null>(caps?.snap ?? null);
  setMachine(rt);
  useEffect(() => {
    if (!on) return;
    let alive = true;
    const load = () =>
      api<CapsSnapshot>('GET', '/api/caps').then(
        (s) => {
          if (!alive) return;
          setCapsSnapshot(s);
          setSnap(s);
        },
        () => undefined,
      );
    void load();
    const t = setInterval(load, 10_000);
    const reload = () => void load();
    window.addEventListener(PROFILE_EVENT, reload);
    return () => {
      alive = false;
      clearInterval(t);
      window.removeEventListener(PROFILE_EVENT, reload);
    };
  }, [on]);
  return snap;
}

const PROFILE_EVENT = 'probe-caps-profile';

/** Change le profil actif (administrateurs) et relit /api/caps. */
export async function saveProfile(p: CapabilityProfile): Promise<void> {
  await api('PUT', '/api/caps/profile', p);
  window.dispatchEvent(new Event(PROFILE_EVENT));
}
