// Les pièces LIVE de la sonde reprises par la vue instrument (vb440/live) : le moniteur (image et
// son en temps réel, bandeau VIDÉO / SON / ANC, timecode, outils d'image, écoute DIM / muet,
// mesures clés) et les données (timecode, sous-titres, AFD, SCTE-104, guide TS).
import { useRef, useState } from 'react';
import { Maximize } from 'lucide-react';
import { Badge, Volume, Vu, t } from '@strata/ui';
import type { useLive } from './probe/live';
import { useGrade, type Gamut, type Transfer } from './probe/grade';
import { EpgCard, SpecBand, TRANSFER_NAME, silentChannels, type History, type Source, type State, Receiving } from './probe/parts';
import { KeyMeasures, channelNames } from './probe/health';

export type Sound = { muted: boolean; volume: number };

export interface Me {
  user: { id: string; name: string; display: string; admin: boolean; groups: string[]; lang: string; theme: string };
  canEdit: boolean;
  version: string;
  server: string;
  mxl: boolean;
  /** Le fuseau du serveur. */
  timezone?: string | null;
  /** Le Core, vu du navigateur : les réglages de Probe y sont. */
  cockpit?: string | null;
}

/** Le moniteur LIVE de la vue instrument : l'image et le son en temps réel (bandeau VIDÉO / SON /
 *  ANC, outils d'image), l'écoute (DIM, volume, solo), les mesures clés. La balise vidéo et la
 *  lecture viennent de la vue (les scopes lisent la même image). */
export function LiveMonitor(p: { src: Source; st: State | null; h5: History | null; video: React.RefObject<HTMLVideoElement | null>; live: ReturnType<typeof useLive>; levels: { peak: number; rms?: number }[]; solo: number[]; sound: Sound; setSound: (s: Sound) => void; dim: boolean; setDim: (v: boolean) => void; dimDb: number }) {
  const { src, st, h5, video, live, levels, solo, sound, setSound, dim, setDim, dimDb } = p;
  return (
    <section className="pb-left vb-live-mon" aria-label={t('Picture')}>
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

/** Les données (ST 2110-40, SDI) de la source : timecode, sous-titres, AFD, SCTE-104 ; le guide
 *  d'un flux TS. */
export function AncData({ st }: { st: State | null }) {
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
