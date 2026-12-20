// L'état d'une source en un coup d'œil : le bandeau (OK / Alerte / Défaut, la cause, depuis
// quand), les mesures clés avec leur courbe des 5 dernières minutes, les onglets Signal,
// Transport et Historique (frise alignée sur les courbes).
import { useRef, useState, type ReactNode } from 'react';
import { Download, RotateCcw } from 'lucide-react';
import { Dropdown, Vu, t } from '@strata/ui';
import { api } from '../api';
import { useScopes, type WaveMode } from './scopes';
import {
  BITS, Phase, SrtPanel, Spectrum, TransportPanels, enc, eventText, fmt, groups, hms, hm, list, sgn,
  deadLeg, lostOf, silentChannels,
  type Alarm, type History, type Source, type State,
} from './parts';

// ---------- Gravité et cause ----------

export type Gravity = 'ok' | 'warn' | 'error';

export const gravityOf = (al: Alarm[] | undefined): Gravity => ((al ?? []).some((a) => a.level === 'error') ? 'error' : (al ?? []).some((a) => a.level === 'warn') ? 'warn' : 'ok');

/** Les alarmes, la plus grave d'abord, puis la plus longue. */
export const ranked = (al: Alarm[] | undefined) => [...(al ?? [])].filter((a) => a.level !== 'info').sort((a, b) => (a.level === b.level ? b.s - a.s : a.level === 'error' ? -1 : 1));

/** La cible de sonie (EBU R128). */
export const TARGET = -23;

/** La cause d'une alarme, en clair et court. */
export function causeText(a: Alarm): string {
  const g = a.args ?? {};
  switch (a.code) {
    case 'silence': return t('Silence');
    case 'noSound': return t('No sound');
    case 'clip': return t('Clipping');
    case 'frozen': return t('Frozen picture');
    case 'black': return t('Black');
    case 'noPicture': return t('No picture');
    case 'gamut': return t('Out of gamut');
    case 'legLoss': return t('Loss {legs}', { legs: list(g.legs) });
    case 'lost': return t('Packets lost');
    case 'tsErrors': return 'TR 101 290';
    case 'loudness': return t('Loudness {lu} LU', { lu: sgn((g.lufs as number) - TARGET) });
    case 'lipsync': return t('AV sync {ms} ms', { ms: sgn(g.ms as number) });
    case 'ptpUnlocked': return t('PTP unlocked');
    case 'flowDown': return t('Flow down');
    default: return a.code;
  }
}

