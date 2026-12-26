// Santé › Mires et analyse › Sonde : n'importe quelle source du serveur, mesurée comme par un
// appareil de mesure. L'image et le son en temps réel (lus dans une balise vidéo, l'écoute part
// toute seule comme dans LiveCut), les informations en surimpression, les scopes calculés sur
// l'image affichée, la sonie, la phase, le spectre, le calage, l'historique et le journal ; la
// mosaïque de toutes les sources ; le réseau ; l'historique détaillé.
import { useEffect, useRef, useState } from 'react';
import { AudioLines, Boxes, Cast, MonitorPlay, Radio, TvMinimal, Waves } from 'lucide-react';
import { Dropdown, VU_LED, VU_SCALE, dbPos, t } from '@strata/ui';
import { friendly } from '../errors';
import { type Gamut, type Transfer } from './grade';

// ---------- Les données du Core ----------

export interface Source {
  key: string;
  label: string;
  kind: 'sdi' | '2110' | 'audio' | 'stream' | 'ndi' | 'pattern' | 'mxl';
  way: 'in' | 'out' | 'app';
  video?: string | null;
  audio: string[];
  data?: string | null;
  /** Le logo donné dans le Core. */
  logo?: string;
  /** ST 2110 reçu : le nom de l'émetteur et sa norme (« CAM 1 (2110-20) »). */
  sender?: string;
  /** Écrite par une appli (`way` = `app`) : le nom de l'appli ; le libellé est « <appli> · <flux> ». */
  app?: string;
  /** Une entrée UDP ou RTP multicast : son flux d'origine. */
  raw?: string;
}

/** L'appli qui écrit une source (`way` = `app`) : donnée par le Core, sinon tirée du libellé
 *  « <appli> · <flux> ». */
export function appOf(s: Pick<Source, 'way' | 'label' | 'app'>): string | undefined {
  if (s.way !== 'app') return undefined;
  if (s.app) return s.app;
  const i = s.label.indexOf(' · ');
  return i > 0 ? s.label.slice(0, i) : undefined;
}
/** Le nom d'une source à côté de son type : pour une source d'appli, le flux seul (l'appli est
 *  son type). */
export function nameOf(s: Pick<Source, 'way' | 'label' | 'app'>): string {
  const app = appOf(s);
  return app && s.label.startsWith(`${app} · `) ? s.label.slice(app.length + 3) : s.label;
}
/** L'émetteur ST 2110 reçu, sans la norme (« CAM 1 (2110-20) » → « CAM 1 »). */
export const senderOf = (s: Pick<Source, 'sender'>) => s.sender?.replace(/\s*\((?:ST )?2110-\d+\)$/, '') || undefined;

/** Le logo d'une source (donné dans le Core), s'il y en a un. */
export function SrcLogo({ s, size = 18 }: { s: Pick<Source, 'logo'>; size?: number }) {
  return s.logo ? <img className="pb-src-logo" src={s.logo} alt="" style={{ width: size, height: size }} /> : null;
}

export interface EpgEvent {
  name: string;
  text: string;
  start: number;
  duration: number;
}

/** L'état d'une source, décidé par le serveur (analyze/health.rs) : l'interface ne fait que le lire. */
export type Health = 'idle' | 'ok' | 'warn' | 'error';

/** Un compteur sur les cinq dernières minutes (`recent`) et depuis l'ouverture ou la remise à zéro. */
export type Tallies<K extends string> = Partial<Record<K, number | null>>;

export interface Alarm {
  code: string;
  level: 'warn' | 'error' | 'info';
  s: number;
  args: Record<string, unknown>;
}

export interface IoStatus {
  state: string;
  format?: string | null;
  frames: number;
  packets: number;
  lost: number;
  unrecovered: number;
  /** Par réseau (rouge, bleu) : paquets reçus, manquants, débit de la dernière seconde (Mb/s). */
  legs: { packets: number; lost: number; mbps?: number | null }[];
  /** Les pertes des dernières minutes (`ip.recentS`), et depuis l'ouverture ou la remise à zéro : les compteurs ci-dessus sont ceux du Core. */
  recent?: { lost: number; unrecovered: number; legs: number[]; legPackets?: number[] };
  total?: { lost: number; unrecovered: number; legs: number[] };
  rtpLateUs?: number | null;
  rtpLateMinUs?: number | null;
  rtpLateMaxUs?: number | null;
  mbps?: number | null;
  mbpsMin?: number | null;
  mbpsMax?: number | null;
  pps?: number | null;
  ppsMin?: number | null;
  ppsMax?: number | null;
  wrongSsrc?: number;
  wrongPt?: number;
  redundant?: number;
  error?: string | null;
}

/** Une ligne de sous-titres en place. */
export interface CcLine {
  row: number;
  col: number;
  text: string;
}

export interface Loud {
  momentary?: number | null;
  shortTerm?: number | null;
  integrated?: number | null;
  lra?: number | null;
  truePeak?: number | null;
}

