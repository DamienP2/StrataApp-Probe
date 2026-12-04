// La sonde, disposée comme la maquette : à gauche l'image (patte 2022-7, bandeau VIDÉO / SON /
// ANC, vumètres à droite de l'image, timecode, écoute DIM / muet, chiffres clés, événements) ; à
// droite les onglets État, Réseau, Flux de paquets, Vidéo, Son, Ancillaire.
import { getPref, setPref } from './prefs';
import { useEffect, useRef, useState } from 'react';
import { Maximize } from 'lucide-react';
import { Badge, Kpi, Segmented, Volume, t } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { usePoll } from './poll';
import { useLive } from './probe/live';
import { useScopes, type WaveMode } from './probe/scopes';
import { useGrade, type Gamut, type Transfer } from './probe/grade';
import {
  EpgCard, HistoryPanel, Journal, LipSync, Loudness, Meters, Network, Phase, Reception, SpecBand, TransportPanels, Spectrum,
  TRANSFER_NAME, enc, flagText, fmt, sgn, usePlayedLevels, useSound,
  silentChannels, type History, type Source, type State,
  Receiving, deadLeg, lostOf, redundant,
} from './probe/parts';

export interface Me {
  user: { id: string; name: string; display: string; admin: boolean; groups: string[]; lang: string; theme: string };
  canEdit: boolean;
  version: string;
  server: string;
  mxl: boolean;
  /** Le Core, vu du navigateur : les réglages de Probe y sont. */
  cockpit?: string | null;
}

type Tab = 'status' | 'network' | 'packets' | 'video' | 'audio' | 'anc' | 'history';
const TABS: [Tab, string][] = [
  ['status', 'Status'],
  ['network', 'Network'],
  ['packets', 'Packet flow'],
  ['video', 'Video'],
  ['audio', 'Audio'],
  ['anc', 'Ancillary'],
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
  const [tab, setTab] = useState<Tab>(() => (getPref('tab') as Tab) || 'audio');
  const st = usePoll<State>(`/api/analyze/state?source=${enc(src.key)}&loud=${enc(loud)}`, 150);
  const hist = usePoll<History>(`/api/analyze/history?source=${enc(src.key)}`, 2000);
  const [solo, setSolo] = useState<number[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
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
  const levels = played ?? st?.audio?.levels ?? [];
  return (
    <div className="pb-split pr" ref={split}>
      <section className="pb-left" aria-label={t('Picture')} style={leftW ? { width: leftW } : undefined}>
        <Picture src={src} st={st} live={live} video={video} levels={levels} solo={solo} onSolo={toggleSolo} />
        <div className="pb-listen">
          <div className="who">
            {src.label}
            <em>{levels.length > 2 ? `1-${levels.length}` : levels.length === 2 ? '1+2' : levels.length ? '1' : '—'}</em>
            {solo.length > 0 && <Badge tone="warn">SOLO {solo.join(',')}</Badge>}
          </div>
          <button type="button" className={dim ? 'st-btn on' : 'st-btn'} aria-pressed={dim} title={t('Lower the sound by {n} dB', { n: -dimDb })} onClick={() => setDim(!dim)}>
            DIM
          </button>
          <Volume value={sound.volume} muted={sound.muted} onChange={(volume) => setSound({ muted: false, volume })} onMuted={(muted) => setSound({ ...sound, muted })} muteTitle={t('Mute')} unmuteTitle={t('Sound on')} label={t('Volume')} />
        </div>
        <div className="pb-lfoot">
          <Kpis src={src} st={st} />
        </div>
      </section>
      <Gutter box={split} onWidth={setLeftW} />
      <section className="pb-right">
        <div className="pb-tabs" role="tablist">
          {TABS.map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
              {t(label)}
              {k === 'status' && (st?.alarms ?? []).some((a) => a.level !== 'info') && <span className="n">{(st?.alarms ?? []).filter((a) => a.level !== 'info').length}</span>}
            </button>
          ))}
        </div>
        <div className="pb-pane">
          {tab === 'status' && <StatusTab src={src} st={st} />}
          {tab === 'network' && <Network src={src} st={st} hist={hist} />}
          {tab === 'packets' && (st?.ip ? <Reception src={src} st={st} hist={hist} /> : st?.ts ? <TransportPanels ts={st.ts} /> : <Nothing text={t('Packet measures are for ST 2110 flows and network streams.')} />)}
          {tab === 'video' && <VideoTab src={src} video={video} on={live.state === 'playing'} st={st} />}
          {tab === 'audio' && <AudioTab src={src} st={st} levels={levels} solo={solo} onSolo={toggleSolo} loud={loud} setLoud={setLoud} />}
          {tab === 'anc' && <AncTab st={st} />}
          {tab === 'history' && (
            <>
              <HistoryPanel hist={hist} big cursor={cursor} setCursor={setCursor} />
              <Journal src={src} hist={hist} cursor={cursor} setCursor={setCursor} big />
            </>
          )}
        </div>
      </section>
    </div>
  );
}

