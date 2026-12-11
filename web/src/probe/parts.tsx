// Santé › Mires et analyse › Sonde : n'importe quelle source du serveur, mesurée comme par un
// appareil de mesure. L'image et le son en temps réel (lus dans une balise vidéo, l'écoute part
// toute seule comme dans LiveCut), les informations en surimpression, les scopes calculés sur
// l'image affichée, la sonie, la phase, le spectre, le calage, l'historique et le journal ; la
// mosaïque de toutes les sources ; le réseau ; l'historique détaillé.
import { getPref, setPref } from '../prefs';
import { useEffect, useRef, useState } from 'react';
import { AudioLines, Boxes, Cast, Download, Maximize, MonitorPlay, Radio, RotateCcw, TvMinimal, Waves } from 'lucide-react';
import { Dropdown, Vu, VU_LED, VU_SCALE, dbPos, t, type DropOption } from '@strata/ui';
import { api } from '../api';
import { friendly } from '../errors';
import { useLive } from './live';
import { useScopes, type WaveMode } from './scopes';
import { useGrade, type Gamut, type Transfer } from './grade';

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
  legs: { packets: number; lost: number }[];
  /** Les pertes des dernières minutes (`ip.recentS`) : les compteurs ci-dessus courent depuis l'ouverture du flux. */
  recent?: { lost: number; unrecovered: number; legs: number[]; legPackets?: number[] };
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

export interface State {
  starting?: boolean;
  /** La réception n'est pas encore stable (elle part, ou le Core vient de relancer sa lecture). */
  settling?: boolean;
  /** Un récepteur 2110 que le contrôleur NMOS a débranché. */
  disconnected?: boolean;
  source?: Source;
  format?: string | null;
  video?: { luma: number; black: boolean; gamut: number } | null;
  frozen?: number | null;
  audio?: {
    levels: { peak: number; rms: number }[];
    /** Chaque canal muet en ce moment (sous -60 dBFS). */
    silent?: boolean[];
    loudness: { momentary?: number | null; shortTerm?: number | null; integrated?: number | null; lra?: number | null; truePeak?: number | null; channels: number[] };
    phase?: number | null;
    spectrum: number[];
    gonio: [number, number][];
  } | null;
  lipsync?: { offset?: number | null; detected: boolean; channels?: (number | null)[] };
  data?: { timecode?: string | null; captions: boolean; ccText?: string[]; afd?: number | null; scte104?: string | null };
  alarms?: Alarm[];
  solo?: number[];
  /** Les niveaux par tranches de 20 ms, datés (e : index MXL qui suit la tranche ; p : crête dB ; m : moyenne des carrés). */
  frames?: { e: number; p: number[]; m: number[] }[];
  /** L'horloge du flux joué : [temps dans le flux (s), index MXL du son à cet instant]. */
  clock?: [number, number][];
  receiver?: { state: string; format?: string | null; frames: number; fps: number; channels: number; repeated: number; error?: string | null } | null;
  stream?: { state: string; source: string[]; format?: string | null; frames: number; fps: number; audio: boolean; decoder?: string | null; restarts: number; error?: string | null; bufferMs: number; repeated: number; dropped: number; service?: string | null; provider?: string | null; epg?: { now?: EpgEvent | null; next?: EpgEvent | null } | null; srt?: SrtLink | null } | null;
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
  checks?: { id: string; priority: number; total: number; recent: number; agoS?: number | null }[];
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
  sources: { source: Source; format?: string | null; picture: boolean; levels: number[]; integrated?: number | null; timecode?: string | null; lipsync?: number | null; alarms: Alarm[]; watched: boolean; settling?: boolean; disconnected?: boolean }[];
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

/** Les paquets perdus d'un flux sur les dernières minutes, comme le Core les compte : en 2022-7,
 *  seulement ceux qu'aucun des deux réseaux n'a apportés. */
export function lostOf(io: IoStatus | null | undefined): number {
  if (!io) return 0;
  const unrec = io.recent?.unrecovered ?? io.unrecovered;
  return redundant(io) ? unrec : Math.max(io.recent?.lost ?? io.lost, unrec);
}
export const KIND: Record<Source['kind'], string> = { sdi: 'SDI', '2110': 'ST 2110', audio: 'ST 2110', stream: 'Network stream', ndi: 'NDI', pattern: 'Test patterns', mxl: 'App' };
/** Le type d'une source, tel qu'on le range dans la liste. */
export const typeOf = (s: Source) => (s.way === 'app' ? (appOf(s) ?? t('App')) : s.key.startsWith('aes67/') ? 'AES67' : s.key.startsWith('ndi-in/') || s.kind === 'ndi' ? 'NDI' : t(KIND[s.kind]));
export const ORDER: string[] = ['sdi', '2110', 'audio', 'aes67', 'ndi', 'stream', 'pattern', 'mxl'];
export const WAYS: Source['way'][] = ['in', 'out', 'app'];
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

/** Le menu des sources : rangées par type, le nom seul, une icône, ce qu'elles portent. */
export function sourceOptions(sources: Source[], watched: string[]): DropOption[] {
  return sourceGroups(sources).flatMap(([group, list]) =>
    list.map((s) => ({
      value: s.key,
      label: nameOf(s),
      group,
      icon: kindIcon(s),
      sub: s.video ? (s.audio.length ? t('Picture and sound') : t('Picture')) : t('Sound only'),
      note: watched.includes(s.key) ? t('watched') : undefined,
    })),
  );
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
export const BITS = { black: 1, frozen: 2, silence: 4, clip: 8, noPicture: 16, loss: 32, noSound: 64, lip: 128, ptp: 256 };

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
    unrecovered: t('{flow}: {n} packets lost', v),
    flowDown: t('Flows not receiving: {flows}', v),
    flowDownEnd: t('Flows receiving again'),
    ptpUnlocked: t('PTP not locked'),
    ptpUnlockedEnd: t('PTP locked again'),
    ts: t('TR 101 290 {ref} {check}: {n} errors', { ...v, ref: TS_CHECKS[String(a.check)]?.[0] ?? '', check: TS_CHECKS[String(a.check)] ? t(TS_CHECKS[String(a.check)][1]) : String(a.check ?? '') }),
  };
  return m[e.code] ?? e.code;
}