export interface State {
  starting?: boolean;
  /** La réception n'est pas encore stable (elle part, ou le Core vient de relancer sa lecture). */
  settling?: boolean;
  /** Un récepteur 2110 que le contrôleur NMOS a débranché. */
  disconnected?: boolean;
  source?: Source;
  format?: string | null;
  /** Ce que la sonde a compté dans le flux : images laissées vides par l'écrivain, images pas regardées (sonde en retard), sauts de la lecture du son ; `live` : le lecteur de l'image en direct. */
  fluidity?: { holes: number; skipped: number; underruns: number; recent?: { holes: number; skipped: number; underruns: number }; live?: { repeated: number; underruns: number; skipped: number } } | null;
  video?: { luma: number; black: boolean; gamut: number } | null;
  frozen?: number | null;
  /** La source n'a pas de son du tout (pas d'essence audio, ou vide) : ni vumètres ni alarme. */
  soundless?: boolean;
  audio?: {
    levels: { peak: number; rms: number }[];
    /** Chaque canal muet en ce moment (sous -60 dBFS). */
    silent?: boolean[];
    loudness: { momentary?: number | null; shortTerm?: number | null; integrated?: number | null; lra?: number | null; truePeak?: number | null; channels: number[] };
    phase?: number | null;
    /** Les programmes multicanaux (5.1, 7.1) : leur sonie, la corrélation de leurs canaux voisins. */
    programmes?: { first: number; loudness: Loud; phases: (number | null)[] }[];
    spectrum: number[];
    gonio: [number, number][];
  } | null;
  lipsync?: { offset?: number | null; detected: boolean; channels?: (number | null)[] };
  data?: { timecode?: string | null; captions: boolean; ccText?: string[]; cc?: Partial<Record<'608' | '708' | 'op47', CcLine[]>>; afd?: number | null; scte104?: string | null };
  alarms?: Alarm[];
  health?: Health;
  /** Compteurs et événements remis à zéro : quand (ms). */
  zeroed?: number | null;
  /** Sans défaut en cours : depuis quand (ms). */
  okSince?: number | null;
  solo?: number[];
  /** Les niveaux par tranches de 20 ms, datés (e : index MXL qui suit la tranche ; p : crête dB ; m : moyenne des carrés). */
  frames?: { e: number; p: number[]; m: number[] }[];
  /** L'horloge du flux joué : [temps dans le flux (s), index MXL du son à cet instant]. */
  clock?: [number, number][];
  receiver?: { state: string; format?: string | null; frames: number; fps: number; channels: number; repeated: number; recent?: Tallies<'repeated'>; total?: Tallies<'repeated'>; error?: string | null } | null;
  stream?: { state: string; source: string[]; format?: string | null; frames: number; fps: number; audio: boolean; decoder?: string | null; restarts: number; error?: string | null; bufferMs: number; repeated: number; dropped: number; recent?: Tallies<'repeated' | 'dropped' | 'restarts'>; total?: Tallies<'repeated' | 'dropped' | 'restarts'>; service?: string | null; provider?: string | null; epg?: { now?: EpgEvent | null; next?: EpgEvent | null } | null; srt?: SrtLink | null } | null;
  /** Le transport d'un flux réseau (MPEG-TS), lu sur le relais du Core. */
  ts?: Transport | null;
  ip?: {
    redundant: boolean;
    /** La fenêtre des pertes récentes, en secondes. */
    recentS?: number;
    ptp: { running: boolean; locked: boolean; portState?: string | null; grandmaster?: string | null; offsetNs?: number | null; jitterNs?: number | null; domain: number; message?: string | null };
    flows: { id: string; name: string; sender?: string | null; standard?: string; essence: string; red: string; blue?: string | null; io?: IoStatus | null }[];
  };
}

/** Le lien SRT d'une entrée que le Core reçoit lui-même (libsrt), mesuré chaque seconde. */
export type SrtCount = 'lost' | 'retransmitted' | 'dropped' | 'belated' | 'undecrypted';
export interface SrtLink {
  mode: 'caller' | 'listener' | 'rendezvous';
  state: 'connecting' | 'listening' | 'connected';
  error?: string | null;
  peer?: string | null;
  streamId?: string | null;
  peerVersion?: string | null;
  connectedSince?: number | null;
  connections: number;
  encryption?: string | null;
  rttMs: number;
  rateMbps: number;
  linkMbps: number;
  latencyMs: number;
  bufferMs: number;
  received: number;
  lost: number;
  retransmitted: number;
  dropped: number;
  belated: number;
  undecrypted: number;
  recent?: Tallies<SrtCount>;
  total?: Tallies<SrtCount>;
  history: { t: number; rttMs: number; mbps: number; lost: number; retransmitted: number; dropped: number; bufferMs: number }[];
}

export interface Transport {
  connected: boolean;
  /** Le flux d'origine (multicast, tel qu'il arrive) ; sinon la copie remultiplexée par le Core. */
  original?: boolean;
  error?: string | null;
  mbps?: number;
  nullPct?: number;
  packets?: number;
  recentS?: number;
  programs?: { number: number; pmtPid: number; pcrPid?: number | null; service?: string | null; provider?: string | null; streams: { pid: number; type: number; codec: string; kind: string; lang?: string | null }[] }[];
  pids?: { pid: number; codec: string; kind: string; lang?: string | null; mbps: number; packets: number; cc: number; pcr: boolean; scrambled: boolean; missing: boolean }[];
  checks?: { id: string; priority: number; total: number; recent?: number | null; agoS?: number | null }[];
}

export interface Event {
  id: number;
  t: number;
  level: 'info' | 'warn' | 'error';
  code: string;
  args: Record<string, unknown>;
}

export interface History {
  end?: number | null;
  /** Les secondes entre deux valeurs (1 par défaut ; plus sur 6 h ou 24 h). */
  step?: number;
  length: number;
  series: Record<string, (number | null)[]>;
  states: number[];
  events: Event[];
  total: number;
  errors: number;
  warnings: number;
  watched: boolean;
}

export interface Overview {
  sources: { source: Source; format?: string | null; picture: boolean; levels: number[]; integrated?: number | null; timecode?: string | null; lipsync?: number | null; alarms: Alarm[]; health?: Health; watched: boolean; settling?: boolean; disconnected?: boolean }[];
}

/** « Réception en cours » : une source qui part, ou dont le Core vient de reprendre la lecture.
 * Un panneau le dit sur son image, qui va et vient pendant ce temps. */
export function Receiving({ off = false }: { off?: boolean }) {
  // Débranchée par le contrôleur NMOS : « Non connecté », sans rotation.
  if (off)
    return (
      <div className="pb-rx" role="status">
        {t('Not connected')}
      </div>
    );
  return (
    <div className="pb-rx" role="status">
      <i className="pb-rx-spin" />
      {t('Reception in progress')}
    </div>
  );
}

export type View = 'inst' | 'mosaic' | 'net' | 'hist';

export const enc = encodeURIComponent;

/** Un flux reçu sur les deux réseaux (SMPTE 2022-7). */
export const redundant = (io: IoStatus | null | undefined) => (io?.legs?.length ?? 0) >= 2;

/** En 2022-7, le réseau `i` ne reçoit rien (l'autre, si) : MTL y compte chaque paquet comme manquant. */
export function deadLeg(io: IoStatus | null | undefined, i: number): boolean {
  if (!io || !redundant(io)) return false;
  if ((io.legs[i]?.packets ?? 0) === 0) return true;
  const p = io.recent?.legPackets;
  return !!p && p[i] === 0 && p.some((n) => n > 0);
}

