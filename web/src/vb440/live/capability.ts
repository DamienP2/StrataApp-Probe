// Le point d'accroche des capacités : ce qu'un instrument peut faire dans la source choisie.
// Pour l'instant une table locale (ce que le backend de Probe mesure vraiment en LIVE) ; le
// catalogue de capacités (evaluateCapability, /api/caps) se branchera ici en remplaçant `lookup`,
// sans toucher aux vues : elles ne lisent que `capability(id, mode, runtime)`.
import type { Mode } from './feed';

export type CapStatus = 'available' | 'notImplemented' | 'unavailable' | 'notMeasured';
export interface Cap {
  status: CapStatus;
  /** La raison, montrée là où l'instrument est désactivé. */
  reason?: string;
}

/** Ce que la machine dit d'elle-même (/api/instrument/runtime). */
export interface Runtime {
  core: boolean;
  mxl: boolean;
  capture: { ok: boolean; reason?: string | null };
  captureStore?: number;
  captureUsed?: number;
}

const NI = (reason: string): Cap => ({ status: 'notImplemented', reason });
const OK: Cap = { status: 'available' };

/** Les instruments en LIVE. Absent de la table : non implémenté. */
const LIVE: Record<string, Cap> = {
  status: OK,
  'network.flows': OK,
  'network.flows.iat': { status: 'notMeasured', reason: 'The Core does not time each packet' },
  'network.capture': OK,
  'network.timing.ptp': OK,
  'network.timing.rtp': OK,
  'network.timing.st2110-21': NI('VRX, CMax and TRO need per-packet arrival times'),
  'network.timing.neighbors': NI('Neighbour PTP clocks are not reported by the Core'),
  'network.events': OK,
  'packet.counters': OK,
  'packet.cloud': NI('Per-packet arrival on both paths is not reported by the Core'),
  'packet.differential': NI('Per-packet arrival on both paths is not reported by the Core'),
  'video.scopes': OK,
  'video.hdr': OK,
  'video.cc': OK,
  'video.jxs': NI('JPEG XS (TR-07, TR-08) is not decoded'),
  'video.avsync': OK,
  'video.canvas': NI('Canvas layouts run on DEMO only'),
  'audio.meters': OK,
  'audio.ed2': NI('Dolby E / ED2 is not decoded'),
  'audio.sadm': NI('S-ADM is not decoded'),
  'anc.packets': OK,
  'anc.srlive': NI('SR Live metadata is not decoded'),
  'anc.widgets': NI('The Widglets API is not served'),
};

/** Les instruments relus d'un enregistrement (REPLAY) : les mesures de flux et le PTP seulement. */
const REPLAY = new Set(['status', 'network.flows', 'network.timing.ptp', 'network.timing.rtp', 'packet.counters']);

/** La table locale ; à remplacer par le catalogue. */
let lookup = (id: string, mode: Mode, rt: Runtime | null): Cap => {
  if (mode === 'demo') return OK;
  if (mode === 'replay') return REPLAY.has(id) ? OK : { status: 'unavailable', reason: 'Not in the recording' };
  if (id === 'network.capture' && rt && !rt.capture.ok) return { status: 'unavailable', reason: rt.capture.reason ?? 'Capture is not possible here' };
  if (id.startsWith('video.') && rt && !rt.mxl) return { status: 'unavailable', reason: 'MXL is not available' };
  return LIVE[id] ?? NI('Not implemented');
};

/** Branche une autre source de capacités (le catalogue). */
export function setCapabilitySource(f: typeof lookup) {
  lookup = f;
}

export function capability(id: string, mode: Mode, rt: Runtime | null = null): Cap {
  return lookup(id, mode, rt);
}