/** Le drapeau d'une alarme sur l'image. */
export function flagText(a: Alarm): string {
  const v = { channels: list(a.args?.channels), ms: sgn(a.args?.ms as number), s: String(a.s), flows: list(a.args?.flows), lufs: fmt(a.args?.lufs as number) };
  const m: Record<string, string> = {
    noPicture: t('NO PICTURE'),
    black: t('BLACK'),
    frozen: t('FROZEN · {s} s', v),
    gamut: t('OUT OF GAMUT'),
    noSound: t('NO SOUND'),
    silence: t('SILENCE {channels}', v),
    clip: t('CLIPPING'),
    lipsync: t('AV {ms} ms', v),
    loudness: t('LOUDNESS {lufs} LUFS', v),
    flowDown: t('FLOW DOWN · {flows}', v),
    ptpUnlocked: t('PTP UNLOCKED'),
  };
  return m[a.code] ?? a.code.toUpperCase();
}

export const has = (al: Alarm[] | undefined, ...codes: string[]) => (al ?? []).find((a) => codes.includes(a.code));

/** Les voyants d'une source. */
export function leds(src: Source, st: State | null): { label: string; cls: string; title: string }[] {
  const al = st?.alarms;
  const out: { label: string; cls: string; title: string }[] = [];
  const led = (label: string, cls: string, title: string) => out.push({ label, cls, title });
  if (src.video) led('VID', has(al, 'noPicture') ? 'r' : has(al, 'black', 'frozen', 'gamut') ? 'a' : st?.video ? 'g' : 'o', t('Picture'));
  if (src.audio.length) led('AUD', has(al, 'noSound') ? 'r' : has(al, 'silence', 'clip') ? 'a' : st?.audio ? 'g' : 'o', t('Sound'));
  if (src.data) led('ANC', st?.data?.timecode || st?.data?.captions ? 'g' : 'o', t('Ancillary data'));
  if (st?.ip?.ptp) {
    led('PTP', st.ip.ptp.locked ? 'g' : 'r', t('PTP clock'));
    const down = has(al, 'flowDown');
    led(st.ip.redundant ? 'R/B' : 'RTP', down ? 'r' : has(al, 'loss') ? 'a' : 'g', t('RTP packets'));
  }
  if (st?.ts) {
    const c = st.ts.checks ?? [];
    const p1 = c.some((x) => x.priority === 1 && x.recent > 0);
    const p2 = c.some((x) => x.priority === 2 && x.recent > 0);
    led('TS', !st.ts.connected ? 'o' : p1 ? 'r' : p2 ? 'a' : 'g', t('MPEG-TS transport (TR 101 290)'));
  }
  if (src.video && src.audio.length) {
    const o = st?.lipsync?.detected ? st.lipsync.offset : null;
    led('AV', o == null ? 'o' : Math.abs(o) <= 1 ? 'g' : Math.abs(o) <= 5 ? 'a' : 'r', t('Lip sync'));
  }
  return out;
}

// ---------- Le son : muet et volume, gardés dans ce navigateur ----------

export function useSound() {
  const read = () => {
    try {
      return JSON.parse(getPref('sound') ?? '') as { muted: boolean; volume: number };
    } catch {
      return { muted: false, volume: 0.8 };
    }
  };
  const [s, set] = useState(read);
  useEffect(() => {
    try {
      setPref('sound', JSON.stringify(s));
    } catch {
      /* rien */
    }
  }, [s]);
  return [s, set] as const;
}

// ---------- Instruments ----------