/** Les paquets perdus d'un flux sur les dernières minutes : ceux qui ont vraiment manqué, une fois
 *  les réseaux réunis (`lost` du Core compte aussi ceux qui arrivent en désordre). */
export const lostOf = (io: IoStatus | null | undefined): number => io?.recent?.unrecovered ?? 0;
export const KIND: Record<Source['kind'], string> = { sdi: 'SDI', '2110': 'ST 2110', audio: 'ST 2110', stream: 'Network stream', ndi: 'NDI', pattern: 'Test patterns', mxl: 'App' };
/** Le type d'une source, tel qu'on le range dans la liste. */
export const typeOf = (s: Source) => (s.way === 'app' ? (appOf(s) ?? t('App')) : s.key.startsWith('aes67/') ? 'AES67' : s.key.startsWith('ndi-in/') || s.kind === 'ndi' ? 'NDI' : t(KIND[s.kind]));
/** Le type d'une source à côté de son nom (barre du bas, titre) : 2110, SDI, NDI, AES67, mire,
 *  l'appli qui l'écrit ; pour un flux réseau, ce que le serveur en dit (`types` : SRT, HLS, UDP,
 *  TS). */
export const badgeOf = (s: Source, types?: Record<string, string>): string =>
  s.way === 'app'
    ? (appOf(s) ?? t('App'))
    : s.key.startsWith('aes67/')
      ? 'AES67'
      : s.key.startsWith('ndi-in/') || s.kind === 'ndi'
        ? 'NDI'
        : s.kind === 'stream'
          ? (types?.[s.key] ?? 'TS')
          : s.kind === 'audio'
            ? '2110'
            : s.kind === 'pattern'
              ? t('Test pattern')
              : s.kind.toUpperCase();
export const ORDER: string[] = ['sdi', '2110', 'audio', 'aes67', 'ndi', 'stream', 'pattern', 'mxl'];
export const WAYS: Source['way'][] = ['in', 'out', 'app'];
/** L'état d'une source, dit par le Core : `active`, `standby` (en veille), `warming` (elle part),
 *  `fault`, `off` (coupée). */
export type SourceStates = Record<string, string>;
/** Rien n'en est reçu en ce moment : en veille ou coupée. */
export const isIdle = (state?: string) => state === 'standby' || state === 'off';
/** L'onglet d'une source dans la barre du bas : son type, les flux réseau ensemble. */
export const familyOf = (s: Source): string => (s.way !== 'app' && s.kind === 'stream' ? 'IP' : badgeOf(s));
/** Les onglets de ces sources, dans l'ordre des types. */
export function familiesOf(sources: Source[]): string[] {
  return [...new Set(sourceGroups(sources).flatMap(([, l]) => l.map(familyOf)))];
}
/** Les sources rangées par type (puis reçues, émises, des applications), dans l'ordre du menu. */
export function sourceGroups(sources: Source[]): [string, Source[]][] {
  // Les sources des applis à la fin, rangées par appli.
  const rank = (s: Source) => (s.way === 'app' ? ORDER.length : s.key.startsWith('aes67/') ? 3 : ORDER.indexOf(s.kind)) * 10 + WAYS.indexOf(s.way);
  const out = new Map<string, Source[]>();
  for (const s of [...sources].sort((a, b) => rank(a) - rank(b))) {
    // Seules les sources reçues et les flux des applis : le type suffit (sans « Reçu »).
    const label = s.way === 'app' ? (appOf(s) ?? t('From applications')) : typeOf(s);
    if (!out.has(label)) out.set(label, []);
    out.get(label)!.push(s);
  }
  return [...out];
}
/** L'icône d'une source, selon son type. */
export function kindIcon(s: Source) {
  if (s.key.startsWith('aes67/') || s.kind === 'audio') return <AudioLines size={14} />;
  if (s.kind === 'sdi') return <MonitorPlay size={14} />;
  if (s.kind === '2110') return <Waves size={14} />;
  if (s.kind === 'ndi') return <Radio size={14} />;
  if (s.kind === 'stream') return <Cast size={14} />;
  if (s.kind === 'pattern') return <TvMinimal size={14} />;
  return <Boxes size={14} />;
}

export const fmt = (v: number | null | undefined, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`);
export const sgn = (v: number | null | undefined, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : '+'}${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`);
export const p2 = (n: number) => String(n).padStart(2, '0');
export const hms = (ms: number) => {
  const d = new Date(ms);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
};
export const hm = (ms: number) => {
  const d = new Date(ms);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
};
export const list = (v: unknown) => (Array.isArray(v) ? v.join(', ') : String(v ?? ''));

// Les bits d'état de l'historique (analyze/history.rs).
export const BITS = { black: 1, frozen: 2, silence: 4, clip: 8, noPicture: 16, loss: 32, noSound: 64, lip: 128, ptp: 256, loud: 512, lost: 1024 };

