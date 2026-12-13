// La sonde : en tête le bandeau d'état (OK / Alerte / Défaut, la cause, depuis quand) ; à gauche
// l'image (bandeau VIDÉO / SON / ANC, timecode, écoute DIM / muet, mesures clés et leur courbe) ;
// à droite les onglets Signal, Transport, Données, Historique.
import { getPref, setPref } from './prefs';
import { useEffect, useRef, useState } from 'react';
import { Maximize } from 'lucide-react';
import { Badge, Volume, Vu, t } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { usePoll } from './poll';
import { useLive } from './probe/live';
import { useGrade, type Gamut, type Transfer } from './probe/grade';
import { EpgCard, SpecBand, TRANSFER_NAME, enc, silentChannels, usePlayedLevels, useSound, type History, type Source, type State, Receiving } from './probe/parts';
import { HistoryTab, KeyMeasures, SignalTab, StatusBanner, TransportTab, channelNames, tabGravity } from './probe/health';

export interface Me {
  user: { id: string; name: string; display: string; admin: boolean; groups: string[]; lang: string; theme: string };
  canEdit: boolean;
  version: string;
  server: string;
  mxl: boolean;
  /** Le Core, vu du navigateur : les réglages de Probe y sont. */
  cockpit?: string | null;
}

type Tab = 'signal' | 'transport' | 'data' | 'history';
const TABS: [Tab, string][] = [
  ['signal', 'Signal'],
  ['transport', 'Transport'],
  ['data', 'Data'],
  ['history', 'History'],
];

/** La largeur de l'image (px), réglée à la poignée et gardée ; null : celle par défaut. */
function useLeftWidth(): [number | null, (w: number | null) => void] {
  const [w, setW] = useState<number | null>(() => {
    const v = Number(getPref('left'));
    return v > 0 ? v : null;
  });
  const set = (v: number | null) => {
    setW(v);
    try {
      if (v == null) setPref('left', null);
      else setPref('left', String(Math.round(v)));
    } catch {
      /* rien */
    }
  };
  return [w, set];
}

/** La poignée entre l'image et les infos : glissée, elle règle la largeur ; double-clic : par défaut. */
function Gutter({ box, onWidth }: { box: React.RefObject<HTMLDivElement | null>; onWidth: (w: number | null) => void }) {
  const [drag, setDrag] = useState(false);
  const limit = (x: number) => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return x;
    return Math.max(420, Math.min(r.width - 380, x - r.left));
  };
  return (
    <div
      className={drag ? 'pb-gutter on' : 'pb-gutter'}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('Width of the picture')}
      title={t('Drag to change the width (double-click: default)')}
      onPointerDown={(e) => {
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        setDrag(true);
      }}
      onPointerMove={(e) => drag && onWidth(limit(e.clientX))}
      onPointerUp={() => setDrag(false)}
      onPointerCancel={() => setDrag(false)}
      onDoubleClick={() => onWidth(null)}
      onKeyDown={(e) => {
        const r = box.current?.querySelector('.pb-left')?.getBoundingClientRect();
        if (!r || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
        e.preventDefault();
        onWidth(limit(r.right + (e.key === 'ArrowLeft' ? -40 : 40)));
      }}
      tabIndex={0}
    />
  );
}