export function Instruments(p: { src: Source; st: State | null; hist: History | null; sound: { muted: boolean; volume: number }; solo: number[]; onSolo: (c: number) => void; loud: string; setLoud: (v: string) => void; cursor: number | null; setCursor: (v: number | null) => void }) {
  const { src, st } = p;
  const video = useRef<HTMLVideoElement>(null);
  const wave = useRef<HTMLCanvasElement>(null);
  const vec = useRef<HTMLCanvasElement>(null);
  const waveOver = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<WaveMode>('Y');
  const [scale, setScale] = useState<0.75 | 1>(0.75);
  const [gain, setGain] = useState(1);
  const [vcolor, setVcolor] = useState(false);
  const [zoom, setZoom] = useState<1 | 2>(1);
  const [ov, setOv] = useState({ zones: true, levels: true, infos: true, wave: false });
  const [transfer, setTransfer] = useState<Transfer>('sdr');
  const [gamut, setGamut] = useState<Gamut>('709');
  const [toneMap, setToneMap] = useState(true);
  const [falseColor, setFalseColor] = useState(false);
  const [cc, setCc] = useState(true);
  const graded = useRef<HTMLCanvasElement>(null);
  const live = useLive(video, `/api/analyze/live.mp4?source=${enc(src.key)}&w=960`, p.sound);
  const hasVideo = !!src.video;
  useScopes(video, wave, vec, { mode, scale, gain, color: vcolor, zoom }, hasVideo && live.state === 'playing', ov.wave ? waveOver : undefined);
  const a = st?.audio;
  // Les vumètres suivent le son joué par le lecteur (à l'échantillon près) ; sinon, la mesure du Core.
  const played = usePlayedLevels(video, st, live.state === 'playing');
  const levels = played ?? a?.levels ?? [];
  const lo = a?.loudness;
  const lip = st?.lipsync;
  const lipOn = lip?.detected && lip.offset != null;
  const lipCls = !lipOn ? 'o' : Math.abs(lip!.offset!) <= 1 ? 'g' : Math.abs(lip!.offset!) <= 5 ? 'a' : 'r';
  const full = () => void video.current?.parentElement?.requestFullscreen?.().catch(() => {});
  const gradeOn = useGrade(video, graded, { transfer, gamut, toneMap, lut: toneMap, falseColor }, hasVideo && live.state === 'playing');
  const tags = [st?.data?.captions ? 'CC 708' : null, st?.data?.afd != null ? `AFD ${st.data.afd}` : null, st?.data?.scte104 ? `SCTE-104 ${st.data.scte104}` : null].filter(Boolean) as string[];
  const alarms = (st?.alarms ?? []).filter((x) => x.level !== 'info');
  return (
    <div className="pr-col">
      <div className="pr-row">
        <section className="pr-pn pr-picture" aria-label={t('Live picture')}>
          <SpecBand src={src} st={st} channels={levels.length} transfer={transfer} setTransfer={setTransfer} gamut={gamut} setGamut={setGamut} />
          <div className="pr-ph">
            {hasVideo ? t('Picture') : t('Levels · {n} channels', { n: levels.length })}
            <span className="pr-note mono">
              {live.state === 'playing' ? t('live · {ms} ms', { ms: Math.round((live.lag ?? 0) * 1000 + 120) }) : live.state === 'connecting' ? t('connecting…') : t('waiting for the source')}
              {live.blocked ? ` · ${t('click the page for sound')}` : ''}
            </span>
            <span className="pr-grow" />
            {hasVideo && (
              <div className="pr-tg" role="group" aria-label={t('Overlays')}>
                {(
                  [
                    ['zones', t('Safe areas')],
                    ['levels', t('Levels')],
                    ['infos', t('Info')],
                    ['wave', t('Waveform')],
                  ] as [keyof typeof ov, string][]
                ).map(([k, label]) => (
                  <button key={k} type="button" className={ov[k] ? 'on' : ''} aria-pressed={ov[k]} onClick={() => setOv({ ...ov, [k]: !ov[k] })}>
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className={hasVideo ? 'pr-frame' : 'pr-frame audio'}>
            <video ref={video} playsInline className={hasVideo ? '' : 'pr-hidden'} />
            {hasVideo && <canvas ref={graded} className={gradeOn ? 'pr-graded' : 'pr-graded off'} aria-hidden="true" />}
            {hasVideo && (
              <div className="pr-tools" role="toolbar" aria-label={t('Picture tools')}>
                <button type="button" className={toneMap ? 'on' : ''} aria-pressed={toneMap} onClick={() => setToneMap(!toneMap)} title={t('Tone mapping of an HDR source to an SDR screen')}>
                  <b>T.Map</b>
                  <small>{toneMap ? 'ON' : 'OFF'}</small>
                </button>
                <button type="button" className={falseColor ? 'on' : ''} aria-pressed={falseColor} onClick={() => setFalseColor(!falseColor)} title={t('False colours: exposure read in colour bands')}>
                  <b>F.Color</b>
                  <small>{falseColor ? 'ON' : 'OFF'}</small>
                </button>
                <span className="pr-tool-info" title={t('Applied by the tone mapping')}>
                  <b>LUT</b>
                  <small>{transfer === 'sdr' ? (gamut === '2020' ? '2020 → 709' : '—') : `${TRANSFER_NAME[transfer]} → sRGB`}</small>
                </span>
                <button type="button" className={`pr-cc${cc ? ' on' : ''}${st?.data?.captions ? ' live' : ''}`} aria-pressed={cc} onClick={() => setCc(!cc)} title={st?.data?.captions ? t('Captions present (CEA-708)') : t('No captions in the source')}>
                  CC
                </button>
                <button type="button" onClick={full} title={t('Full screen')} aria-label={t('Full screen')}>
                  <Maximize size={18} />
                </button>
              </div>
            )}
            {st?.settling || st?.disconnected ? <Receiving off={st?.disconnected} /> : hasVideo && live.state !== 'playing' && <div className="pr-empty mono">{live.state === 'connecting' ? t('Connecting…') : t('No picture')}</div>}
            {hasVideo && ov.zones && (
              <>
                <div className="pr-safe a" aria-hidden="true" />
                <div className="pr-safe t" aria-hidden="true" />
              </>
            )}
            {hasVideo && ov.wave && <canvas ref={waveOver} className="pr-wave-over" aria-hidden="true" />}
            {hasVideo && ov.infos && (
              <>
                <div className="pr-ov mono tl">
                  {nameOf(src)} · {typeOf(src)}
                  {st?.format ? ` · ${st.format}` : ''}
                </div>
                {st?.data?.timecode && <div className="pr-ov mono tr big">{st.data.timecode}</div>}
                {tags.length > 0 && (
                  <div className="pr-ov mono bl">
                    {tags.map((x) => (
                      <span key={x}>{x}</span>
                    ))}
                  </div>
                )}
                {lo && (
                  <div className="pr-ov mono br">
                    <span>
                      M <b>{fmt(lo.momentary)}</b>
                    </span>
                    <span>
                      S <b>{fmt(lo.shortTerm)}</b>
                    </span>
                    <span>
                      I <b>{fmt(lo.integrated)}</b>
                    </span>
                    <span className="dim">LUFS</span>
                    <span>
                      TP <b>{fmt(lo.truePeak)}</b>
                    </span>
                    {src.audio.length > 0 && <span className={lipCls}>AV {lipOn ? `${sgn(lip!.offset)} ms` : '—'}</span>}
                  </div>
                )}
              </>
            )}
            {alarms.length > 0 && (
              <div className="pr-flags">
                {alarms.map((x) => (
                  <span key={x.code} className={`pr-flag mono ${x.level === 'error' ? 'r' : 'a'}`}>
                    {flagText(x)}
                  </span>
                ))}
              </div>
            )}
            {cc && st?.data?.captions && (
              <div className="pr-cc-text" aria-live="polite">
                {(st.data.ccText ?? []).length ? st.data.ccText!.map((l, i) => <span key={i}>{l}</span>) : <span className="dim">CC · CEA-608/708</span>}
              </div>
            )}
            {(ov.levels || !hasVideo) && levels.length > 0 && <Meters levels={levels} solo={p.solo} onSolo={p.onSolo} big={!hasVideo} silent={silentChannels(st)} />}
          </div>
        </section>
        {hasVideo && (
          <div className="pr-side">
            <section className="pr-pn" aria-label={t('Waveform')}>
              <div className="pr-ph">
                {t('Waveform')}
                <span className="pr-grow" />
                <div className="pr-tg" role="group" aria-label={t('Mode')}>
                  {(['Y', 'YCbCr', 'RGB'] as WaveMode[]).map((m) => (
                    <button key={m} type="button" className={mode === m ? 'on' : ''} aria-pressed={mode === m} onClick={() => setMode(m)}>
                      {m}
                    </button>
                  ))}
                </div>
              </div>
              <canvas ref={wave} className="pr-wave" role="img" aria-label={t('Waveform')} />
              <div className="pr-sfoot">
                <label className="pr-gain">
                  {t('Intensity')}
                  <input type="range" min={0.4} max={2.5} step={0.05} value={gain} onChange={(e) => setGain(Number(e.target.value))} />
                </label>
                <span className="pr-grow" />
                <span className="mono">{t('% and mV · legal limits dashed')}</span>
              </div>
            </section>
            <section className="pr-pn" aria-label={t('Vectorscope')}>
              <div className="pr-ph">
                {t('Vectorscope')}
                <span className="pr-grow" />
                <div className="pr-tg" role="group" aria-label={t('Targets')}>
                  {([0.75, 1] as const).map((m) => (
                    <button key={m} type="button" className={scale === m ? 'on' : ''} aria-pressed={scale === m} onClick={() => setScale(m)}>
                      {m * 100} %
                    </button>
                  ))}
                </div>
                <div className="pr-tg" role="group" aria-label={t('Trace')}>
                  <button type="button" className={vcolor ? 'on' : ''} aria-pressed={vcolor} onClick={() => setVcolor(!vcolor)} title={t('The trace in the colours of the picture')}>
                    {t('Colour')}
                  </button>
                  <button type="button" className={zoom === 2 ? 'on' : ''} aria-pressed={zoom === 2} onClick={() => setZoom(zoom === 2 ? 1 : 2)} title={t('Magnify the centre (low saturations)')}>
                    ×2
                  </button>
                </div>
              </div>
              <canvas ref={vec} className="pr-vecc" role="img" aria-label={t('Vectorscope')} />
              <div className="pr-sfoot">
                <span className={`mono ${(st?.video?.gamut ?? 0) > 1 ? 'a' : 'g'}`}>GAMUT {fmt(st?.video?.gamut ?? null)} %</span>
                <span className="pr-grow" />
                <span className="mono">{t('BT.709 · skin line dashed')}</span>
              </div>
            </section>
          </div>
        )}
      </div>
      <div className="pr-grid4">
        <Loudness st={st} loud={p.loud} setLoud={p.setLoud} source={src.key} />
        <Phase st={st} />
        <Spectrum st={st} />
        {hasVideo && src.audio.length > 0 && <LipSync st={st} />}
      </div>
      <div className="pr-row">
        <HistoryPanel hist={p.hist} cursor={p.cursor} setCursor={p.setCursor} />
        <Journal src={src} hist={p.hist} cursor={p.cursor} setCursor={p.setCursor} />
      </div>
    </div>
  );
}

// L'échelle et les couleurs des vumètres : celles de la bibliothèque commune.
export { dbPos, VU_SCALE as SCALE, VU_LED as LED };

/** Les vumètres par-dessus l'image (ou en grand pour le son seul) : barres à LED, crête
 * maintenue 2 s avec sa valeur, voyant OVER (au-delà de −0,5 dBFS, tenu 3 s), repère −18 dBFS
 * (alignement EBU), et le casque de chaque canal. */
export type Frame = { e: number; p: number[]; m: number[] };

/** Les niveaux du son que le lecteur joue en ce moment : la tranche de 20 ms en cours de lecture
 *  (index MXL tiré du temps du lecteur et de l'horloge du flux donnée par le Core). Crête : cette
 *  tranche et la précédente ; RMS : les 300 dernières ms. Null : pas d'horloge (pas de son dans le flux, lecture arrêtée). */
export function usePlayedLevels(video: React.RefObject<HTMLVideoElement | null>, st: State | null, on: boolean): { peak: number; rms: number }[] | null {
  const buf = useRef<Frame[]>([]);
  const clock = useRef<[number, number][]>([]);
  const [lv, setLv] = useState<{ peak: number; rms: number }[] | null>(null);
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
  useEffect(() => {
    if (!on) {
      setLv(null);
      return;
    }
    let id = 0;
    const tick = () => {
      id = requestAnimationFrame(tick);
      const v = video.current;
      const c = clock.current;
      const b = buf.current;
      if (!v || !c.length || !b.length) return setLv(null);
      const t = v.currentTime;
      let pt = c[0];
      for (const x of c) if (x[0] <= t) pt = x;
      const idx = pt[1] + (t - pt[0]) * 48_000;
      // La tranche en cours de lecture : la première qui finit après l'instant joué.
      let k = b.findIndex((f) => f.e > idx);
      if (k < 0 && idx - b[b.length - 1].e < 9_600) k = b.length - 1;
      // Le son joué est plus vieux que ce qu'on a (ou pas encore arrivé) : la mesure du Core.
      if (k < 0 || b[k].e - idx > 1_920) return setLv(null);
      const ch = b[k].p.length;
      const out: { peak: number; rms: number }[] = [];
      for (let c2 = 0; c2 < ch; c2++) {
        const peak = Math.max(b[k].p[c2], k > 0 ? (b[k - 1].p[c2] ?? -120) : -120);
        let sum = 0;
        let cnt = 0;
        for (let i = Math.max(0, k - 14); i <= k; i++) {
          sum += b[i].m[c2] ?? 0;
          cnt++;
        }
        const ms = sum / Math.max(1, cnt);
        out.push({ peak, rms: ms > 1e-12 ? 10 * Math.log10(ms) : -120 });
      }
      setLv(out);
    };
    tick();
    return () => cancelAnimationFrame(id);
  }, [on, video]);
  return lv;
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

/** Les vumètres de la source : le vumètre commun, avec la crête chiffrée et l'écoute d'un canal. */
export function Meters({ levels, solo, onSolo, big, silent }: { levels: { peak: number; rms?: number }[]; solo: number[]; onSolo: (c: number) => void; big?: boolean; silent: number[] }) {
  return (
    <Vu
      className={big ? 'pr-meters big' : 'pr-meters'}
      levels={levels}
      big={big}
      overlay={!big}
      numbers
      names
      solo={solo}
      onSolo={onSolo}
      soloTitle={(c, on) => (on ? t('Back to the mix') : t('Channel {n}: hear alone in the headphones', { n: c }))}
      silent={silent}
      label={t('Levels per channel')}
    />
  );
}

/** Les groupes de canaux proposés pour la sonie. */
export function groups(n: number) {
  const v: { value: string; label: string }[] = [];
  for (let c = 1; c + 1 <= n; c += 2) v.push({ value: `${c}-${c + 1}`, label: `${c}-${c + 1}` });
  if (n >= 6) v.push({ value: '1-6', label: '1-6 (5.1)' });
  for (let c = 1; c <= n; c++) v.push({ value: String(c), label: String(c) });
  return v;
}

export function Loudness({ st, loud, setLoud, source }: { st: State | null; loud: string; setLoud: (v: string) => void; source: string }) {
  const lo = st?.audio?.loudness;
  const n = st?.audio?.levels.length ?? 0;
  const y = (v: number | null | undefined) => (v == null ? 136 : 4 + Math.max(0, Math.min(132, (-v / 40) * 132)));
  const bar = (x: number, v: number | null | undefined, color: string) => <rect x={x} y={y(v)} width="16" height={136 - y(v)} fill={color} />;
  return (
    <section className="pr-pn" aria-label={t('Loudness · EBU R128')}>
      <div className="pr-ph">
        {t('Loudness R128')}
        <Dropdown className="pr-dd-mini" value={loud || lo?.channels.join('-') || ''} options={groups(n)} onChange={setLoud} title={t('Measured on')} />
        <span className="pr-grow" />
        <button type="button" className="pr-ib" title={t('Reset')} onClick={() => void api('POST', `/api/analyze/reset?source=${enc(source)}`).catch(() => {})}>
          <RotateCcw size={12} />
        </button>
      </div>
      <div className="pr-loud">
        <svg viewBox="0 0 96 150" role="img" aria-label={t('Loudness M, S and I in bars, target −23 LUFS')}>
          <g fontSize="8" fill="#6b7183" fontFamily="JetBrains Mono, monospace">
            <text x="0" y="8">0</text>
            <text x="0" y="66">−23</text>
            <text x="0" y="136">−40</text>
          </g>
          {[26, 48, 70].map((x) => (
            <rect key={x} x={x} y="4" width="16" height="132" fill="#10131a" />
          ))}
          {bar(26, lo?.momentary, '#2fd27a')}
          {bar(48, lo?.shortTerm, '#2fd27a')}
          {bar(70, lo?.integrated, '#7fa8ff')}
          <path d="M22 79.9H90" stroke="#fff" strokeDasharray="2 2" />
          <g fontSize="8" fill="#8b91a3" fontFamily="JetBrains Mono, monospace">
            <text x="31" y="147">M</text>
            <text x="53" y="147">S</text>
            <text x="76" y="147">I</text>
          </g>
        </svg>
        <div className="pr-kv mono">
          <span>M</span>
          <b>{fmt(lo?.momentary)}</b>
          <span>S</span>
          <b>{fmt(lo?.shortTerm)}</b>
          <span>I</span>
          <b className="big">{fmt(lo?.integrated)}</b>
          <span>LRA</span>
          <b>{lo?.lra == null ? '—' : `${fmt(lo.lra)} LU`}</b>
          <span>TP max</span>
          <b>{lo?.truePeak == null ? '—' : `${fmt(lo.truePeak)} dBTP`}</b>
          <span>{t('Target')}</span>
          <b>−23 ±1</b>
        </div>
      </div>
    </section>
  );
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
      <div className="pr-ph">{t('Phase · {list}', { list: a?.loudness.channels.join('-') ?? '1-2' })}</div>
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

export function LipSync({ st }: { st: State | null }) {
  const lip = st?.lipsync;
  const on = !!lip?.detected && lip.offset != null;
  const cls = (x: number | null | undefined) => (x == null ? 'o' : Math.abs(x) <= 1 ? 'g' : Math.abs(x) <= 5 ? 'a' : 'r');
  const chans = lip?.channels ?? [];
  return (
    <section className="pr-pn" aria-label={t('Lip sync')}>
      <div className="pr-ph">
        {t('Lip sync')}
        <span className="pr-grow" />
        <span className={`pr-note mono ${on ? 'g' : ''}`}>{on ? t('test pattern seen') : t('waiting for the AV sync pattern')}</span>
      </div>
      <div className="pr-lip">
        <div>
          <b className={`mono ${on ? cls(lip!.offset) : 'o'}`}>{on ? sgn(lip!.offset) : '—'}</b>
          <span className="mono">{t('ms · sound against picture')}</span>
        </div>
        {chans.length > 0 && (
          <div className="pr-lipch mono">
            {chans.slice(0, 16).map((x, i) => (
              <div key={i} className={`pr-lc ${cls(x)}`}>
                {i + 1}
                <b>{x == null ? '—' : sgn(x)}</b>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

// ---------- Historique et journal ----------

export const LANES: [string, number, number][] = [
  // nom, bits rouges, bits orange
  ['Picture', BITS.noPicture, BITS.black | BITS.frozen],
  ['Sound', BITS.noSound, BITS.silence | BITS.clip],
  ['AV', 0, BITS.lip],
  ['Network', 0, BITS.loss],
  ['PTP', BITS.ptp, 0],
];

export function HistoryPanel({ hist, big, cursor, setCursor }: { hist: History | null; big?: boolean; cursor: number | null; setCursor: (v: number | null) => void }) {
  const [range, setRange] = useState(600);
  const n = hist?.length ?? 0;
  const end = hist?.end ?? Math.floor(Date.now() / 1000);
  const from = Math.max(0, n - range);
  const t0 = end - (n - 1); // l'heure (s) de l'index 0
  const idx = (sec: number) => sec - t0;
  const sub = (s: (number | null)[] | undefined) => (s ?? []).slice(from);
  const path = (s: (number | null)[], lo: number, hi: number, h: number) => {
    let d = '';
    s.forEach((v, i) => {
      if (v == null) return;
      const y = h - ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * h;
      d += `${d && s[i - 1] != null ? 'L' : 'M'}${i} ${y.toFixed(1)}`;
    });
    return d;
  };
  const states = (hist?.states ?? []).slice(from);
  const runs = (red: number, amber: number) => {
    const out: { x: number; w: number; c: string }[] = [];
    let cur: { x: number; w: number; c: string } | null = null;
    states.forEach((s, i) => {
      const c = s & red ? '#ff4458' : s & amber ? '#ffb020' : '';
      if (cur && cur.c === c) cur.w++;
      else {
        if (cur && cur.c) out.push(cur);
        cur = { x: i, w: 1, c };
      }
    });
    if (cur && (cur as { c: string }).c) out.push(cur);
    return out;
  };
  const len = Math.max(1, n - from);
  const mom = sub(hist?.series.momentary);
  const lip = sub(hist?.series.lip);
  const loss = sub(hist?.series.loss);
  const ci = cursor == null ? null : idx(cursor) - from;
  const showCur = ci != null && ci >= 0 && ci < len;
  const h = big ? 70 : 40;
  const move = (e: React.MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    setCursor(t0 + from + Math.round(f * (len - 1)));
  };
  const axis = [0, 1, 2, 3, 4, 5].map((k) => (k === 5 ? t('now') : hm((t0 + from + (k * (len - 1)) / 5) * 1000)));
  const at = (s: (number | null)[], i: number) => (i >= 0 && i < s.length ? s[i] : null);
  const stateAt = showCur ? states[ci!] ?? 0 : 0;
  const names = [stateAt & BITS.noPicture && t('picture lost'), stateAt & BITS.black && t('black'), stateAt & BITS.frozen && t('frozen'), stateAt & BITS.noSound && t('sound lost'), stateAt & BITS.silence && t('silence'), stateAt & BITS.clip && t('clipping'), stateAt & BITS.lip && t('lip sync'), stateAt & BITS.loss && t('packets missing'), stateAt & BITS.ptp && t('PTP not locked')].filter(Boolean);
  return (
    <section className={big ? 'pr-pn pr-hist big' : 'pr-pn pr-hist'} aria-label={t('History')}>
      <div className="pr-ph">
        {t('History')}
        <span className="pr-note">{t('hover to read')}</span>
        <span className="pr-grow" />
        <div className="pr-tg" role="group" aria-label={t('Duration')}>
          {(
            [
              [60, '1 MIN'],
              [300, '5 MIN'],
              [600, '10 MIN'],
            ] as [number, string][]
          ).map(([r, label]) => (
            <button key={r} type="button" className={range === r ? 'on' : ''} aria-pressed={range === r} onClick={() => setRange(r)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {n === 0 ? (
        <p className="pr-none">{t('Measuring: the first seconds arrive.')}</p>
      ) : (
        <div className="pr-hist-body">
          <div className="pr-hist-labels">
            {LANES.map(([name]) => (
              <span key={name} className="lane">
                {t(name)}
              </span>
            ))}
            <span style={{ height: h }}>{t('Loudness M')}</span>
            <span style={{ height: h }}>AV (ms)</span>
            {big && <span style={{ height: h }}>{t('Missing')}</span>}
          </div>
          <div className="pr-hist-plot" onMouseMove={move} onMouseLeave={() => setCursor(null)}>
            {LANES.map(([name, red, amber]) => (
              <svg key={name} viewBox={`0 0 ${len} 10`} preserveAspectRatio="none" role="img" aria-label={t(name)} className="lane">
                <rect width={len} height="10" fill="#123222" />
                {runs(red, amber).map((r) => (
                  <rect key={r.x} x={r.x} width={Math.max(r.w, len / 300)} height="10" fill={r.c} />
                ))}
              </svg>
            ))}
            <svg viewBox={`0 0 ${len} 40`} preserveAspectRatio="none" role="img" aria-label={t('Loudness M')} style={{ height: h }}>
              <path d={`M0 ${(40 - (17 / 30) * 40).toFixed(1)}H${len}`} stroke="#2fd27a" strokeOpacity="0.4" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
              <path d={path(mom, -40, -10, 40)} fill="none" stroke="#7fa8ff" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            </svg>
            <svg viewBox={`0 0 ${len} 40`} preserveAspectRatio="none" role="img" aria-label={t('Lip sync')} style={{ height: h }}>
              <rect y="15" width={len} height="10" fill="#2fd27a" fillOpacity="0.07" />
              <path d={path(lip, -20, 20, 40)} fill="none" stroke="#7fa8ff" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            </svg>
            {big && (
              <svg viewBox={`0 0 ${len} 40`} preserveAspectRatio="none" role="img" aria-label={t('Missing')} style={{ height: h }}>
                {loss.map((v, i) => (v ? <rect key={i} x={i} y={40 - Math.min(38, 6 + Math.log2(1 + v) * 6)} width={Math.max(1, len / 300)} height={Math.min(38, 6 + Math.log2(1 + v) * 6)} fill="#5aa9ff" /> : null))}
              </svg>
            )}
            <div className="pr-axis mono">
              {axis.map((x, i) => (
                <span key={i}>{x}</span>
              ))}
            </div>
            {showCur && (
              <>
                <div className="pr-cur" style={{ left: `${(ci! / Math.max(1, len - 1)) * 100}%` }} aria-hidden="true" />
                <div className="pr-tip mono" role="status" style={ci! / len > 0.7 ? { right: `${(1 - ci! / len) * 100 + 1}%` } : { left: `${(ci! / len) * 100 + 1}%` }}>
                  <b>{hms(cursor! * 1000)}</b>
                  <span>{t('Loudness M')}</span>
                  <span>{fmt(at(mom, ci!))} LUFS</span>
                  <span>{t('Lip sync')}</span>
                  <span>{at(lip, ci!) == null ? '—' : `${sgn(at(lip, ci!))} ms`}</span>
                  <span>{t('State')}</span>
                  <span>{names.length ? names.join(' · ') : t('compliant')}</span>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function Journal({ src, hist, cursor, setCursor, big }: { src: Source; hist: History | null; cursor: number | null; setCursor: (v: number | null) => void; big?: boolean }) {
  const [filter, setFilter] = useState<'all' | 'warn' | 'error'>('all');
  const events = (hist?.events ?? []).filter((e) => filter === 'all' || (filter === 'warn' && e.level !== 'info') || (filter === 'error' && e.level === 'error'));
  const csv = () => {
    const rows = [['time', 'level', 'event'], ...(hist?.events ?? []).map((e) => [new Date(e.t).toISOString(), e.level, eventText(e)])];
    const blob = new Blob([rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `sonde-${src.label.replace(/[^\w-]+/g, '_')}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <section className={big ? 'pr-pn pr-journal big' : 'pr-pn pr-journal'} aria-label={t('Event log')}>
      <div className="pr-ph">
        {t('Log')}
        <span className="mono pr-count">{hist?.total ?? 0}</span>
        <span className="pr-grow" />
        <div className="pr-tg" role="group" aria-label={t('Level')}>
          {(
            [
              ['all', t('ALL')],
              ['warn', t('WARNINGS')],
              ['error', t('ERRORS')],
            ] as ['all' | 'warn' | 'error', string][]
          ).map(([f, label]) => (
            <button key={f} type="button" className={filter === f ? 'on' : ''} aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {label}
            </button>
          ))}
        </div>
        <button type="button" className="pr-ib" title={t('Export as CSV')} onClick={csv}>
          <Download size={13} />
        </button>
      </div>
      <div className="pr-events mono">
        {events.length === 0 && <p className="pr-none">{t('Nothing at this level.')}</p>}
        {events.map((e) => {
          const sec = Math.floor(e.t / 1000);
          return (
            <button key={e.id} type="button" className={cursor === sec ? 'pr-evt sel' : 'pr-evt'} title={t('Put the cursor at this time')} onClick={() => setCursor(sec)}>
              <time>{hms(e.t)}</time>
              <i className={e.level === 'error' ? 'r' : e.level === 'warn' ? 'a' : 'o'} />
              <span>{eventText(e)}</span>
              <em>{typeof e.args?.s === 'number' ? `${fmt(e.args.s as number)} s` : ''}</em>
            </button>
          );
        })}
      </div>
    </section>
  );
}

// ---------- Réseau ----------

/** La réception d'un flux réseau (décodé par le Core) ou d'une source NDI / AES67 ouverte
 *  pour la sonde : l'état, le débit d'images, la réserve anti-gigue et ses rattrapages. */
export function Reception({ src, st, hist }: { src: Source; st: State; hist: History | null }) {
  const s = st.stream;
  const r = st.receiver;
  const state = s?.state ?? r?.state ?? '—';
  const ok = state === 'running';
  const repeated = s?.repeated ?? r?.repeated ?? 0;
  return (
    <div className="pr-col">
      <div className="pr-row">
        <section className="pr-pn pr-ptp" aria-label={t('Reception')}>
          <div className="pr-ph">
            {t('Reception · {name}', { name: src.label })}
            <span className="pr-grow" />
            <span className="pr-led">
              <i className={ok ? 'g' : s?.error || r?.error ? 'r' : 'a'} />
              {ok ? t('RECEIVING') : state.toUpperCase()}
            </span>
          </div>
          <div className="pr-kv mono">
            <span>{t('Format')}</span>
            <b>{s?.format ?? r?.format ?? '—'}</b>
            <span>{t('Pictures per second')}</span>
            <b>{fmt(s?.fps ?? r?.fps, 2)}</b>
            <span>{t('Pictures received')}</span>
            <b>{(s?.frames ?? r?.frames ?? 0).toLocaleString()}</b>
            {s && (
              <>
                <span>{t('Anti-jitter buffer')}</span>
                <b>{`${fmt(s.bufferMs, 0)} ms`}</b>
                <span>{t('Decoder')}</span>
                <b>{s.decoder ?? '—'}</b>
                <span>{t('Restarts')}</span>
                <b className={s.restarts ? 'a' : ''}>{s.restarts}</b>
              </>
            )}
            {r && (
              <>
                <span>{t('Sound channels')}</span>
                <b>{r.channels || '—'}</b>
              </>
            )}
            <span>{t('Pictures repeated (late)')}</span>
            <b className={repeated ? 'a' : 'g'}>{repeated.toLocaleString()}</b>
            {s && (
              <>
                <span>{t('Pictures dropped (catching up)')}</span>
                <b className={s.dropped ? 'a' : 'g'}>{s.dropped.toLocaleString()}</b>
              </>
            )}
          </div>
          {s && s.source.length > 0 && (
            <div className="pr-src-lines mono">
              {s.source.map((l) => (
                <div key={l}>{l}</div>
              ))}
            </div>
          )}
          {(s?.error || r?.error) && <p className="pr-none">{friendly(s?.error ?? r?.error ?? '')}</p>}
          {r && <p className="pr-none">{t('Received for the probe only, while it is open: it stops by itself 20 s after the probe is left.')}</p>}
        </section>
        <HistoryPanel hist={hist} big cursor={null} setCursor={() => {}} />
      </div>
      {s?.srt && <SrtPanel link={s.srt} />}
    </div>
  );
}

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
  const recent = link.history.slice(-300);
  const sum = (k: 'lost' | 'retransmitted' | 'dropped') => recent.reduce((a, x) => a + x[k], 0);
  const lostPct = link.received + link.lost > 0 ? (100 * link.lost) / (link.received + link.lost) : 0;
  const crypt = link.encryption ? SRT_CRYPT[link.encryption] ?? link.encryption : null;
  return (
    <section className="pr-pn pr-srt" aria-label={t('SRT link')}>
      <div className="pr-ph">
        {t('SRT link · {mode}', { mode: t(SRT_MODE[link.mode]) })}
        <span className="pr-note">{t('measured by the Core, once a second')}</span>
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
          <b className={link.connections > 1 ? 'a' : ''} title={t('Since the input started: more than one means the link has dropped')}>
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
          <b className={on && link.latencyMs > 0 && link.rttMs * 4 > link.latencyMs ? 'a' : ''} title={t('SRT has this much time to get a lost packet sent again: at least 4 round trips is advised')}>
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
          <b>{link.received.toLocaleString()}</b>
          <span>{t('Lost on the way')}</span>
          <b className={link.lost ? 'a' : 'g'} title={t('{n} over the last 5 min', { n: sum('lost').toLocaleString() })}>
            {`${link.lost.toLocaleString()} (${fmt(lostPct, 2)} %)`}
          </b>
          <span>{t('Sent again')}</span>
          <b title={t('{n} over the last 5 min', { n: sum('retransmitted').toLocaleString() })}>{link.retransmitted.toLocaleString()}</b>
          <span>{t('Missing (too late)')}</span>
          <b className={link.dropped ? 'r' : 'g'} title={t('Packets still missing when their time came: the picture or the sound is damaged. {n} over the last 5 min', { n: sum('dropped').toLocaleString() })}>
            {link.dropped.toLocaleString()}
          </b>
          <span>{t('Arrived too late')}</span>
          <b className={link.belated ? 'a' : ''}>{link.belated.toLocaleString()}</b>
          {link.undecrypted > 0 && (
            <>
              <span>{t('Not decrypted')}</span>
              <b className="r">{link.undecrypted.toLocaleString()}</b>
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
  const bad1 = p1.some((c) => c.recent > 0);
  const bad2 = p2.some((c) => c.recent > 0);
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
          const cls = c.recent > 0 ? (prio === 1 ? 'r' : 'a') : 'g';
          return (
            <tr key={c.id}>
              <td title={d ? t(d[2]) : undefined}>
                <span className="pr-led pr-ts-chk">
                  <i className={ts.connected ? cls : 'o'} />
                  <span className="dim">{d?.[0]}</span> {d ? t(d[1]) : c.id}
                </span>
              </td>
              <td className={c.recent > 0 ? cls : 'dim'}>{c.recent.toLocaleString()}</td>
              <td className={c.total > 0 ? '' : 'dim'}>{c.total.toLocaleString()}</td>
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
            <span className="pr-note">{t('errors over the last {n} min, total since the probe opened', { n: min })}</span>
            <span className="pr-grow" />
            <span className="pr-led">
              <i className={!ts.connected ? 'o' : bad1 ? 'r' : bad2 ? 'a' : 'g'} />
              {!ts.connected ? t('NOT READ') : bad1 ? t('PRIORITY 1 ERRORS') : bad2 ? t('PRIORITY 2 ERRORS') : t('COMPLIANT')}
            </span>
          </div>
          {!ts.connected && ts.error && <p className="pr-none">{t('The stream relay of the Core cannot be read: {e}', { e: friendly(ts.error) })}</p>}
          <p className={`pr-none pr-ts-origin${ts.original ? '' : ' copy'}`}>
            {ts.original
              ? t('Measured on the original stream: the multicast packets as they arrive on the network.')
              : t('Measured on the copy of the Core (remultiplexed when received): structure, bit rates and PTS are those of the source; continuity, PCR and tables are those of the copy. The original stream is read for UDP and RTP multicast inputs.')}
          </p>
          <div className="pr-ts-checks">
            <div className="pr-table">{table(p1, 1)}</div>
            <div className="pr-table">{table(p2, 2)}</div>
          </div>
          <p className="pr-none pr-ts-foot">{t('PCR accuracy (2.4) needs the arrival time of each packet on the network, which is not kept up to the probe: it is not measured.')}</p>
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
                    <td>{p.packets.toLocaleString()}</td>
                    <td className={p.cc ? 'r' : 'dim'}>{p.cc.toLocaleString()}</td>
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

export function Network({ src, st, hist }: { src: Source; st: State | null; hist: History | null }) {
  const ip = st?.ip;
  if (!ip && (st?.stream || st?.receiver)) return <Reception src={src} st={st} hist={hist} />;
  if (!ip) {
    return (
      <section className="pr-pn">
        <div className="pr-ph">{t('Network')}</div>
        <p className="pr-none">{src.kind === 'stream' ? t('{name}: the details of the network stream are in Sources › Network streams.', { name: src.label }) : t('{name} does not arrive over the network: no network measure for this source.', { name: src.label })}</p>
      </section>
    );
  }
  const us = (v: number | null | undefined) => (v == null ? '—' : v >= 1000 ? `${fmt(v / 1000, 2)} ms` : `${fmt(v, 0)} µs`);
  const p = ip.ptp;
  return (
    <div className="pr-col">
      <section className="pr-pn" aria-label={t('RTP packets')}>
        <div className="pr-ph">
          {t('RTP packets · {name}', { name: src.label })}
          {ip.redundant && <span className="pr-note">{t('red and blue (SMPTE 2022-7)')}</span>}
          <span className="pr-note">{t('missing and lost: over the last {n} min', { n: Math.round((ip.recentS ?? 300) / 60) })}</span>
        </div>
        <div className="pr-table">
          <table className="mono">
            <thead>
              <tr>
                <th scope="col">{t('Flow')}</th>
                <th scope="col">{t('Address')}</th>
                <th scope="col">{t('State')}</th>
                <th scope="col">{t('Packets')}</th>
                <th scope="col">{ip.redundant ? t('Missing red') : t('Missing')}</th>
                {ip.redundant && <th scope="col">{t('Missing blue')}</th>}
                {ip.redundant && <th scope="col">{t('Lost')}</th>}
                <th scope="col">{t('RTP → arrival')}</th>
                <th scope="col">{t('min / max')}</th>
                <th scope="col">{t('Bit rate')}</th>
                <th scope="col">{t('min / max')}</th>
                <th scope="col">{t('Packets/s')}</th>
                <th scope="col">{t('Rejected')}</th>
              </tr>
            </thead>
            <tbody>
              {ip.flows.map((f) => {
                const io = f.io;
                // Le total, depuis que le flux est ouvert (les pertes du branchement comprises).
                const since = (n: number) => t('{n} since the flow was opened', { n: n.toLocaleString() });
                return (
                  <tr key={f.id}>
                    <td title={f.sender ? f.name : undefined}>{f.standard ? `${f.sender || f.name} (${t(KIND_LABEL[f.essence] ?? f.essence)})` : f.name}</td>
                    <td className="dim">
                      {f.red}
                      {f.blue ? ` · ${f.blue}` : ''}
                    </td>
                    <td className={io?.state === 'running' ? 'g' : 'a'}>{io?.state ?? '—'}</td>
                    <td>{io ? io.packets.toLocaleString() : '—'}</td>
                    {deadLeg(io, 0) ? <td className="a">{t('nothing received')}</td> : <td title={io ? since(ip.redundant ? io.legs[0]?.lost ?? 0 : io.lost) : undefined}>{io ? (ip.redundant ? io.recent?.legs[0] ?? io.legs[0]?.lost ?? 0 : io.recent?.lost ?? io.lost).toLocaleString() : '—'}</td>}
                    {ip.redundant && (deadLeg(io, 1) ? <td className="a">{t('nothing received')}</td> : <td title={io ? since(io.legs[1]?.lost ?? 0) : undefined}>{io ? (io.recent?.legs[1] ?? io.legs[1]?.lost ?? 0).toLocaleString() : '—'}</td>)}
                    {ip.redundant && (
                      <td className={(io?.recent?.unrecovered ?? io?.unrecovered) ? 'r' : 'g'} title={io ? since(io.unrecovered) : undefined}>
                        {io ? (io.recent?.unrecovered ?? io.unrecovered).toLocaleString() : '—'}
                      </td>
                    )}
                    <td>{us(io?.rtpLateUs)}</td>
                    <td className="dim">{io?.rtpLateMinUs != null ? `${us(io.rtpLateMinUs)} · ${us(io.rtpLateMaxUs)}` : '—'}</td>
                    <td>{io?.mbps != null ? `${fmt(io.mbps, 1)} Mb/s` : '—'}</td>
                    <td className="dim">{io?.mbpsMin != null ? `${fmt(io.mbpsMin, 1)} · ${fmt(io.mbpsMax, 1)}` : '—'}</td>
                    <td title={io?.ppsMin != null ? `min ${io.ppsMin} · max ${io.ppsMax}` : undefined}>{io?.pps != null ? Math.round(io.pps).toLocaleString() : '—'}</td>
                    <td className={(io?.wrongSsrc ?? 0) + (io?.wrongPt ?? 0) > 0 ? 'a' : ''} title={t('Wrong SSRC · wrong payload type')}>
                      {io ? `${(io.wrongSsrc ?? 0).toLocaleString()} · ${(io.wrongPt ?? 0).toLocaleString()}` : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      <div className="pr-row">
        <HistoryPanel hist={hist} big cursor={null} setCursor={() => {}} />
        <section className="pr-pn pr-ptp" aria-label={t('PTP clock')}>
          <div className="pr-ph">
            {t('PTP clock (ST 2059-2)')}
            <span className="pr-grow" />
            <span className="pr-led">
              <i className={p.locked ? 'g' : 'r'} />
              {p.locked ? t('LOCKED') : p.running ? (p.portState ?? t('NOT LOCKED')) : t('NOT RUNNING')}
            </span>
          </div>
          <div className="pr-kv mono">
            <span>{t('Offset')}</span>
            <b>{p.offsetNs == null ? '—' : `${sgn(p.offsetNs, 0)} ns`}</b>
            <span>{t('Jitter')}</span>
            <b>{p.jitterNs == null ? '—' : `${fmt(p.jitterNs, 0)} ns`}</b>
            <span>{t('Domain')}</span>
            <b>{p.domain}</b>
            <span>{t('Grandmaster')}</span>
            <b>{p.grandmaster ?? '—'}</b>
          </div>
          {p.message && <p className="pr-none">{friendly(p.message)}</p>}
        </section>
      </div>
    </div>
  );
}