/** Une durée en bref : « 12 s », « 4 min », « 2 h 05 ». */
export function durShort(s: number): string {
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
}
/** Une durée plus précise : « 2 min 18 s ». */
export function durLong(s: number): string {
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(Math.round(s % 60)).padStart(2, '0')} s`;
  return durShort(s);
}

const GRAVITY_LABEL: Record<Gravity, string> = { ok: 'OK', warn: 'Alert', error: 'Fault' };

/** Les jambes A et B d'une source ST 2022-7 : reçoit, manquants, rien. */
export function legStates(st: State | null): Gravity[] | null {
  const ip = st?.ip;
  if (!ip?.redundant) return null;
  return [0, 1].map((i) => {
    if (ip.flows.some((f) => deadLeg(f.io, i))) return 'error';
    if (ip.flows.some((f) => (f.io?.recent?.legs[i] ?? 0) > 0)) return 'warn';
    return 'ok';
  });
}

/** Le bandeau en tête de la sonde. */
export function StatusBanner({ st }: { st: State | null }) {
  const al = ranked(st?.alarms);
  const g = gravityOf(al);
  const main = al[0];
  const now = Date.now();
  const okSince = st?.okSince;
  const legs = legStates(st);
  return (
    <div className={`pb-state ${g}`} role="status">
      <i className="pb-state-dot" />
      <b className="pb-state-g">{t(GRAVITY_LABEL[g])}</b>
      {main ? (
        <>
          <span className="pb-state-cause">{causeText(main)}</span>
          <span className="pb-state-since">
            {t('since {time}', { time: hms(now - main.s * 1000) })}
            <em>{durLong(main.s)}</em>
          </span>
          {al.length > 1 && <span className="pb-state-more">{al.slice(1).map((a) => causeText(a)).join(' · ')}</span>}
        </>
      ) : (
        okSince != null && (
          <span className="pb-state-since">
            {t('since {time}', { time: hm(okSince) })}
            <em>{durShort((now - okSince) / 1000)}</em>
          </span>
        )
      )}
      <span className="st-spacer" />
      {legs && (
        <span className="pb-legs2" aria-label={t('Legs (SMPTE 2022-7)')}>
          {legs.map((l, i) => (
            <span key={i} className={l}>
              <i />
              {i ? 'B' : 'A'}
            </span>
          ))}
        </span>
      )}
    </div>
  );
}

// ---------- Courbe des 5 dernières minutes ----------

/** Une petite courbe (ou des barres) : neutre, en couleur seulement hors seuil. */
export function Spark({ values, lo, hi, bars, tone, band, w = 120, h = 26 }: { values: (number | null)[]; lo?: number; hi?: number; bars?: boolean; tone?: Gravity; band?: [number, number]; w?: number; h?: number }) {
  const vals = values.filter((v): v is number => v != null && Number.isFinite(v));
  const n = Math.max(1, values.length);
  const min = lo ?? Math.min(...vals, Infinity);
  const max0 = hi ?? Math.max(...vals, -Infinity);
  const max = max0 - min < 1e-9 ? min + 1 : max0;
  const y = (v: number) => h - 1.5 - ((Math.max(min, Math.min(max, v)) - min) / (max - min)) * (h - 3);
  const cls = `pb-spark ${tone && tone !== 'ok' ? tone : ''}`;
  if (!vals.length) return <svg className={cls} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true"><line x1="0" x2={w} y1={h - 1} y2={h - 1} className="base" /></svg>;
  let d = '';
  values.forEach((v, i) => {
    if (v == null) return;
    d += `${d && values[i - 1] != null ? 'L' : 'M'}${((i / (n - 1 || 1)) * w).toFixed(1)} ${y(v).toFixed(1)}`;
  });
  return (
    <svg className={cls} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      {band && <rect x="0" width={w} y={y(band[1])} height={Math.max(1, y(band[0]) - y(band[1]))} className="band" />}
      <line x1="0" x2={w} y1={h - 0.5} y2={h - 0.5} className="base" />
      {bars ? values.map((v, i) => (v ? <rect key={i} x={(i / n) * w} width={Math.max(1, w / n)} y={y(v)} height={h - y(v)} className="bar" /> : null)) : <path d={d} className="line" />}
    </svg>
  );
}

/** Un débit presque constant : sur ±2 % de sa moyenne (une variation se voit, le bruit non). */
const around = (v: (number | null)[] | undefined): [number, number] => {
  const x = (v ?? []).filter((n): n is number => n != null);
  const m = x.length ? x.reduce((a, b) => a + b, 0) / x.length : 1;
  return [m * 0.98, m * 1.02];
};

const sum = (a: (number | null)[] | undefined, b?: (number | null)[]) => (a ?? []).map((v, i) => (v ?? 0) + (b?.[i] ?? 0));

/** Une mesure : libellé, valeur et unité (chiffres tabulaires), courbe. La couleur dit seulement le hors seuil. */
function Measure({ label, value, unit, tone, note, spark }: { label: string; value: string; unit?: string; tone?: Gravity; note?: ReactNode; spark?: ReactNode }) {
  return (
    <div className={`pb-meas ${tone && tone !== 'ok' ? tone : ''}`}>
      <span className="l">{label}</span>
      <span className="v">
        <b>{value}</b>
        <small>{value === '—' ? '' : unit}</small>
      </span>
      <span className="n">{note}</span>
      <span className="s">{spark}</span>
    </div>
  );
}

/** Les mesures clés de la source, sous l'image. */
export function KeyMeasures({ src, st, h5 }: { src: Source; st: State | null; h5: History | null }) {
  const lo = st?.audio?.loudness;
  const s = h5?.series ?? {};
  const rows: ReactNode[] = [];
  const sound = src.audio.length > 0 && !st?.soundless;
  if (sound) {
    const off = lo?.integrated != null ? lo.integrated - TARGET : null;
    const tone: Gravity = off != null && Math.abs(off) > 1 ? 'warn' : 'ok';
    rows.push(<Measure key="loud" label={t('Loudness I')} value={fmt(lo?.integrated)} unit="LUFS" tone={tone} note={off != null && Math.abs(off) > 1 ? `${sgn(off)} LU` : null} spark={<Spark values={s.shortTerm ?? []} lo={-36} hi={-12} band={[TARGET - 1, TARGET + 1]} tone={tone} />} />);
  }
  if (src.video && sound) {
    const lip = st?.lipsync;
    const on = !!lip?.detected && lip.offset != null;
    const tone: Gravity = on && Math.abs(lip!.offset!) > 5 ? 'warn' : 'ok';
    rows.push(<Measure key="av" label={t('AV sync')} value={on ? sgn(lip!.offset) : '—'} unit="ms" tone={tone} spark={on ? <Spark values={s.lip ?? []} lo={-20} hi={20} band={[-5, 5]} tone={tone} /> : null} />);
  }
  const ip = st?.ip;
  if (ip) {
    const flows = ip.flows;
    const lost = flows.reduce((n, f) => n + lostOf(f.io), 0);
    const missing = flows.map((f) => f.io?.recent?.legs ?? []);
    const mA = missing.reduce((n, l) => n + (l[0] ?? 0), 0);
    const mB = missing.reduce((n, l) => n + (l[1] ?? 0), 0);
    const tone: Gravity = lost > 0 ? 'error' : ip.redundant && mA + mB > 0 ? 'warn' : 'ok';
    const note = ip.redundant && mA + mB > 0 ? [mA ? `A ${mA.toLocaleString()}` : '', mB ? `B ${mB.toLocaleString()}` : ''].filter(Boolean).join(' · ') : null;
    rows.push(<Measure key="loss" label={t('Lost · 5 min')} value={lost.toLocaleString()} unit={t('packets')} tone={tone} note={note} spark={<Spark values={ip.redundant ? sum(s.lossA, s.lossB) : (s.loss ?? [])} lo={0} bars tone={tone} />} />);
    const mbps = rateOf(ip);
    rows.push(<Measure key="rate" label={t('Bit rate')} value={mbps == null ? '—' : mbps >= 1000 ? fmt(mbps / 1000, 3) : fmt(mbps, 1)} unit={mbps != null && mbps >= 1000 ? 'Gb/s' : 'Mb/s'} spark={<Spark values={s.mbps ?? []} lo={around(s.mbps)[0]} hi={around(s.mbps)[1]} />} />);
  }
  const srt = st?.stream?.srt;
  if (srt) {
    const recent = srt.history.slice(-300);
    const lost = recent.reduce((n, x) => n + x.dropped, 0);
    const resent = recent.reduce((n, x) => n + x.lost, 0);
    const tone: Gravity = lost > 0 ? 'error' : 'ok';
    rows.push(<Measure key="loss" label={t('Lost · 5 min')} value={lost.toLocaleString()} unit={t('packets')} tone={tone} note={resent ? t('{n} sent again', { n: resent.toLocaleString() }) : null} spark={<Spark values={recent.map((x) => x.lost)} lo={0} bars tone={tone} />} />);
    rows.push(<Measure key="rate" label={t('Bit rate')} value={fmt(srt.rateMbps, 1)} unit="Mb/s" spark={<Spark values={recent.map((x) => x.mbps)} lo={0} hi={Math.max(12, ...recent.map((x) => x.mbps))} />} />);
    const rt: Gravity = srt.rttMs * 4 > srt.latencyMs ? 'warn' : 'ok';
    rows.push(<Measure key="rtt" label={t('Round trip')} value={fmt(srt.rttMs, 0)} unit="ms" tone={rt} spark={<Spark values={recent.map((x) => x.rttMs)} lo={0} />} />);
  }
  // Un flux réseau sans lien SRT : le débit du transport.
  if (!srt && st?.ts?.connected && st.ts.mbps != null) {
    rows.push(<Measure key="rate" label={t('Bit rate')} value={fmt(st.ts.mbps, 1)} unit="Mb/s" spark={<Spark values={s.mbps ?? []} lo={0} hi={Math.max(1, ...(s.mbps ?? []).map((v) => v ?? 0)) * 1.2} />} />);
  }
  if (st?.receiver && src.video) {
    const r = st.receiver;
    rows.push(<Measure key="rep" label={t('Repeated pictures')} value={r.repeated.toLocaleString()} tone={r.repeated ? 'warn' : 'ok'} />);
  }
  return (
    <div className="pb-measures" aria-label={t('Key measures')}>
      {rows}
    </div>
  );
}

type Ip = NonNullable<State['ip']>;

/** Le débit reçu sur la jambe `i` (Mb/s, tous les flux) ; null : pas mesuré. */
const legRate = (ip: Ip, i: number): number | null => {
  const v = ip.flows.map((f) => f.io?.legs[i]?.mbps).filter((x): x is number => x != null);
  return v.length ? v.reduce((a, b) => a + b, 0) : null;
};

/** Le débit du flux : en 2022-7 celui de la jambe qui en reçoit le plus (les deux portent le même
 *  flux), sinon ce que le Core reçoit. */
function rateOf(ip: Ip): number | null {
  const legs = [legRate(ip, 0), legRate(ip, 1)].filter((x): x is number => x != null);
  if (ip.redundant && legs.length) return Math.max(...legs);
  const v = ip.flows.map((f) => f.io?.mbps).filter((x): x is number => x != null);
  return v.length ? v.reduce((a, b) => a + b, 0) : null;
}

// ---------- Onglet Signal ----------

/** Les noms des canaux : stéréo, 5.1, ou les numéros. */
export function channelNames(n: number): string[] {
  if (n === 2) return ['L', 'R'];
  if (n === 8) return ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'L2', 'R2'];
  if (n === 6) return ['L', 'R', 'C', 'LFE', 'Ls', 'Rs'];
  return Array.from({ length: n }, (_, i) => String(i + 1));
}

export function SignalTab(p: { src: Source; st: State | null; h5: History | null; video: React.RefObject<HTMLVideoElement | null>; on: boolean; levels: { peak: number; rms?: number }[]; solo: number[]; onSolo: (c: number) => void; loud: string; setLoud: (v: string) => void }) {
  const { src, st } = p;
  return (
    <div className="pb-sig">
      {src.video && <VideoBlock src={src} st={st} video={p.video} on={p.on} />}
      {src.audio.length > 0 && <AudioBlock {...p} />}
      {src.audio.length > 0 && !st?.soundless && (
        <div className="pb-sig-row">
          <Phase st={st} />
          <Spectrum st={st} />
        </div>
      )}
    </div>
  );
}

function VideoBlock({ src, st, video, on }: { src: Source; st: State | null; video: React.RefObject<HTMLVideoElement | null>; on: boolean }) {
  const wave = useRef<HTMLCanvasElement>(null);
  const vec = useRef<HTMLCanvasElement>(null);
  const [sub, setSub] = useState<'wave' | 'vector'>('wave');
  const [mode, setMode] = useState<WaveMode>('Y');
  useScopes(video, wave, vec, { mode, scale: 0.75, gain: 1, color: false, zoom: 1 }, !!src.video && on);
  const v = st?.video;
  const frozen = st?.frozen ?? 0;
  return (
    <section className="pr-pn" aria-label={t('Video')}>
      <div className="pr-ph">
        {t('Video')}
        <span className="pr-grow" />
        <div className="pr-tg" role="group">
          {(['wave', 'vector'] as const).map((k) => (
            <button key={k} type="button" className={sub === k ? 'on' : ''} aria-pressed={sub === k} onClick={() => setSub(k)}>
              {k === 'wave' ? t('Waveform') : t('Vectorscope')}
            </button>
          ))}
        </div>
        {sub === 'wave' && (
          <div className="pr-tg" role="group">
            {(['Y', 'YCbCr', 'RGB'] as WaveMode[]).map((m) => (
              <button key={m} type="button" className={mode === m ? 'on' : ''} aria-pressed={mode === m} onClick={() => setMode(m)}>
                {m}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="pb-vblock">
        <div className="pb-vscope">
          <canvas ref={wave} className={sub === 'wave' ? '' : 'pr-hidden'} role="img" aria-label={t('Waveform')} />
          <canvas ref={vec} className={sub === 'vector' ? 'vec' : 'pr-hidden'} role="img" aria-label={t('Vectorscope')} />
        </div>
        <dl className="pb-mlist">
          <dt>{t('Format')}</dt>
          <dd>{st?.format ?? '—'}</dd>
          <dt>{t('Luma')}</dt>
          <dd>
            {fmt(v?.luma)} <small>%</small>
          </dd>
          <dt>{t('Out of gamut')}</dt>
          <dd className={(v?.gamut ?? 0) > 1 ? 'warn' : ''}>
            {fmt(v?.gamut)} <small>%</small>
          </dd>
          <dt>{t('Frozen')}</dt>
          <dd className={frozen ? 'error' : ''}>{frozen ? durLong(frozen) : t('no')}</dd>
          <dt>{t('Black')}</dt>
          <dd className={v?.black ? 'error' : ''}>{v?.black ? t('yes') : t('no')}</dd>
          <dt>{t('Empty pictures')}</dt>
          <dd className={st?.fluidity?.holes ? 'warn' : ''}>{(st?.fluidity?.holes ?? 0).toLocaleString()}</dd>
        </dl>
      </div>
    </section>
  );
}

export function AudioBlock({ src, st, h5, levels, solo, onSolo, loud, setLoud }: { src: Source; st: State | null; h5: History | null; levels: { peak: number; rms?: number }[]; solo: number[]; onSolo: (c: number) => void; loud: string; setLoud: (v: string) => void }) {
  if (st?.soundless)
    return (
      <section className="pr-pn" aria-label={t('Audio')}>
        <div className="pr-ph">{t('Audio')}</div>
        <div className="pb-pad12 st-muted">{t('Without sound')}</div>
      </section>
    );
  const lo = st?.audio?.loudness;
  const n = levels.length;
  const off = lo?.integrated != null ? lo.integrated - TARGET : null;
  const lip = st?.lipsync;
  const lipOn = !!lip?.detected && lip.offset != null;
  const row = (label: string, v: number | null | undefined, unit: string, bad?: boolean, big?: boolean) => (
    <>
      <dt>{label}</dt>
      <dd className={`${bad ? 'warn' : ''}${big ? ' big' : ''}`}>
        {fmt(v)} <small>{unit}</small>
      </dd>
    </>
  );
  return (
    <section className="pr-pn" aria-label={t('Audio')}>
      <div className="pr-ph">
        {t('Audio')}
        <span className="pr-note mono">{`${n} ${t('ch')} · 48 kHz`}</span>
        <span className="pr-grow" />
        <Dropdown className="pr-dd-mini" value={loud || lo?.channels.join('-') || ''} options={groups(n)} onChange={setLoud} title={t('Measured on')} />
        <button type="button" className="pr-ib" title={t('Reset')} onClick={() => void api('POST', `/api/analyze/reset?source=${enc(src.key)}`).catch(() => {})}>
          <RotateCcw size={12} />
        </button>
      </div>
      <div className={src.video ? 'pb-ablock' : 'pb-ablock solo'}>
        {/* Sans image, les vumètres sont déjà en grand à gauche. */}
        {src.video && (
          <div className="pb-avu">
            <Vu levels={levels} size="full" big numbers names={channelNames(n)} solo={solo} onSolo={onSolo} silent={silentChannels(st)} zone={[-24, -12]} label={t('Levels per channel')} />
          </div>
        )}
        <div className="pb-aread">
          <dl className="pb-mlist">
            {row('M', lo?.momentary, 'LUFS')}
            {row('S', lo?.shortTerm, 'LUFS')}
            {row('I', lo?.integrated, 'LUFS', off != null && Math.abs(off) > 1, true)}
            {row('LRA', lo?.lra, 'LU')}
            {row(t('True peak'), lo?.truePeak, 'dBTP', (lo?.truePeak ?? -99) > -1)}
            {src.video && (
              <>
                <dt>{t('AV sync')}</dt>
                <dd className={lipOn && Math.abs(lip!.offset!) > 5 ? 'warn' : ''}>
                  {lipOn ? sgn(lip!.offset) : '—'} <small>{lipOn ? 'ms' : ''}</small>
                </dd>
              </>
            )}
          </dl>
          <div className="pb-aspark">
            <span>S · 5 min</span>
            <Spark values={h5?.series.shortTerm ?? []} lo={-36} hi={-12} band={[TARGET - 1, TARGET + 1]} tone={off != null && Math.abs(off) > 1 ? 'warn' : 'ok'} w={220} h={40} />
          </div>
        </div>
      </div>
    </section>
  );
}

// ---------- Onglet Transport ----------

export function TransportTab({ src, st, h5 }: { src: Source; st: State | null; h5: History | null }) {
  const ip = st?.ip;
  if (ip) return <IpTransport st={st!} h5={h5} />;
  const s = st?.stream;
  if (s?.srt || st?.ts)
    return (
      <div className="pb-tr">
        {s?.srt && <SrtPanel link={s.srt} />}
        {st?.ts && <TransportPanels ts={st.ts} />}
      </div>
    );
  const r = st?.receiver;
  return (
    <section className="pr-pn" aria-label={t('Input')}>
      <div className="pr-ph">
        {src.kind === 'sdi' ? `${t('Input')} · SDI` : t('Input')}
        <span className="pr-grow" />
        <span className="pr-led">
          <i className={r?.state === 'running' ? 'g' : 'o'} />
          {r?.state === 'running' ? t('RECEIVING') : '—'}
        </span>
      </div>
      <dl className="pb-mlist pb-pad12">
        <dt>{t('Format')}</dt>
        <dd>{r?.format ?? st?.format ?? '—'}</dd>
        <dt>{t('Pictures per second')}</dt>
        <dd>{fmt(r?.fps, 2)}</dd>
        <dt>{t('Pictures received')}</dt>
        <dd>{(r?.frames ?? 0).toLocaleString()}</dd>
        <dt>{t('Repeated pictures')}</dt>
        <dd className={r?.repeated ? 'warn' : ''}>{(r?.repeated ?? 0).toLocaleString()}</dd>
        <dt>{t('Sound channels')}</dt>
        <dd>{r?.channels || '—'}</dd>
      </dl>
    </section>
  );
}

const ESS: Record<string, string> = { video: 'Video', audio: 'Audio', data: 'Data' };

function IpTransport({ st, h5 }: { st: State; h5: History | null }) {
  const ip = st.ip!;
  const legs = ip.redundant ? [0, 1] : [0];
  const s = h5?.series ?? {};
  const lost = ip.flows.reduce((n, f) => n + lostOf(f.io), 0);
  const made = ip.redundant ? ip.flows.reduce((n, f) => n + Math.max(0, (f.io?.recent?.lost ?? 0) - (f.io?.recent?.unrecovered ?? 0)), 0) : 0;
  const ls = legStates(st) ?? ['ok'];
  const p = ip.ptp;
  return (
    <div className="pb-tr">
      {ip.redundant && (
        <div className="pb-tr-sum">
          <Measure label={t('Lost · 5 min')} value={lost.toLocaleString()} unit={t('packets')} tone={lost ? 'error' : 'ok'} />
          <Measure label={t('Made up by the other leg')} value={made.toLocaleString()} unit={t('packets')} />
        </div>
      )}
      <div className={`pb-legcols n${legs.length}`}>
        {legs.map((i) => {
          const g = ls[i];
          const mbps = ip.redundant ? legRate(ip, i) : rateOf(ip);
          const miss = ip.flows.reduce((n, f) => n + (ip.redundant ? (f.io?.recent?.legs[i] ?? 0) : (f.io?.recent?.lost ?? 0)), 0);
          const lossS = ip.redundant ? (i ? s.lossB : s.lossA) : s.loss;
          const rateS = ip.redundant ? (i ? s.mbpsB : s.mbpsA) : s.mbps;
          return (
            <section key={i} className="pr-pn pb-leg" aria-label={ip.redundant ? `${t('Leg')} ${i ? 'B' : 'A'}` : t('Network')}>
              <div className="pr-ph">
                <span className={`pb-gdot ${g}`} />
                {ip.redundant ? `${t('Leg')} ${i ? 'B' : 'A'}` : t('Network')}
                <span className="pr-grow" />
                <span className="pr-note mono">{g === 'error' ? t('nothing received') : g === 'warn' ? t('packets missing') : t('receiving')}</span>
              </div>
              <div className="pb-legm">
                <Measure label={t('Bit rate')} value={mbps == null ? '—' : mbps >= 1000 ? fmt(mbps / 1000, 3) : fmt(mbps, 1)} unit={mbps != null && mbps >= 1000 ? 'Gb/s' : 'Mb/s'} spark={<Spark values={rateS ?? []} lo={around(s.mbps)[0]} hi={around(s.mbps)[1]} w={160} />} />
                <Measure label={t('Missing · 5 min')} value={miss.toLocaleString()} unit={t('packets')} tone={miss ? 'warn' : 'ok'} spark={<Spark values={lossS ?? []} lo={0} bars tone={miss ? 'warn' : 'ok'} w={160} />} />
              </div>
              <table className="pb-ftab mono">
                <thead>
                  <tr>
                    <th>{t('Flow')}</th>
                    <th>{t('Address')}</th>
                    <th>Mb/s</th>
                    <th>{t('Missing')}</th>
                  </tr>
                </thead>
                <tbody>
                  {ip.flows.map((f) => {
                    const l = f.io?.legs[i];
                    const m = ip.redundant ? (f.io?.recent?.legs[i] ?? 0) : (f.io?.recent?.lost ?? 0);
                    return (
                      <tr key={f.id}>
                        <td>{t(ESS[f.essence] ?? f.essence)}</td>
                        <td className="dim">{i ? f.blue : f.red}</td>
                        <td>{fmt(ip.redundant ? l?.mbps : f.io?.mbps, 1)}</td>
                        <td className={m ? 'a' : 'dim'}>{m.toLocaleString()}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>
          );
        })}
      </div>
      <section className="pr-pn" aria-label={t('PTP clock')}>
        <div className="pr-ph">
          <span className={`pb-gdot ${p.locked ? 'ok' : 'error'}`} />
          {t('PTP clock')}
          <span className="pr-grow" />
          <span className="pr-note mono">{p.locked ? t('locked · domain {d}', { d: p.domain }) : t('not locked')}</span>
        </div>
        <div className="pb-ptp">
          <Measure label={t('Offset')} value={p.offsetNs == null ? '—' : sgn(p.offsetNs, 0)} unit="ns" />
          <Measure label={t('Jitter')} value={p.jitterNs == null ? '—' : fmt(p.jitterNs, 0)} unit="ns" />
          <Measure label={t('Grandmaster')} value={p.grandmaster ?? '—'} />
        </div>
      </section>
    </div>
  );
}

/** Les problèmes de chaque onglet (un voyant sur l'onglet). */
export function tabGravity(st: State | null): Record<'signal' | 'transport' | 'data', Gravity> {
  const al = ranked(st?.alarms);
  const of = (codes: string[]) => gravityOf(al.filter((a) => codes.includes(a.code)));
  return {
    signal: of(['silence', 'noSound', 'clip', 'frozen', 'black', 'noPicture', 'gamut', 'loudness', 'lipsync']),
    transport: of(['legLoss', 'lost', 'tsErrors', 'ptpUnlocked', 'flowDown']),
    data: 'ok',
  };
}

// ---------- Onglet Historique : la frise ----------

const RANGES: [number, string][] = [
  [3600, '1 h'],
  [6 * 3600, '6 h'],
  [24 * 3600, '24 h'],
];

const LANES: [string, number, number][] = [
  // nom, bits rouges (défaut), bits orange (alerte)
  ['Picture', BITS.noPicture, BITS.black | BITS.frozen],
  ['Sound', BITS.noSound, BITS.silence | BITS.clip | BITS.loud],
  ['AV', 0, BITS.lip],
  ['Network', BITS.lost, BITS.loss],
  ['PTP', BITS.ptp, 0],
];

export function HistoryTab({ src, hist, range, setRange }: { src: Source; hist: (History & { step?: number }) | null; range: number; setRange: (r: number) => void }) {
  const [cur, setCur] = useState<number | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  const n = hist?.length ?? 0;
  const step = hist?.step ?? 1;
  const end = hist?.end ?? Math.floor(Date.now() / 1000);
  const t0 = end - (n - 1) * step;
  const W = 1000;
  const xOf = (sec: number) => ((sec - t0) / Math.max(1, (n - 1) * step)) * W;
  const s = hist?.series ?? {};
  const states = hist?.states ?? [];
  const net = ['loss', 'lossA', 'missing', 'mbps'].some((k) => (s[k] ?? []).some((v) => v != null));
  const ptp = (s.ptp ?? []).some((v) => v != null);
  const runs = (red: number, amber: number) => {
    const out: { x: number; w: number; c: string }[] = [];
    let c0 = '';
    let x0 = 0;
    states.forEach((v, i) => {
      const c = v & red ? 'error' : v & amber ? 'warn' : '';
      if (c !== c0) {
        if (c0) out.push({ x: x0, w: i - x0, c: c0 });
        c0 = c;
        x0 = i;
      }
    });
    if (c0) out.push({ x: x0, w: states.length - x0, c: c0 });
    return out;
  };
  const evs = (hist?.events ?? []).filter((e) => e.t / 1000 >= t0);
  const marks = evs.filter((e) => e.level !== 'info');
  const curve = (vals: (number | null)[] | undefined, lo: number, hi: number, cls = '', band?: [number, number], bars = false) => {
    const H = 40;
    const v = vals ?? [];
    const y = (x: number) => H - 2 - ((Math.max(lo, Math.min(hi, x)) - lo) / (hi - lo)) * (H - 4);
    let d = '';
    v.forEach((x, i) => {
      if (x == null) return;
      d += `${d && v[i - 1] != null ? 'L' : 'M'}${((i / Math.max(1, n - 1)) * W).toFixed(1)} ${y(x).toFixed(1)}`;
    });
    return (
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={`pb-tl-curve ${cls}`} aria-hidden="true">
        {band && <rect x="0" width={W} y={y(band[1])} height={y(band[0]) - y(band[1])} className="band" />}
        {bars ? v.map((x, i) => (x ? <rect key={i} x={(i / n) * W} width={Math.max(1.2, W / n)} y={y(x)} height={H - y(x)} className="bar" /> : null)) : <path d={d} className="line" vectorEffect="non-scaling-stroke" />}
      </svg>
    );
  };
  const move = (e: React.MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    setCur(t0 + Math.round((f * (n - 1))) * step);
  };
  const at = (name: string, sec: number) => {
    const i = Math.round((sec - t0) / step);
    const v = s[name]?.[i];
    return v == null ? null : v;
  };
  const shown = cur ?? sel;
  const ci = shown == null ? null : xOf(shown) / W;
  const ticks = Array.from({ length: 7 }, (_, k) => t0 + (k * (n - 1) * step) / 6);
  // Les paquets manquants : sur les deux jambes en 2022-7, redemandés en SRT, perdus sinon.
  const lossK = s.lossA ? null : s.missing ? 'missing' : 'loss';
  const loss = !net ? [] : lossK ? (s[lossK] ?? []).map((v) => v ?? 0) : sum(s.lossA, s.lossB);
  const lossMax = Math.max(4, ...loss);
  const lossAt = (sec: number) => (lossK ? (at(lossK, sec) ?? 0) : (at('lossA', sec) ?? 0) + (at('lossB', sec) ?? 0));
  const loudK = step > 1 ? 'shortTerm' : 'momentary';
  const rate = s.mbps ?? [];
  const rMin = Math.min(...rate.filter((x): x is number => x != null), Infinity);
  const rMax = Math.max(...rate.filter((x): x is number => x != null), -Infinity);
  const [rLo, rHi] = around(rate);
  const rtt = (s.rtt ?? []).map((v) => v ?? 0);
  const csv = () => {
    const rows = [['heure', 'niveau', 'événement'], ...evs.map((e) => [new Date(e.t).toISOString(), e.level, eventText(e)])];
    const blob = new Blob([rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `sonde-${src.label.replace(/[^\w-]+/g, '_')}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const lanes: [string, ReactNode][] = [
    [
      t('Events'),
      <div className="pb-tl-marks" key="m">
        {marks.map((e) => (
          <button key={e.id} type="button" className={`pb-tl-mark ${e.level}${sel === Math.floor(e.t / 1000) ? ' on' : ''}`} style={{ left: `${(xOf(e.t / 1000) / W) * 100}%` }} title={`${hms(e.t)} · ${eventText(e)}`} onClick={() => setSel(Math.floor(e.t / 1000))} />
        ))}
      </div>,
    ],
    ...LANES.filter(([name]) => (name === 'PTP' ? ptp : name === 'Network' ? net : name === 'Picture' ? !!src.video : name === 'Sound' ? src.audio.length > 0 : name === 'AV' ? !!src.video && src.audio.length > 0 : true)).map(
      ([name, red, amber]) =>
        [
          t(name),
          <svg key={name} viewBox={`0 0 ${n} 10`} preserveAspectRatio="none" className="pb-tl-lane" aria-hidden="true">
            <rect width={n} height="10" className="bg" />
            {runs(red, amber).map((r) => (
              <rect key={r.x} x={r.x} width={Math.max(r.w, n / 250)} height="10" className={r.c} />
            ))}
          </svg>,
        ] as [string, ReactNode],
    ),
  ];
  const curves: [string, string, ReactNode][] = [];
  if (src.audio.length) curves.push([t('Loudness'), 'LUFS', curve(s[loudK], -40, -10, '', [TARGET - 1, TARGET + 1])]);
  if (net) {
    curves.push([t('Missing'), t('pkt'), curve(loss, 0, lossMax, 'warn', undefined, true)]);
    if (rate.some((v) => v != null)) curves.push([t('Bit rate'), rMax >= 1000 ? 'Gb/s' : 'Mb/s', curve(rate, Math.min(rLo, rMin), Math.max(rHi, rMax))]);
    if (rtt.some((v) => v > 0)) curves.push([t('Round trip'), 'ms', curve(rtt, 0, Math.max(50, ...rtt))]);
  }
  const val = (k: string, d = 1) => (shown == null ? '—' : fmt(at(k, shown), d));
  return (
    <div className="pb-hist2">
      <div className="pb-tl-bar">
        <div className="pr-tg" role="group" aria-label={t('Duration')}>
          {RANGES.map(([r, label]) => (
            <button key={r} type="button" className={range === r ? 'on' : ''} aria-pressed={range === r} onClick={() => setRange(r)}>
              {label}
            </button>
          ))}
        </div>
        <span className="pb-tl-count mono" title={t('Faults and alerts over this time')}>
          {hist?.errors ? <span className="error"><i />{hist.errors}</span> : null}
          {hist?.warnings ? <span className="warn"><i />{hist.warnings}</span> : null}
        </span>
        <span className="pr-grow" />
        <button type="button" className="pb-csv" onClick={csv} title={t('Export as CSV')}>
          <Download size={13} />
          CSV
        </button>
      </div>
      <section className="pr-pn pb-tl">
        <div className="pb-tl-grid">
          <div className="pb-tl-labels">
            {lanes.map(([l]) => (
              <span key={l} className="lane">
                {l}
              </span>
            ))}
            {curves.map(([l, u]) => (
              <span key={l} className="curve">
                {l}
                <small>{u}</small>
              </span>
            ))}
          </div>
          <div className="pb-tl-plot" onMouseMove={move} onMouseLeave={() => setCur(null)}>
            {lanes.map(([l, node]) => (
              <div key={l} className="lane">
                {node}
              </div>
            ))}
            {curves.map(([l, , node]) => (
              <div key={l} className="curve">
                {node}
              </div>
            ))}
            <div className="pb-tl-axis mono">
              {ticks.map((x, i) => (
                <span key={i}>{i === 6 ? t('now') : hm(x * 1000)}</span>
              ))}
            </div>
            {ci != null && ci >= 0 && ci <= 1 && (
              <>
                <div className="pb-tl-cur" style={{ left: `${ci * 100}%` }} />
                <div className="pb-tl-tip mono" style={ci > 0.62 ? { right: `${(1 - ci) * 100 + 1}%` } : { left: `${ci * 100 + 1}%` }}>
                  <b>{hms(shown! * 1000)}</b>
                  {src.audio.length > 0 && (
                    <>
                      <span>{t('Loudness')}</span>
                      <span>{val(loudK)} LUFS</span>
                    </>
                  )}
                  {net && (
                    <>
                      <span>{t('Missing')}</span>
                      <span>{lossAt(shown!)}</span>
                      <span>{t('Bit rate')}</span>
                      <span>{rMax >= 1000 ? `${shown == null ? '—' : fmt((at('mbps', shown) ?? 0) / 1000, 3)} Gb/s` : `${val('mbps')} Mb/s`}</span>
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </section>
      <section className="pr-pn pb-tl-evs" aria-label={t('Event log')}>
        <div className="pr-ph">
          {t('Events')}
          <span className="pr-count mono">{evs.length}</span>
        </div>
        <div className="pr-events mono">
          {evs.map((e) => {
            const sec = Math.floor(e.t / 1000);
            return (
              <button key={e.id} type="button" className={sel === sec ? 'pr-evt sel' : 'pr-evt'} onClick={() => setSel(sec)}>
                <time>{hms(e.t)}</time>
                <i className={e.level === 'error' ? 'r' : e.level === 'warn' ? 'a' : 'o'} />
                <span>{eventText(e)}</span>
                <em>{typeof e.args?.s === 'number' ? durLong(e.args.s as number) : ''}</em>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
