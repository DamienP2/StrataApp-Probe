// Le générateur : la mire numérotée part par la sortie « Test » de Probe (reliée dans Flux ›
// Routage du Core), et son retour se choisit parmi les sources. À gauche l'image revenue, les
// défauts à provoquer et le journal ; à droite les mesures.
import { useEffect, useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { Dropdown, t } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { usePoll } from './poll';
import { enc, nameOf, badgeOf, type Source } from './probe/parts';
import { useLive } from './probe/live';
import './generator.css';

export interface Gen {
  running: boolean;
  source: string;
  /** Les sorties reliées au canal « Test ». */
  outputs: string[];
  fault: string | null;
  /** La mire est au retour. */
  locked: boolean;
  error: string | null;
  received: number;
  lost: number;
  repeated: number;
  disordered: number;
  /** Les dernières images : 0 bonne, 1 manque, 2 répétée, 3 désordre ; `total` depuis le départ. */
  line: number[];
  total: number;
  fps: number;
  tripMs: number | null;
  tripMin: number | null;
  tripMax: number | null;
  lipMs: number | null;
  /** Par canal du retour : le canal envoyé qu'on y entend. */
  channels: (number | null)[];
  levels: boolean | null;
  colors: boolean | null;
  fields: boolean | null;
  format: string | null;
  log: { at: number; code: string; mark: '' | 'found' | 'missed' | 'bad'; /** D'où il vient (`between` : ni la sortie ni le retour du Core). */ from: '' | 'out' | 'back' | 'between' }[];
}

const FAULTS: [string, string][] = [
  ['black', 'Black'],
  ['freeze', 'Frozen'],
  ['drop', 'Lost pictures'],
  ['mute', 'Silence'],
  ['swap', 'Swapped channels'],
  ['gamut', 'Out of gamut'],
  ['lip', 'Late sound'],
];
const EVENTS: Record<string, string> = {
  ...Object.fromEntries(FAULTS),
  started: 'Test started',
  stopped: 'Test stopped',
  absent: 'Pattern not received',
  order: 'Pictures out of order',
  repeat: 'Repeated pictures',
  fields: 'Fields',
  colors: 'Levels or colours',
};
const FROM = { out: 'Output', back: 'Return', between: 'In between' };
const MARKS = { found: 'Detected', missed: 'Not detected', bad: 'Fault' };

/** La bande des images, qui défile à leur cadence entre deux lectures. */
function Strip({ gen }: { gen: Gen }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const data = useRef({ line: gen.line, total: gen.total, fps: gen.fps, running: gen.running });
  data.current = { line: gen.line, total: gen.total, fps: gen.fps, running: gen.running };
  useEffect(() => {
    let raf = 0;
    let pos = -1;
    let before = performance.now();
    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      const c = ref.current;
      if (!c) return;
      const { line, total, fps, running } = data.current;
      // Un peu derrière la dernière lecture, pour avancer sans à-coup.
      const goal = running ? total - fps * 0.35 : total;
      if (pos < 0 || Math.abs(goal - pos) > fps * 1.5 || !running) pos = goal;
      else pos = Math.min(total, pos + ((now - before) / 1000) * (fps + (goal - pos) * 0.5));
      before = now;
      const dpr = devicePixelRatio || 1;
      const [w, h] = [Math.round(c.clientWidth * dpr), Math.round(c.clientHeight * dpr)];
      if (c.width !== w || c.height !== h) [c.width, c.height] = [w, h];
      const g = c.getContext('2d')!;
      const css = getComputedStyle(c);
      const [good, bad] = [css.getPropertyValue('--pvw'), css.getPropertyValue('--live')];
      g.clearRect(0, 0, w, h);
      const pitch = 4 * dpr;
      for (let i = line.length - 1; i >= 0; i--) {
        const x = w - (pos - (total - line.length + i)) * pitch;
        if (x > w) continue;
        if (x < -pitch) break;
        g.fillStyle = line[i] ? bad : good;
        g.globalAlpha = line[i] ? 1 : 0.6;
        g.fillRect(x, line[i] ? 0 : h * 0.3, 3 * dpr, h);
      }
      g.globalAlpha = 1;
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);
  return <canvas ref={ref} className="gn-strip" />;
}

const ms = (v: number | null, sign = false) => (v === null ? '–' : `${sign && Math.round(v) > 0 ? '+' : ''}${Math.round(v)} ms`);

function Num({ label, value, tone, small }: { label: string; value: string; tone?: 'bad' | 'ok' | false; small?: boolean }) {
  return (
    <div>
      <span>{label}</span>
      <b className={`${tone || ''}${small ? ' small' : ''}`}>{value}</b>
    </div>
  );
}

export function GeneratorView({ sources, types, canRun, canPick, tz }: { sources: Source[]; types: Record<string, string>; canRun: boolean; canPick: boolean; tz?: string }) {
  const polled = usePoll<Gen>('/api/generator', 200);
  // La réponse d'un geste s'affiche aussitôt, jusqu'à la lecture suivante.
  const [answer, setAnswer] = useState<Gen | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setAnswer(null), [polled]);
  const g = answer ?? polled;
  const video = useRef<HTMLVideoElement>(null);
  const known = sources.some((s) => s.key === g?.source);
  const live = useLive(video, g?.running && known ? `/api/analyze/live.ws?source=${enc(g.source)}&w=960` : null, { muted: true, volume: 0 });
  if (!g) return null;
  const post = (body: object) => {
    setError(null);
    api<Gen>('POST', '/api/generator', body).then(setAnswer, (e: Error) => setError(e.message));
  };
  const on = g.running && g.locked;
  const verdict = (v: boolean | null) => ({ value: !on || v === null ? '–' : v ? 'OK' : t('Wrong'), tone: on && v !== null && (v ? 'ok' : 'bad') }) as const;
  const count = (v: number) => ({ value: v.toLocaleString('fr-FR'), tone: v > 0 && 'bad' }) as const;
  const time = new Intl.DateTimeFormat('fr-FR', { timeStyle: 'medium', timeZone: tz });
  const problem = error ?? g.error;
  return (
    <div className="vb gn">
      <div className="gn-bar">
        <div className="gn-node">
          <small>{t('From')}</small>
          <b>Probe · Test</b>
        </div>
        <ArrowRight size={16} />
        <div className="gn-node">
          <small>{t('Output')}</small>
          <b className="gn-out">{g.outputs.join(', ') || '–'}</b>
        </div>
        <ArrowRight size={16} />
        <div className="gn-node">
          <small>{t('Return')}</small>
          <Dropdown
            value={known ? g.source : ''}
            placeholder="–"
            title={t('Return')}
            disabled={!canPick}
            options={sources.filter((s) => s.video).map((s) => ({ value: s.key, label: nameOf(s), note: badgeOf(s, types) }))}
            onChange={(source) => post({ source })}
          />
        </div>
        {problem && <span className="gn-error">{friendly(problem)}</span>}
        <button type="button" className={`st-btn ${g.running ? '' : 'primary'} gn-go`} disabled={!canRun || (!g.running && !known)} onClick={() => post({ running: !g.running })}>
          {t(g.running ? 'Stop' : 'Start')}
        </button>
      </div>
      <div className="gn-main">
        <div className="gn-left">
          <div className="gn-pic st-dark">
            <video ref={video} playsInline muted className={g.running && live.state === 'playing' ? '' : 'pr-hidden'} />
            {!g.running && <span>{t('Generator stopped')}</span>}
          </div>
          <section>
            <h4>{t('Faults')}</h4>
            <div className="gn-faults">
              {FAULTS.map(([code, label]) => (
                <button key={code} type="button" aria-pressed={g.fault === code} disabled={!canRun || !g.running} onClick={() => post({ fault: g.fault === code ? '' : code })}>
                  {t(label)}
                </button>
              ))}
            </div>
          </section>
          <section>
            <h4>{t('Log')}</h4>
            <div className="gn-log">
              {g.log.map((l, i) => (
                <div key={`${l.at}-${g.log.length - i}`}>
                  <time>{time.format(l.at)}</time>
                  <span>
                    {t(EVENTS[l.code] ?? l.code)}
                    {l.from && ` · ${t(FROM[l.from])}`}
                  </span>
                  {l.mark && <em className={l.mark === 'found' ? 'ok' : 'bad'}>{t(MARKS[l.mark])}</em>}
                </div>
              ))}
            </div>
          </section>
        </div>
        <div className="gn-right">
          <section>
            <h4>{t('Pictures')}</h4>
            <div className="gn-nums">
              <Num label={t('Pictures back')} value={g.received.toLocaleString('fr-FR')} />
              <Num label={t('Pictures lost')} {...count(g.lost)} />
              <Num label={t('Repeated')} {...count(g.repeated)} />
              <Num label={t('Disorder')} {...count(g.disordered)} />
            </div>
            <Strip gen={g} />
          </section>
          <section>
            <h4>{t('Timing of the loop')}</h4>
            <div className="gn-nums">
              <Num label={t('Round trip')} value={ms(g.tripMs)} />
              <Num label="Mini" value={ms(g.tripMin)} />
              <Num label="Maxi" value={ms(g.tripMax)} />
              <Num label={t('Picture / sound')} value={on ? ms(g.lipMs, true) : '–'} tone={on && g.lipMs !== null && Math.abs(g.lipMs) > 40 && 'bad'} />
            </div>
          </section>
          <section>
            <h4>{t('Audio')}</h4>
            <div className="gn-ch">
              {Array.from({ length: 8 }, (_, i) => {
                const c = on ? g.channels[i] : undefined;
                return (
                  <div key={i} className={c === null || (c && c !== i + 1) ? 'bad' : ''}>
                    {i + 1} → {c ?? '–'}
                  </div>
                );
              })}
            </div>
          </section>
          <section>
            <h4>{t('Picture')}</h4>
            <div className="gn-nums">
              <Num label={t('Levels')} {...verdict(g.levels)} />
              <Num label={t('Colours')} {...verdict(g.colors)} />
              <Num label={t('Fields')} {...verdict(g.fields)} />
              <Num label={t('Format')} value={(g.running && g.format) || '–'} small />
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