/** Le texte d'un événement du journal. */
export function eventText(e: { code: string; args: Record<string, unknown> }): string {
  const a = e.args ?? {};
  const v = { user: String(a.user ?? ''), from: String(a.from ?? '—'), to: String(a.to ?? ''), pct: String(a.pct ?? ''), channels: list(a.channels), ms: sgn(a.ms as number), flow: String(a.flow ?? ''), n: String(a.n ?? ''), flows: list(a.flows), source: String(a.source ?? ''), lufs: fmt(a.lufs as number) };
  const m: Record<string, string> = {
    started: t('Analysis started'),
    watchOn: t('Continuous watch on · {user}', v),
    watchOff: t('Continuous watch off · {user}', v),
    format: t('Format {from} → {to}', v),
    noPicture: t('Picture lost'),
    noPictureEnd: t('Picture back'),
    black: t('Black picture'),
    blackEnd: t('Picture no longer black'),
    frozen: t('Frozen picture'),
    frozenEnd: t('Picture moving again'),
    gamut: t('Out of gamut ({pct} %)', v),
    gamutEnd: t('Back in gamut'),
    noSound: t('Sound lost'),
    noSoundEnd: t('Sound back'),
    silence: t('Silence on channels {channels}', v),
    silenceEnd: t('Sound back on channels {channels}', v),
    clip: t('Clipping'),
    clipEnd: t('No more clipping'),
    lipsync: t('Lip sync out of tolerance: {ms} ms', v),
    lipsyncEnd: t('Lip sync back in tolerance'),
    loudness: t('Loudness off target: {lufs} LUFS', v),
    loudnessEnd: t('Loudness back on target'),
    loss: t('{flow}: {n} packets missing on one network', v),
    legLoss: t('Packets missing on leg {legs}', { legs: list(a.legs) }),
    legLossEnd: t('No more packets missing'),
    lost: t('Packets lost'),
    lostEnd: t('No more packets lost'),
    tsErrors: t('TR 101 290 errors'),
    tsErrorsEnd: t('TR 101 290: no more errors'),
    unrecovered: t('{flow}: {n} packets lost', v),
    missing: t('Pictures missing: {n}', v),
    missingEnd: t('No more pictures missing'),
    resent: t('Packets sent again'),
    resentEnd: t('No more packets sent again'),
    dataDown: t('Data not receiving: {flows}', v),
    dataDownEnd: t('Data receiving again'),
    flowDown: t('Flows not receiving: {flows}', v),
    flowDownEnd: t('Flows receiving again'),
    ptpUnlocked: t('PTP not locked'),
    ptpUnlockedEnd: t('PTP locked again'),
    ts: t('TR 101 290 {ref} {check}: {n} errors', { ...v, ref: TS_CHECKS[String(a.check)]?.[0] ?? '', check: TS_CHECKS[String(a.check)] ? t(TS_CHECKS[String(a.check)][1]) : String(a.check ?? '') }),
  };
  // Qui a perdu le son, une fois le flux d'origine écouté.
  const from = a.origin === 'source' ? ' · Source' : a.origin === 'core' ? ' · Core' : '';
  return (m[e.code] ?? e.code) + from;
}

// ---------- Instruments ----------

// L'échelle et les couleurs des vumètres : celles de la bibliothèque commune.
export { dbPos, VU_SCALE as SCALE, VU_LED as LED };

/** Les vumètres par-dessus l'image (ou en grand pour le son seul) : barres à LED, crête
 * maintenue 2 s avec sa valeur, voyant OVER (au-delà de −0,5 dBFS, tenu 3 s), repère −18 dBFS
 * (alignement EBU), et le casque de chaque canal. */
export type Frame = { e: number; p: number[]; m: number[] };

type Levels = { peak: number; rms: number }[];
/** Les niveaux du son que le lecteur joue en ce moment : la tranche de 20 ms en cours de lecture
 *  (index MXL tiré du temps du lecteur et de l'horloge du flux donnée par le Core). Crête : cette
 *  tranche et la précédente ; RMS : les 300 dernières ms. Null : pas d'horloge (pas de son dans le
 *  flux, lecture arrêtée). Rend une fonction, lue par les vumètres à chaque image sans rendu. */
export function usePlayedLevels(video: { readonly current: { readonly currentTime: number } | null }, st: Pick<State, 'frames' | 'clock'> | null, on: boolean): () => Levels | null {
  const buf = useRef<Frame[]>([]);
  const clock = useRef<[number, number][]>([]);
  const playing = useRef(on);
  playing.current = on;
  const memo = useRef<{ t: number; b: Frame[]; n: number; v: Levels | null }>({ t: -1, b: [], n: 0, v: null });
  useEffect(() => {
    const f = st?.frames ?? [];
    const last = buf.current.length ? buf.current[buf.current.length - 1].e : -1;
    // Une autre source ou un flux recommencé (index en arrière) : on repart de zéro.
    if (f.length && f[f.length - 1].e < last - 48_000 * 10) buf.current = [];
    const top = buf.current.length ? buf.current[buf.current.length - 1].e : -1;
    for (const x of f) if (x.e > top) buf.current.push(x);
    if (buf.current.length > 400) buf.current.splice(0, buf.current.length - 400);
    clock.current = st?.clock ?? [];
  }, [st]);
  const [read] = useState(() => () => {
    const v = video.current;
    if (!v || !playing.current) return null;
    const m = memo.current;
    const b = buf.current;
    const newest = b.length ? b[b.length - 1].e : 0;
    if (m.t !== v.currentTime || m.b !== b || m.n !== newest) memo.current = { t: v.currentTime, b, n: newest, v: levelsAt(v.currentTime, clock.current, b) };
    return memo.current.v;
  });
  return read;
}
function levelsAt(t: number, c: [number, number][], b: Frame[]): Levels | null {
  if (!c.length || !b.length) return null;
  let pt = c[0];
  for (const x of c) if (x[0] <= t) pt = x;
  const idx = pt[1] + (t - pt[0]) * 48_000;
  // La tranche en cours de lecture : la première qui finit après l'instant joué.
  let k = b.findIndex((f) => f.e > idx);
  if (k < 0 && idx - b[b.length - 1].e < 9_600) k = b.length - 1;
  // Le son joué est plus vieux que ce qu'on a (ou pas encore arrivé) : la mesure du Core.
  if (k < 0 || b[k].e - idx > 1_920) return null;
  const out: Levels = [];
  for (let ch = 0; ch < b[k].p.length; ch++) {
    const peak = Math.max(b[k].p[ch], k > 0 ? (b[k - 1].p[ch] ?? -120) : -120);
    let sum = 0;
    let cnt = 0;
    for (let i = Math.max(0, k - 14); i <= k; i++) {
      sum += b[i].m[ch] ?? 0;
      cnt++;
    }
    const ms = sum / Math.max(1, cnt);
    out.push({ peak, rms: ms > 1e-12 ? 10 * Math.log10(ms) : -120 });
  }
  return out;
}

export const TRANSFER_NAME: Record<Transfer, string> = { sdr: 'SDR', hlg: 'HLG', pq: 'PQ', slog3: 'S-Log3' };

