// Les pièces communes des vues LIVE : formats (un tiret pour une mesure absente, jamais 0),
// instrument indisponible (avec sa raison), tracés au canevas redessinés quand la mesure change.
import { useEffect, useRef } from 'react';
import { Ban } from 'lucide-react';
import { Empty } from '@strata/ui';
import { fmtBps, fmtPps } from '../demo';
import { AXIS_W, GUTTER, drawPanel, drawTimeAxis, usePal, type StackPanel } from '../netcharts';
import type { Cap } from './capability';
import type { Counter, Snap, Stats } from './feed';

export const DASH = '–';
const NB = '\u202f';
export const fmtMbps = (m: number | null | undefined) => (m == null || !Number.isFinite(m) ? DASH : fmtBps(m * 1e6));
export const fmtPpsV = (p: number | null | undefined) => (p == null || !Number.isFinite(p) ? DASH : fmtPps(p));
export const fmtCount = (n: number | null | undefined) => (n == null ? DASH : n.toLocaleString('en-US'));
export const fmtUs = (us: number | null | undefined, d = 1) => (us == null || !Number.isFinite(us) ? DASH : Math.abs(us) >= 1000 ? `${(us / 1000).toFixed(3)}${NB}ms` : `${us.toFixed(d)}${NB}µs`);
export function fmtNsV(ns: number | null | undefined): string {
  if (ns == null || !Number.isFinite(ns)) return DASH;
  const a = Math.abs(ns);
  if (a >= 1e6) return `${(ns / 1e6).toFixed(3)}${NB}ms`;
  if (a >= 1e3) return `${(ns / 1e3).toFixed(3)}${NB}µs`;
  return `${Math.round(ns)}${NB}ns`;
}
/** « intervalle / total » d'un compteur. */
export const fmtCounter = (c: Counter | undefined) => (c ? `${fmtCount(c.interval)} / ${fmtCount(c.total)}` : DASH);
export const statOk = (s: Stats | undefined) => !!s && s.n > 0;

/** Un instrument qui n'est pas disponible dans cette source : désactivé, avec sa raison. */
export function Unavailable({ cap, label }: { cap: Cap; label?: string }) {
  return (
    <div className="vb-unavail" data-cap={cap.status}>
      <Empty icon={Ban} text={label ?? (cap.status === 'notImplemented' ? 'Not implemented' : cap.status === 'notMeasured' ? 'Not measured' : 'Unavailable')} />
      {cap.reason && <small>{cap.reason}</small>}
    </div>
  );
}

/** Un canevas à la taille de son élément, redessiné quand `deps` change ou qu'il change de taille. */
export function useDraw(draw: (ctx: CanvasRenderingContext2D, w: number, h: number, el: HTMLCanvasElement) => void, deps: unknown[]) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const fn = useRef(draw);
  fn.current = draw;
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const paint = () => {
      const r = cv.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const pw = Math.round(r.width * dpr);
      const ph = Math.round(r.height * dpr);
      if (!pw || !ph) return;
      if (cv.width !== pw || cv.height !== ph) {
        cv.width = pw;
        cv.height = ph;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fn.current(ctx, r.width, r.height, cv);
    };
    const ro = new ResizeObserver(paint);
    ro.observe(cv);
    paint();
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return ref;
}

/** Le fuseau du serveur (celui de l'horloge de la barre du haut) ; sans lui, celui du navigateur. */
let zoned: Intl.DateTimeFormat | null = null;
export function setLiveTimeZone(tz: string | null | undefined) {
  try {
    zoned = tz ? new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }) : null;
  } catch {
    zoned = null;
  }
}
/** L'heure d'un instant (l'axe de temps et les heures des vues LIVE). */
export const localClock = (t: number) => {
  if (zoned) {
    const p = zoned.formatToParts(t);
    const g = (k: string) => Number(p.find((x) => x.type === k)?.value ?? 0);
    return { h: g('hour'), m: g('minute'), s: g('second') };
  }
  const d = new Date(t);
  return { h: d.getHours(), m: d.getMinutes(), s: d.getSeconds() };
};
export const hhmmssLocal = (t: number) => {
  const c = localClock(t);
  return [c.h, c.m, c.s].map((x) => String(x).padStart(2, '0')).join(':');
};

/** Une valeur par seconde (ms arrondies à la seconde) tirée d'une suite de mesures. */
export function bySecond(points: [number, number | null][]): Map<number, number | null> {
  const m = new Map<number, number | null>();
  for (const [t, v] of points) m.set(Math.floor(t / 1000) * 1000, v);
  return m;
}

/** Des graphes empilés sur un axe de temps commun (comme Timing), une valeur par seconde. */
export function Stack({ panels, end, windowMs, label }: { panels: StackPanel[]; end: number; windowMs: number; label: string }) {
  const pal = usePal();
  const h = 86;
  const ref = useDraw(
    (ctx, w, _h, el) => {
      const p = pal(el);
      ctx.clearRect(0, 0, w, _h);
      panels.forEach((panel, i) => {
        ctx.save();
        ctx.translate(0, i * (h + 4));
        drawPanel(ctx, w, h, end, windowMs, 1000, panel, p);
        ctx.restore();
      });
      ctx.save();
      ctx.translate(0, panels.length * (h + 4));
      drawTimeAxis(ctx, w, 20, end, windowMs, p, localClock);
      ctx.restore();
    },
    [panels, end, windowMs],
  );
  return <canvas ref={ref} className="vb-live-stack" role="img" aria-label={label} style={{ height: panels.length * (h + 4) + 20 }} data-axis={AXIS_W + GUTTER} />;
}

/** Les mesures d'une source réunies par seconde, pour les courbes : (instant, mesure). */
export const snapsIn = (snaps: Snap[], end: number, windowMs: number) => snaps.filter((s) => s.at !== null && (s.at as number) > end - windowMs - 1000 && (s.at as number) <= end);