export function ProbeView({ src, dimDb }: { src: Source; me: Me | null; dimDb: number }) {
  const [sound, setSound] = useSound();
  const [dim, setDim] = useState(false);
  const split = useRef<HTMLDivElement>(null);
  const [leftW, setLeftW] = useLeftWidth();
  const [loud, setLoud] = useState('');
  const [tab, setTab] = useState<Tab>(() => {
    const v = getPref('tab');
    return TABS.some(([k]) => k === v) ? (v as Tab) : 'signal';
  });
  const st = usePoll<State>(`/api/analyze/state?source=${enc(src.key)}&loud=${enc(loud)}`, 150);
  // Les 5 dernières minutes, une valeur par seconde : les courbes des mesures clés.
  const h5 = usePoll<History>(`/api/analyze/history?source=${enc(src.key)}&range=300`, 2000);
  const [range, setRange] = useState(3600);
  const hist = usePoll<History>(tab === 'history' ? `/api/analyze/history?source=${enc(src.key)}&range=${range}` : null, 10000);
  const [solo, setSolo] = useState<number[]>([]);
  useEffect(() => {
    setSolo(st?.solo ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src.key, JSON.stringify(st?.solo)]);
  useEffect(() => {
    try {
      setPref('tab', tab);
    } catch {
      /* rien */
    }
  }, [tab]);
  const toggleSolo = (c: number) => {
    const next = solo.includes(c) ? solo.filter((x) => x !== c) : [...solo, c].sort((a, b) => a - b);
    setSolo(next);
    void api('POST', `/api/analyze/solo?source=${enc(src.key)}&solo=${next.join(',')}`).catch((e) => console.warn(friendly(e)));
  };
  // L'image et le son en temps réel ; DIM : le son baissé de l'atténuation réglée (-20 dB par défaut).
  const video = useRef<HTMLVideoElement>(null);
  const live = useLive(video, `/api/analyze/live.mp4?source=${enc(src.key)}&w=1280`, { muted: sound.muted, volume: dim ? sound.volume * 10 ** (dimDb / 20) : sound.volume });
  const played = usePlayedLevels(video, st, live.state === 'playing');
  // Sans son du tout : pas de vumètres.
  const levels = st?.soundless ? [] : (played ?? st?.audio?.levels ?? []);
  const tg = tabGravity(st);
  return (
    <div className="pb-probe">
      <StatusBanner st={st} />
      <div className="pb-split pr" ref={split}>
        <section className="pb-left" aria-label={t('Picture')} style={leftW ? { width: leftW } : undefined}>
          <Picture src={src} st={st} live={live} video={video} levels={levels} />
          <div className="pb-listen">
            <div className="who">
              {src.label}
              <em>{levels.length > 2 ? `1-${levels.length}` : levels.length === 2 ? '1+2' : levels.length ? '1' : '—'}</em>
              {solo.length > 0 && <Badge tone="warn">SOLO {solo.join(',')}</Badge>}
            </div>
            <span className="pb-lat mono">
              {live.state === 'playing' ? t('live · {ms} ms', { ms: Math.round((live.lag ?? 0) * 1000 + 120) }) : live.state === 'connecting' ? t('connecting…') : t('waiting for the source')}
              {live.blocked ? ` · ${t('click the page for sound')}` : ''}
            </span>
            <button type="button" className={dim ? 'st-btn on' : 'st-btn'} aria-pressed={dim} title={t('Lower the sound by {n} dB', { n: -dimDb })} onClick={() => setDim(!dim)}>
              DIM
            </button>
            <Volume value={sound.volume} muted={sound.muted} onChange={(volume) => setSound({ muted: false, volume })} onMuted={(muted) => setSound({ ...sound, muted })} muteTitle={t('Mute')} unmuteTitle={t('Sound on')} label={t('Volume')} />
          </div>
          <div className="pb-lfoot">
            <KeyMeasures src={src} st={st} h5={h5} />
          </div>
        </section>
        <Gutter box={split} onWidth={setLeftW} />
        <section className="pb-right">
          <div className="pb-tabs" role="tablist">
            {TABS.map(([k, label]) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
                {t(label)}
                {k !== 'history' && tg[k] !== 'ok' && <i className={`pb-tdot ${tg[k]}`} />}
              </button>
            ))}
          </div>
          <div className="pb-pane">
            {tab === 'signal' && <SignalTab src={src} st={st} h5={h5} video={video} on={live.state === 'playing'} levels={levels} solo={solo} onSolo={toggleSolo} loud={loud} setLoud={setLoud} />}
            {tab === 'transport' && <TransportTab src={src} st={st} h5={h5} />}
            {tab === 'data' && <AncTab st={st} />}
            {tab === 'history' && <HistoryTab src={src} hist={hist} range={range} setRange={setRange} />}
          </div>
        </section>
      </div>
    </div>
  );
}

// ---------- L'image ----------