/** Le transport, le codec et le format d'une source, en bref (« IP 2110 1080i50 », « SRT H.264 720p25 »). */
export function videoSpec(src: Source, st: State | null): string {
  const codec = (() => {
    const line = st?.stream?.source.find((l) => l.startsWith('Video:')) ?? '';
    const m = /Video:\s*([a-z0-9]+)/i.exec(line)?.[1]?.toLowerCase();
    return m === 'h264' ? 'H.264' : m === 'hevc' ? 'HEVC' : m === 'mpeg2video' ? 'MPEG-2' : m ? m.toUpperCase() : '';
  })();
  const transport = src.way === 'app' ? typeOf(src) : { sdi: 'SDI', '2110': 'IP 2110', audio: 'IP', stream: codec ? `STREAM ${codec}` : 'STREAM', ndi: 'NDI', pattern: t('Test pattern'), mxl: t('App') }[src.kind];
  return [transport, st?.format].filter(Boolean).join(' ');
}

/** Le bandeau au-dessus de l'image : la vidéo (transport, format, HDR, espace couleur), le son
 *  (canaux, fréquence), les données (ANC). Le point vert : présent. */
/** L'heure d'un événement de l'EPG (« 13:00 »), dans le fuseau du navigateur. */
export const epgTime = (unix: number) => new Date(unix * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Le service d'un flux TS et son EPG : le programme en cours (et sa progression), le suivant. */
/** Le guide des programmes d'un flux TS (tables EIT, DVB), présenté comme les autres données. */
export function EpgCard({ stream }: { stream: NonNullable<State['stream']> }) {
  const now = stream.epg?.now;
  const next = stream.epg?.next;
  const pct = now ? Math.min(100, Math.max(0, ((Date.now() / 1000 - now.start) / Math.max(1, now.duration)) * 100)) : 0;
  return (
    <div className="st-card">
      <header>
        <h2>{t('Programme guide')}</h2>
        <span className="st-spacer" />
        <span className="st-muted st-mono">EIT · PID 0x12</span>
      </header>
      <div className="st-card-body">
        <dl className="pb-kv pb-epg">
          <dt>{t('Service')}</dt>
          <dd>{stream.service ?? '—'}</dd>
          <dt>{t('Provider')}</dt>
          <dd>{stream.provider ?? '—'}</dd>
          <dt>{t('Now')}</dt>
          <dd>
            {now ? (
              <>
                <span className="st-mono">{`${epgTime(now.start)}–${epgTime(now.start + now.duration)}`}</span> <b>{now.name}</b>
                <i className="pb-epg-bar">
                  <i style={{ width: `${pct}%` }} />
                </i>
              </>
            ) : (
              <span className="st-muted">{t('No EPG in the stream')}</span>
            )}
          </dd>
          {now?.text && (
            <>
              <dt />
              <dd className="st-muted pb-epg-text">{now.text}</dd>
            </>
          )}
          <dt>{t('Next')}</dt>
          <dd>{next ? <><span className="st-mono">{epgTime(next.start)}</span> {next.name}</> : '—'}</dd>
        </dl>
      </div>
    </div>
  );
}

export function SpecBand({ src, st, channels, transfer, setTransfer, gamut, setGamut }: { src: Source; st: State | null; channels: number; transfer: Transfer; setTransfer: (v: Transfer) => void; gamut: Gamut; setGamut: (v: Gamut) => void }) {
  const hasPic = !!st?.video;
  const hasSound = channels > 0;
  const anc = !!(st?.data?.timecode || st?.data?.captions || st?.data?.afd != null || st?.data?.scte104);
  const audioTransport = src.way === 'app' ? typeOf(src) : src.key.startsWith('aes67/') ? 'AES67' : { sdi: 'SDI', '2110': 'IP 2110', audio: 'IP 2110', stream: 'STREAM', ndi: 'NDI', pattern: t('Test pattern'), mxl: t('App') }[src.kind];
  return (
    <div className="pr-spec" role="group" aria-label={t('Signal')}>
      {src.video && (
        <div className="pr-spec-b">
          <span className="pr-spec-h">{t('VIDEO')}</span>
          <div className="pr-spec-v">
            <i className={hasPic ? 'g' : 'o'} />
            <span className="mono">{videoSpec(src, st) || '—'}</span>
            <Dropdown className="pr-chip" value={transfer} options={(['sdr', 'hlg', 'pq', 'slog3'] as Transfer[]).map((x) => ({ value: x, label: x === 'sdr' ? 'SDR' : `HDR ${TRANSFER_NAME[x]}` }))} onChange={setTransfer} title={t('Transfer curve of the source')} />
            <Dropdown className="pr-chip" value={gamut} options={(['601', '709', '2020'] as Gamut[]).map((x) => ({ value: x, label: `Rec. ${x}` }))} onChange={setGamut} title={t('Colour space of the source')} />
          </div>
        </div>
      )}
      {src.audio.length > 0 && (
        <div className="pr-spec-b">
          <span className="pr-spec-h">{t('AUDIO')}</span>
          <div className="pr-spec-v">
            <i className={hasSound ? 'g' : 'o'} />
            <span className="mono">{`${audioTransport} ${channels ? t('{n} ch', { n: channels }) : ''} 48kHz`.replace(/\s+/g, ' ')}</span>
          </div>
        </div>
      )}
      <div className="pr-spec-b">
        <span className="pr-spec-h">ANC</span>
        <div className="pr-spec-v">
          <i className={anc ? 'g' : 'o'} />
          <span className="mono">{anc ? [st?.data?.timecode ? 'TC' : null, st?.data?.captions ? 'CC' : null, st?.data?.afd != null ? 'AFD' : null, st?.data?.scte104 ? 'SCTE-104' : null].filter(Boolean).join(' · ') : '—'}</span>
        </div>
      </div>
    </div>
  );
}

/** Les canaux muets en ce moment (numérotés à partir de 1). */
export function silentChannels(st: State | null): number[] {
  return (st?.audio?.silent ?? []).flatMap((x, i) => (x ? [i + 1] : []));
}

/** Les groupes de canaux proposés pour la sonie. */
export function groups(n: number) {
  const v: { value: string; label: string }[] = [];
  for (let c = 1; c + 1 <= n; c += 2) v.push({ value: `${c}-${c + 1}`, label: `${c}-${c + 1}` });
  if (n >= 6) v.push({ value: '1-6', label: '1-6 (5.1)' });
  for (let c = 1; c <= n; c++) v.push({ value: String(c), label: String(c) });
  return v;
}

export function Phase({ st }: { st: State | null }) {
  const a = st?.audio;
  const corr = a?.phase ?? null;
  const pts = (a?.gonio ?? [])
    .map(([l, r]) => {
      const m = (l + r) / Math.SQRT2;
      const s = (r - l) / Math.SQRT2;
      return `${(60 + Math.max(-1, Math.min(1, s * 2)) * 54).toFixed(1)},${(60 - Math.max(-1, Math.min(1, m * 2)) * 54).toFixed(1)}`;
    })
    .join(' ');
  return (
    <section className="pr-pn" aria-label={t('Phase')}>
      <div className="pr-ph">{t('Phase · {list}', { list: a?.loudness.channels.slice(0, 2).join('-') ?? '1-2' })}</div>
      <div className="pr-phase">
        <svg viewBox="0 0 120 120" role="img" aria-label={t('Goniometer')}>
          <path d="M60 4V116M4 60H116M18 18L102 102M102 18L18 102" stroke="#1a1d26" />
          {pts && <polyline points={pts} fill="none" stroke="#5dff9b" strokeOpacity="0.6" />}
        </svg>
        <div className="pr-corr">
          <span>{t('CORRELATION')}</span>
          <div className="pr-corr-bar">{corr != null && <span style={{ left: `${((corr + 1) / 2) * 100}%` }} />}</div>
          <div className="pr-corr-ax mono">
            <span>−1</span>
            <span>0</span>
            <span>+1</span>
          </div>
          <b className="mono">{sgn(corr, 2)}</b>
        </div>
      </div>
    </section>
  );
}

export function Spectrum({ st }: { st: State | null }) {
  const bands = st?.audio?.spectrum ?? [];
  return (
    <section className="pr-pn" aria-label={t('Spectrum')}>
      <div className="pr-ph">{t('Spectrum 1/3 octave')}</div>
      <svg className="pr-spec" viewBox="0 0 310 130" role="img" aria-label={t('Spectrum from 20 Hz to 20 kHz')}>
        {bands.map((db, i) => {
          const h = Math.max(1, ((db + 90) / 90) * 115);
          return <rect key={i} x={i * 10 + 2} y={126 - h} width="8" height={h} fill="#7fa8ff" />;
        })}
        <g fill="#6b7183" fontSize="8" fontFamily="JetBrains Mono, monospace">
          <text x="2" y="10">20</text>
          <text x="92" y="10">200</text>
          <text x="182" y="10">2k</text>
          <text x="284" y="10">20k</text>
        </g>
      </svg>
    </section>
  );
}

// ---------- Historique et journal ----------

// ---------- Réseau ----------

const SRT_MODE: Record<SrtLink['mode'], string> = { caller: 'caller', listener: 'listener', rendezvous: 'rendezvous' };
const SRT_CRYPT: Record<string, string> = { none: 'none', secured: 'AES, secured', securing: 'securing', 'no passphrase': 'the sender has no passphrase', 'bad passphrase': 'wrong passphrase' };

/** Une courbe sur les 5 dernières minutes (une valeur par seconde ; les trous restent vides). */
function SrtChart({ link, label, series, unit, color, bars }: { link: SrtLink; label: string; series: (h: SrtLink['history'][number]) => number; unit: string; color: string; bars?: boolean }) {
  const w = 300;
  const h = 46;
  const now = link.history.length ? link.history[link.history.length - 1].t : 0;
  const pts = link.history.map((x) => ({ x: w - (now - x.t), v: series(x) })).filter((p) => p.x >= 0);
  const max = Math.max(...pts.map((p) => p.v), bars ? 1 : 0.001);
  const y = (v: number) => h - 2 - (v / max) * (h - 6);
  let d = '';
  pts.forEach((p, i) => {
    const prev = pts[i - 1];
    d += `${prev && p.x - prev.x === 1 ? 'L' : 'M'}${p.x} ${y(p.v).toFixed(1)}`;
  });
  const last = pts.length ? pts[pts.length - 1].v : null;
  return (
    <div className="pr-srt-chart">
      <div className="pr-srt-cap">
        <span>{label}</span>
        <b className="mono">{last == null ? '—' : `${fmt(last, unit === 'ms' ? 1 : bars ? 0 : 1)} ${unit}`}</b>
        <span className="dim mono">{`max ${fmt(max, bars ? 0 : 1)}`}</span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img" aria-label={label}>
        <line x1="0" x2={w} y1={h - 2} y2={h - 2} className="pr-srt-base" />
        {bars ? pts.filter((p) => p.v > 0).map((p) => <rect key={p.x} x={p.x - 0.5} y={y(p.v)} width="1.6" height={h - 2 - y(p.v)} fill={color} />) : <path d={d} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />}
      </svg>
    </div>
  );
}

/** Le lien SRT : état, aller-retour, débit, latence négociée, pertes et retransmissions. */
export function SrtPanel({ link }: { link: SrtLink }) {
  const on = link.state === 'connected';
  const since = link.connectedSince ? Math.max(0, Math.round((Date.now() - link.connectedSince) / 1000)) : null;
  const n = (k: SrtCount) => link.recent?.[k] ?? 0;
  const count = (k: SrtCount) => <Count recent={n(k)} total={link.total?.[k]} />;
  const crypt = link.encryption ? SRT_CRYPT[link.encryption] ?? link.encryption : null;
  return (
    <section className="pr-pn pr-srt" aria-label={t('SRT link')}>
      <div className="pr-ph">
        {t('SRT link · {mode}', { mode: t(SRT_MODE[link.mode]) })}
        <span className="pr-grow" />
        <span className="pr-led">
          <i className={on ? 'g' : link.error ? 'r' : 'a'} />
          {on ? t('CONNECTED') : link.state === 'listening' ? t('WAITING FOR THE CALLER') : t('CONNECTING')}
        </span>
      </div>
      <div className="pr-srt-body">
        <div className="pr-kv mono">
          <span>{t('Other end')}</span>
          <b>{link.peer ?? '—'}</b>
          {link.streamId && (
            <>
              <span>{t('Stream ID')}</span>
              <b>{link.streamId}</b>
            </>
          )}
          <span>{t('Connected for')}</span>
          <b>{since == null ? '—' : agoText(since)}</b>
          <span>{t('Connections')}</span>
          <b title={t('Since the input started: more than one means the link has dropped')}>
            {link.connections}
          </b>
          <span>{t('Encryption')}</span>
          <b className={link.encryption === 'bad passphrase' || link.encryption === 'no passphrase' ? 'r' : ''}>{crypt ? t(crypt) : '—'}</b>
          <span>{t('SRT version (other end)')}</span>
          <b>{link.peerVersion ?? '—'}</b>
        </div>
        <div className="pr-kv mono">
          <span>{t('Round trip')}</span>
          <b>{on ? `${fmt(link.rttMs, 1)} ms` : '—'}</b>
          <span>{t('Latency (negotiated)')}</span>
          <b title={t('SRT has this much time to get a lost packet sent again: at least 4 round trips is advised')}>
            {link.latencyMs ? `${link.latencyMs} ms` : '—'}
          </b>
          <span>{t('Held in the buffer')}</span>
          <b>{on ? `${link.bufferMs} ms` : '—'}</b>
          <span>{t('Bit rate received')}</span>
          <b>{on ? `${fmt(link.rateMbps, 2)} Mb/s` : '—'}</b>
          <span>{t('Link capacity (estimated)')}</span>
          <b>{on && link.linkMbps > 0 ? `${fmt(link.linkMbps, link.linkMbps >= 100 ? 0 : 1)} Mb/s` : '—'}</b>
        </div>
        <div className="pr-kv mono">
          <span>{t('Packets received')}</span>
          <b>{fmt(link.received, 0)}</b>
          <span>{t('Lost on the way')}</span>
          <b className={n('lost') ? 'a' : ''}>{count('lost')}</b>
          <span>{t('Sent again')}</span>
          <b>{count('retransmitted')}</b>
          <span>{t('Missing (too late)')}</span>
          <b className={n('dropped') ? 'r' : ''}>{count('dropped')}</b>
          <span>{t('Arrived too late')}</span>
          <b>{count('belated')}</b>
          {(link.undecrypted > 0 || n('undecrypted') > 0) && (
            <>
              <span>{t('Not decrypted')}</span>
              <b className={n('undecrypted') ? 'r' : ''}>{count('undecrypted')}</b>
            </>
          )}
        </div>
      </div>
      <div className="pr-srt-charts">
        <SrtChart link={link} label={t('Round trip')} unit="ms" color="var(--pr-acc)" series={(x) => x.rttMs} />
        <SrtChart link={link} label={t('Bit rate received')} unit="Mb/s" color="var(--pr-g)" series={(x) => x.mbps} />
        <SrtChart link={link} label={t('Lost on the way, per second')} unit="" color="var(--pr-a)" bars series={(x) => x.lost} />
        <SrtChart link={link} label={t('Missing (too late), per second')} unit="" color="var(--pr-r)" bars series={(x) => x.dropped} />
      </div>
      {link.error && !on && <p className="pr-none">{friendly(link.error)}</p>}
    </section>
  );
}

/** Un compteur : les cinq dernières minutes, puis le total depuis l'ouverture ou la remise à zéro. */
export function Count({ recent, total }: { recent: number; total?: number | null }) {
  return (
    <>
      {fmt(recent, 0)}
      {!!total && <small className="pb-tot" title={t('Total')}>{`/ ${total.toLocaleString()}`}</small>}
    </>
  );
}

/** Les contrôles ETSI TR 101 290 : (numéro, nom, ce qui est vérifié). */
export const TS_CHECKS: Record<string, [string, string, string]> = {
  syncLoss: ['1.1', 'TS sync loss', 'The 0x47 sync byte lost on several packets in a row'],
  syncByte: ['1.2', 'Sync byte', 'A packet that does not start with 0x47'],
  pat: ['1.3', 'PAT', 'PAT missing for more than 0.5 s, scrambled or wrong table on PID 0'],
  cc: ['1.4', 'Continuity count', 'Packets lost, repeated twice or out of order on a PID'],
  pmt: ['1.5', 'PMT', 'A PMT missing for more than 0.5 s or scrambled'],
  pid: ['1.6', 'PID', 'A PID listed in a PMT not seen for 5 s'],
  transport: ['2.1', 'Transport', 'Packets flagged as damaged by the sender (transport error indicator)'],
  crc: ['2.2', 'CRC', 'A PAT, CAT, PMT, SDT or EIT table with a wrong CRC 32'],
  pcrRepetition: ['2.3a', 'PCR repetition', 'More than 40 ms between two PCRs'],
  pcrDiscontinuity: ['2.3b', 'PCR discontinuity', 'A PCR jump of more than 100 ms not announced'],
  pts: ['2.5', 'PTS', 'More than 700 ms between two PTS of a stream'],
  cat: ['2.6', 'CAT', 'A scrambled stream without CAT, or a wrong table on PID 1'],
};

const hexPid = (pid: number) => `0x${pid.toString(16).toUpperCase().padStart(4, '0')}`;
const agoText = (s: number | null | undefined) => (s == null ? '—' : s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h`);
const KIND_LABEL: Record<string, string> = { video: 'Video', audio: 'Audio', data: 'Data', subtitles: 'Subtitles', table: 'Table', null: 'Padding', other: 'Other' };

/** Le transport MPEG-TS d'un flux réseau : TR 101 290, programmes, PID. */
export function TransportPanels({ ts }: { ts: Transport }) {
  const checks = ts.checks ?? [];
  const pids = ts.pids ?? [];
  const programs = ts.programs ?? [];
  const p1 = checks.filter((c) => c.priority === 1);
  const p2 = checks.filter((c) => c.priority === 2);
  // Priorité 1 : un avertissement (le relais du Core est un multiplex refait, il ne dit rien de la
  // source). Priorité 2 : une information.
  const bad1 = ts.original !== false && p1.some((c) => (c.recent ?? 0) > 0);
  const bad2 = p2.some((c) => (c.recent ?? 0) > 0);
  const total = ts.mbps ?? 0;
  const min = Math.round((ts.recentS ?? 300) / 60);
  const table = (rows: typeof checks, prio: number) => (
    <table className="mono">
      <thead>
        <tr>
          <th scope="col">{t('Priority {n}', { n: prio })}</th>
          <th scope="col">{t('Last {n} min', { n: min })}</th>
          <th scope="col">{t('Total')}</th>
          <th scope="col" title={t('Time since the last error')}>{t('Last')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((c) => {
          const d = TS_CHECKS[c.id];
          const recent = c.recent ?? 0;
          const cls = recent > 0 ? (prio === 1 && ts.original !== false ? 'a' : 'o') : 'g';
          return (
            <tr key={c.id}>
              <td title={d ? t(d[2]) : undefined}>
                <span className="pr-led pr-ts-chk">
                  <i className={ts.connected ? cls : 'o'} />
                  <span className="dim">{d?.[0]}</span> {d ? t(d[1]) : c.id}
                </span>
              </td>
              <td className={recent > 0 ? (cls === 'a' ? 'a' : '') : 'dim'}>{fmt(c.recent, 0)}</td>
              <td className={c.total > 0 ? '' : 'dim'}>{fmt(c.total, 0)}</td>
              <td className="dim">{agoText(c.agoS)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
  return (
    <div className="pr-col">
      <div className="pr-row">
        <section className="pr-pn pr-ts-290" aria-label={t('ETSI TR 101 290')}>
          <div className="pr-ph">
            {t('ETSI TR 101 290')}
            <span className="pr-grow" />
            <span className="pr-led">
              <i className={!ts.connected ? 'o' : bad1 ? 'a' : bad2 ? 'o' : 'g'} />
              {!ts.connected ? t('NOT READ') : bad1 ? t('PRIORITY 1 ERRORS') : bad2 ? t('PRIORITY 2 ERRORS') : t('COMPLIANT')}
            </span>
          </div>
          {!ts.connected && ts.error && <p className="pr-none">{t('The stream relay of the Core cannot be read: {e}', { e: friendly(ts.error) })}</p>}
          <div className="pr-ts-checks">
            <div className="pr-table">{table(p1, 1)}</div>
            <div className="pr-table">{table(p2, 2)}</div>
          </div>
        </section>
        <section className="pr-pn pr-ts-prog" aria-label={t('Programs')}>
          <div className="pr-ph">
            {t('Programs')}
            <span className="pr-count">{programs.length}</span>
            <span className="pr-grow" />
            <span className="pr-note mono">{`${fmt(total, 2)} Mb/s · ${t('{pct} % padding', { pct: fmt(ts.nullPct, 1) })}`}</span>
          </div>
          {programs.length === 0 && <p className="pr-none">{ts.connected ? t('No PAT received yet.') : '—'}</p>}
          {programs.map((p) => (
            <div key={p.number} className="pr-ts-svc">
              <div className="pr-ts-svc-h">
                <b>{p.service || t('Program {n}', { n: p.number })}</b>
                {p.provider && <span className="dim">{p.provider}</span>}
                <span className="pr-grow" />
                <span className="dim mono">{`#${p.number} · PMT ${hexPid(p.pmtPid)}${p.pcrPid != null ? ` · PCR ${hexPid(p.pcrPid)}` : ''}`}</span>
              </div>
              <div className="pr-ts-es mono">
                {p.streams.map((e) => (
                  <span key={e.pid} title={`stream_type 0x${e.type.toString(16).padStart(2, '0')}`}>
                    <i className={`k-${e.kind}`} />
                    {e.codec}
                    {e.lang ? ` · ${e.lang}` : ''}
                    <em>{hexPid(e.pid)}</em>
                  </span>
                ))}
                {p.streams.length === 0 && <span className="dim">{t('No PMT received yet.')}</span>}
              </div>
            </div>
          ))}
        </section>
      </div>
      <section className="pr-pn" aria-label={t('PIDs')}>
        <div className="pr-ph">
          {t('PIDs')}
          <span className="pr-count">{pids.length}</span>
          <span className="pr-note">{t('{n} packets read', { n: (ts.packets ?? 0).toLocaleString() })}</span>
        </div>
        <div className="pr-table pr-ts-pids">
          <table className="mono">
            <thead>
              <tr>
                <th scope="col">PID</th>
                <th scope="col">{t('Content')}</th>
                <th scope="col">{t('Type')}</th>
                <th scope="col">{t('Bit rate')}</th>
                <th scope="col">{t('Share')}</th>
                <th scope="col">{t('Packets')}</th>
                <th scope="col" title={t('Continuity errors')}>CC</th>
                <th scope="col">PCR</th>
                <th scope="col">{t('Scr.')}</th>
              </tr>
            </thead>
            <tbody>
              {pids.map((p) => {
                const share = total > 0 ? (p.mbps / total) * 100 : 0;
                return (
                  <tr key={p.pid} className={p.missing ? 'pr-ts-missing' : undefined}>
                    <td>
                      {hexPid(p.pid)} <span className="dim">{p.pid}</span>
                    </td>
                    <td className={p.missing ? 'a' : ''}>
                      {p.kind === 'null' || p.codec === 'Unknown' ? t(p.codec) : p.codec}
                      {p.lang ? ` · ${p.lang}` : ''}
                      {p.missing ? ` · ${t('missing')}` : ''}
                    </td>
                    <td className="dim">{t(KIND_LABEL[p.kind] ?? p.kind)}</td>
                    <td>{`${fmt(p.mbps, p.mbps < 0.1 ? 3 : 2)} Mb/s`}</td>
                    <td>
                      <span className="pr-ts-share">
                        <i style={{ width: `${Math.min(100, share)}%` }} className={`k-${p.kind}`} />
                      </span>
                      {`${fmt(share, 1)} %`}
                    </td>
                    <td>{fmt(p.packets, 0)}</td>
                    <td className={p.cc ? '' : 'dim'}>{fmt(p.cc, 0)}</td>
                    <td className={p.pcr ? 'g' : 'dim'}>{p.pcr ? '●' : '—'}</td>
                    <td className={p.scrambled ? 'a' : 'dim'}>{p.scrambled ? t('yes') : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