function Nothing({ text }: { text: string }) {
  return <p className="st-muted pb-nothing">{text}</p>;
}

// ---------- L'image ----------

function Picture(p: { src: Source; st: State | null; live: ReturnType<typeof useLive>; video: React.RefObject<HTMLVideoElement | null>; levels: { peak: number; rms?: number }[]; solo: number[]; onSolo: (c: number) => void }) {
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
  const alarms = (st?.alarms ?? []).filter((x) => x.level !== 'info');
  const legs = st?.ip?.flows?.find((f) => f.essence === 'video')?.io?.legs ?? [];
  return (
    <>
      <div className="pb-lhead">
        <h1>{src.label}</h1>
        {st?.ip?.redundant && (
          <div className="pb-legs" title={t('Received legs (SMPTE 2022-7)')}>
            <span className="on">Auto</span>
            {[t('Primary'), t('Secondary')].map((l, i) => (
              <span key={l} className={legs[i] && legs[i].packets > 0 ? 'live' : ''}>
                {l}
              </span>
            ))}
          </div>
        )}
      </div>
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
          {alarms.length > 0 && (
            <div className="pr-flags">
              {alarms.map((x) => (
                <span key={x.code} className={`pr-flag mono ${x.level === 'error' ? 'r' : 'a'}`}>
                  {flagText(x)}
                </span>
              ))}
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
      {st?.data?.timecode && (
        <div className="pb-tc st-dark">
          <span>{st.data.timecode}</span>
        </div>
      )}
      <div className="pb-live mono">
        {live.state === 'playing' ? t('live · {ms} ms', { ms: Math.round((live.lag ?? 0) * 1000 + 120) }) : live.state === 'connecting' ? t('connecting…') : t('waiting for the source')}
        {live.blocked ? ` · ${t('click the page for sound')}` : ''}
      </div>
    </>
  );
}

function Kpis({ src, st }: { src: Source; st: State | null }) {
  const lo = st?.audio?.loudness;
  const lip = st?.lipsync;
  const lipOn = !!lip?.detected && lip.offset != null;
  const flows = st?.ip?.flows ?? [];
  // Sur les dernières minutes : les compteurs du Core gardent pour toujours les pertes du branchement.
  // Perdus : comme le Core, en 2022-7 seulement ce qu'aucun des deux réseaux n'a apporté.
  const lost = flows.reduce((n, f) => n + lostOf(f.io), 0);
  const oneNet = flows.some((f) => deadLeg(f.io, 0) || deadLeg(f.io, 1));
  // Manquants sur un réseau, rattrapés par l'autre (hors réseau qui ne reçoit rien).
  const madeUp = flows.reduce((n, f) => n + (redundant(f.io) && !oneNet ? Math.max(0, (f.io?.recent?.lost ?? 0) - (f.io?.recent?.unrecovered ?? 0)) : 0), 0);
  const window = Math.round((st?.ip?.recentS ?? 300) / 60);
  const mbps = flows.reduce((n, f) => n + (f.io?.mbps ?? 0), 0);
  const kpi = (cls: string, label: string, value: string, unit: string) => <Kpi tone={cls === 'ok' || cls === 'warn' || cls === 'bad' ? cls : undefined} label={label} value={value} unit={unit} />;
  return (
    <div className="pb-kpis">
      {kpi(lo?.integrated != null ? 'ok' : '', t('Integrated loudness'), fmt(lo?.integrated), 'LUFS')}
      {kpi(lipOn ? (Math.abs(lip!.offset!) <= 5 ? 'ok' : 'warn') : '', t('AV sync'), lipOn ? sgn(lip!.offset) : '—', 'ms')}
      {st?.ts && !st.ip ? (
        // Un flux réseau : les erreurs de continuité du transport (des paquets TS perdus).
        (() => {
          const cc = st.ts.checks?.find((c) => c.id === 'cc')?.recent ?? 0;
          const min = Math.round((st.ts.recentS ?? 300) / 60);
          return kpi(!st.ts.connected ? 'warn' : cc > 0 ? 'bad' : 'ok', t('Continuity · {n} min', { n: min }), st.ts.connected ? cc.toLocaleString() : '—', cc ? t('TS packets lost') : '');
        })()
      ) : kpi(lost > 0 ? 'bad' : oneNet ? 'warn' : 'ok', t('Lost packets · {n} min', { n: window }), st?.ip ? String(lost) : '—', lost ? t('lost') : oneNet ? t('one network missing') : madeUp ? t('{n} made up by 2022-7', { n: madeUp.toLocaleString() }) : '')}
      {kpi('', t('Bit rate'), st?.ip ? (mbps >= 1000 ? fmt(mbps / 1000, 2) : fmt(mbps, 1)) : '—', st?.ip ? (mbps >= 1000 ? 'Gb/s' : 'Mb/s') : '')}
      {src.audio.length === 0 && null}
    </div>
  );
}

// ---------- Les onglets ----------

function StatusTab({ src, st }: { src: Source; st: State | null }) {
  const lo = st?.audio?.loudness;
  const ptp = st?.ip?.ptp;
  const card = (title: string, rows: [string, string][], badge?: React.ReactNode) => (
    <div className="st-card">
      <header>
        <h2>{title}</h2>
        <span className="st-spacer" />
        {badge}
      </header>
      <div className="st-card-body">
        <dl className="pb-kv">
          {rows.map(([k, v]) => (
            <div key={k} style={{ display: 'contents' }}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
  return (
    <>
      <div className="pb-cards">
        {src.video && card(t('Video'), [[t('Format'), st?.format ?? '—'], [t('Luma (average)'), fmt(st?.video?.luma)], [t('Out of gamut'), `${fmt(st?.video?.gamut)} %`], [t('Frozen'), st?.frozen ? `${fmt(st.frozen)} s` : t('no')]], st?.video ? <Badge tone="ok">{t('Present')}</Badge> : <Badge tone="bad">{t('Absent')}</Badge>)}
        {src.audio.length > 0 && card(t('Audio'), [[t('Channels'), String(st?.audio?.levels.length ?? 0)], [t('Integrated loudness'), `${fmt(lo?.integrated)} LUFS`], [t('Loudness range'), `${fmt(lo?.lra)} LU`], [t('True peak'), `${fmt(lo?.truePeak)} dBTP`]], st?.audio ? <Badge tone="ok">{t('Present')}</Badge> : <Badge tone="bad">{t('Absent')}</Badge>)}
        {src.video && src.audio.length > 0 && card(t('AV sync'), [[t('Offset'), st?.lipsync?.detected && st.lipsync.offset != null ? `${sgn(st.lipsync.offset)} ms` : t('no sync test pattern')]])}
        {st?.ip && card(t('Clock'), [[t('PTP'), ptp?.locked ? t('locked · domain {d}', { d: ptp.domain }) : t('not locked')], [t('Grandmaster'), ptp?.grandmaster ?? '—'], [t('Offset'), ptp?.offsetNs != null ? `${fmt(ptp.offsetNs, 0)} ns` : '—']])}
        {card(t('Data'), [[t('Timecode'), st?.data?.timecode ?? '—'], [t('Captions'), st?.data?.captions ? 'CEA-608' : '—'], [t('AFD'), st?.data?.afd != null ? String(st.data.afd) : '—'], ['SCTE 104', st?.data?.scte104 ?? '—']])}
      </div>
    </>
  );
}

function VideoTab({ src, video, on, st }: { src: Source; video: React.RefObject<HTMLVideoElement | null>; on: boolean; st: State | null }) {
  const wave = useRef<HTMLCanvasElement>(null);
  const vec = useRef<HTMLCanvasElement>(null);
  const [sub, setSub] = useState<'wave' | 'vector'>('wave');
  const [mode, setMode] = useState<WaveMode>('Y');
  const [scale, setScale] = useState<0.75 | 1>(0.75);
  const [gain, setGain] = useState(1);
  const [color, setColor] = useState(false);
  const [zoom, setZoom] = useState<1 | 2>(1);
  useScopes(video, wave, vec, { mode, scale, gain, color, zoom }, !!src.video && on);
  if (!src.video) return <Nothing text={t('This source has no picture.')} />;
  return (
    <>
      <div className="pb-sub">
        <Segmented
          value={sub}
          onChange={setSub}
          options={[
            { value: 'wave', label: t('Waveform') },
            { value: 'vector', label: t('Vectorscope') },
          ]}
        />
      </div>
      <div className="pb-scope st-dark">
        <canvas ref={wave} className={sub === 'wave' ? '' : 'pr-hidden'} role="img" aria-label={t('Waveform')} />
        <canvas ref={vec} className={sub === 'vector' ? 'vec' : 'pr-hidden'} role="img" aria-label={t('Vectorscope')} />
      </div>
      <div className="pb-foot">
        {sub === 'wave' ? (
          <div className="st-segmented">
            {(['Y', 'YCbCr', 'RGB'] as WaveMode[]).map((m) => (
              <button key={m} type="button" className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>
                {m}
              </button>
            ))}
          </div>
        ) : (
          <>
            <div className="st-segmented">
              {([0.75, 1] as const).map((m) => (
                <button key={m} type="button" className={scale === m ? 'on' : ''} onClick={() => setScale(m)}>
                  {m * 100} %
                </button>
              ))}
            </div>
            <div className="st-segmented">
              <button type="button" className={color ? 'on' : ''} onClick={() => setColor(!color)}>
                {t('Colour')}
              </button>
              <button type="button" className={zoom === 2 ? 'on' : ''} onClick={() => setZoom(zoom === 2 ? 1 : 2)}>
                ×2
              </button>
            </div>
          </>
        )}
        <label className="pr-gain">
          {t('Intensity')}
          <input type="range" min={0.4} max={2.5} step={0.05} value={gain} onChange={(e) => setGain(Number(e.target.value))} />
        </label>
        <span className={`mono ${(st?.video?.gamut ?? 0) > 1 ? 'a' : 'g'}`}>GAMUT {fmt(st?.video?.gamut ?? null)} %</span>
      </div>
    </>
  );
}

function AudioTab(p: { src: Source; st: State | null; levels: { peak: number; rms?: number }[]; solo: number[]; onSolo: (c: number) => void; loud: string; setLoud: (v: string) => void }) {
  const { src, st } = p;
  const [sub, setSub] = useState<'audio' | 'sync'>('audio');
  if (src.audio.length === 0) return <Nothing text={t('This source has no sound.')} />;
  return (
    <>
      <div className="pb-atop">
        <div className="pb-group on">
          <header>{src.label}</header>
          <div className="pb-group-vu">
            <Meters levels={p.levels} solo={p.solo} onSolo={p.onSolo} silent={silentChannels(st)} />
          </div>
        </div>
        <Loudness st={st} loud={p.loud} setLoud={p.setLoud} source={src.key} />
      </div>
      <div className="pb-apanel">
        <header>
          <h2>{src.label}</h2>
          <span className="st-spacer" />
          <Segmented
            value={sub}
            onChange={setSub}
            options={[
              { value: 'audio', label: t('Audio') },
              { value: 'sync', label: t('Sync') },
            ]}
          />
        </header>
        <div className="body">
          {sub === 'audio' ? (
            <div className="pb-insts3">
              <Phase st={st} />
              <Spectrum st={st} />
            </div>
          ) : src.video ? (
            <LipSync st={st} />
          ) : (
            <Nothing text={t('AV sync needs a picture and its sound.')} />
          )}
        </div>
      </div>
    </>
  );
}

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