function Picture(p: { src: Source; st: State | null; live: ReturnType<typeof useLive>; video: React.RefObject<HTMLVideoElement | null>; levels: { peak: number; rms?: number }[] }) {
  const { src, st, live, video, levels } = p;
  const [transfer, setTransfer] = useState<Transfer>('sdr');
  const [gamut, setGamut] = useState<Gamut>('709');
  const [toneMap, setToneMap] = useState(true);
  const [lut, setLut] = useState(true);
  const [falseColor, setFalseColor] = useState(false);
  const [cc, setCc] = useState(true);
  const graded = useRef<HTMLCanvasElement>(null);
  const hasVideo = !!src.video;
  const gradeOn = useGrade(video, graded, { transfer, gamut, toneMap, lut, falseColor }, hasVideo && live.state === 'playing');
  const full = () => void video.current?.parentElement?.requestFullscreen?.().catch(() => {});
  // Un outil n'est encadré que s'il agit sur l'image : la LUT et le tone mapping seulement pour une
  // source HDR ou en Rec. 2020, les sous-titres seulement s'il y en a.
  const converts = lut && (transfer !== 'sdr' || gamut === '2020');
  return (
    <>
      <SpecBand src={src} st={st} channels={levels.length} transfer={transfer} setTransfer={setTransfer} gamut={gamut} setGamut={setGamut} />
      <div className="pb-screen st-dark">
        <div className={hasVideo ? 'pic' : 'pic audio'}>
          <video ref={video} playsInline className={hasVideo ? '' : 'pr-hidden'} />
          {hasVideo && <canvas ref={graded} className={gradeOn ? 'pr-graded' : 'pr-graded off'} aria-hidden="true" />}
          {st?.settling || st?.disconnected ? <Receiving off={st?.disconnected} /> : hasVideo && live.state !== 'playing' && <div className="pb-lost">{live.state === 'connecting' ? t('Connecting…') : t('No picture')}</div>}
          {cc && st?.data?.captions && (
            <div className="pb-cc" aria-live="polite">
              {(st.data.ccText ?? []).map((l, i) => (
                <span key={i}>{l}</span>
              ))}
            </div>
          )}
          {st?.data?.timecode && <span className="pb-tc2 mono">{st.data.timecode}</span>}
          {!hasVideo && levels.length > 0 && (
            <div className="pb-avu-big">
              <Vu levels={levels} size="full" big numbers names={channelNames(levels.length)} silent={silentChannels(st)} zone={[-24, -12]} label={t('Levels per channel')} />
            </div>
          )}
          {hasVideo && (
            <div className="pb-tools" role="toolbar" aria-label={t('Picture tools')}>
              <button type="button" className={toneMap && converts ? 'on' : ''} aria-pressed={toneMap} onClick={() => setToneMap(!toneMap)} title={t('Tonal map: the luminance range of an HDR source on an SDR screen')}>
                <b>T.Map</b>
                <small>{toneMap ? 'ON' : 'OFF'}</small>
              </button>
              <button type="button" className={falseColor ? 'on' : ''} aria-pressed={falseColor} onClick={() => setFalseColor(!falseColor)} title={t('False colours: exposure read in colour bands')}>
                <b>F.Color</b>
                <small>{falseColor ? 'ON' : 'OFF'}</small>
              </button>
              <button type="button" className={converts ? 'on' : ''} aria-pressed={lut} onClick={() => setLut(!lut)} title={t('Lookup table: HDR preview conversion')}>
                <b>LUT</b>
                <small>{!lut ? 'OFF' : transfer === 'sdr' ? (gamut === '2020' ? '2020 → 709' : '—') : `${TRANSFER_NAME[transfer]} → sRGB`}</small>
              </button>
              <button type="button" className={cc && st?.data?.captions ? 'on cc' : 'cc'} aria-pressed={cc} onClick={() => setCc(!cc)} title={st?.data?.captions ? t('Closed captions: CEA-608 / 708') : t('No captions in the source')}>
                <b className="cc-box">CC</b>
                <small>{st?.data?.captions ? '608' : '—'}</small>
              </button>
              <button type="button" className="full" onClick={full} title={t('Full screen')} aria-label={t('Full screen')}>
                <Maximize size={22} />
              </button>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

// ---------- Les onglets ----------

function AncTab({ st }: { st: State | null }) {
  const d = st?.data;
  const rows: [string, string, string][] = [
    ['60h / 60h', t('Timecode ATC (ST 12-2)'), d?.timecode ?? '—'],
    ['61h / 01h', t('Captions CEA-608 in CDP (ST 334-1)'), d?.captions ? (d.ccText ?? []).slice(-1)[0] ?? '…' : '—'],
    ['41h / 05h', t('AFD and bars (ST 2016-3)'), d?.afd != null ? String(d.afd) : '—'],
    ['41h / 07h', 'SCTE 104', d?.scte104 ?? '—'],
  ];
  // Un flux TS : son guide des programmes (EIT) avec les autres données.
  if (st?.stream) rows.push(['PID 0x12', t('Programme guide (DVB EIT)'), st.stream.epg?.now?.name ?? '—']);
  return (
    <>
      <table className="st-table">
        <thead>
          <tr>
            <th>DID / SDID · PID</th>
            <th>{t('Type')}</th>
            <th>{t('Last value')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r[0]} className={r[2] === '—' ? 'dim' : ''}>
              <td className="st-mono">{r[0]}</td>
              <td>{r[1]}</td>
              <td className="st-mono">{r[2]}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="pb-g3">
        <div className="st-card">
          <header>
            <h2>{t('Captions · CC1')}</h2>
          </header>
          <div className="st-card-body">
            <div className="pb-ccbig st-dark">{d?.captions ? (d.ccText ?? []).map((l, i) => <span key={i}>{l}</span>) : <span className="st-muted">{t('No captions')}</span>}</div>
          </div>
        </div>
        <div className="st-card">
          <header>
            <h2>{t('Timecode')}</h2>
          </header>
          <div className="st-card-body">
            <div className="pb-bigtc">{d?.timecode ?? '--:--:--:--'}</div>
          </div>
        </div>
        <div className="st-card">
          <header>
            <h2>AFD</h2>
          </header>
          <div className="st-card-body">
            <div className="pb-afd st-dark">
              <i />
              {d?.afd != null ? `AFD ${d.afd}` : t('No AFD')}
            </div>
          </div>
        </div>
      </div>
      {st?.stream && <EpgCard stream={st.stream} />}
    </>
  );
}
