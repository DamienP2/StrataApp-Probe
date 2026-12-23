// Les tracés de Timing (graphes empilés sur un axe de temps commun, comme R04) et de Packet Flow
// (nuages de paquets, R02), au canevas, aux couleurs des jetons Strata (clair ou sombre).
import { useRef } from 'react';
import { Layer, StableScale } from './scroll';
import { clock, sim } from './sim';

export interface Pal {
  well: string;
  grid: string;
  axis: string;
  title: string;
  strong: string;
  err: string;
  errSoft: string;
  ok: string;
  warn: string;
  line: string;
  cloud: string;
  cloudHi: string;
  core: string;
  series: string[];
}
function rgb(c: string): [number, number, number] {
  c = c.trim();
  if (c.startsWith('#')) {
    const h = c.length <= 5 ? c.slice(1, 4).split('').map((x) => x + x).join('') : c.slice(1, 7);
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const m = c.match(/[\d.]+/g);
  return m ? [Number(m[0]), Number(m[1]), Number(m[2])] : [128, 128, 128];
}
export function mix(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return `rgb(${x.map((v, i) => Math.round(v * t + y[i] * (1 - t))).join(',')})`;
}
export function readPal(el: Element): Pal {
  const cs = getComputedStyle(el);
  const v = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
  const well = v('--vb-well', '#0b0c12');
  const line = v('--vb-line', '#262a3a');
  const t1 = v('--vb-text', '#e6e8f2');
  const t2 = v('--vb-text-2', '#a3a8bf');
  const t3 = v('--vb-text-3', '#8a90ad');
  const acc = v('--vb-accent', '#8fa3ff');
  const err = v('--vb-err', '#ff3b5c');
  const light = rgb(well).reduce((a, b) => a + b, 0) > 384;
  return {
    well,
    grid: mix(line, well, 0.8),
    axis: t3,
    title: t2,
    strong: t1,
    err,
    errSoft: mix(err, well, 0.16),
    ok: v('--vb-ok', '#22c55e'),
    warn: v('--vb-warn', '#f5a524'),
    line: mix(t3, well, light ? 0.3 : 0.22),
    cloud: mix(mix(acc, t2, 0.3), well, light ? 0.7 : 0.62),
    cloudHi: mix(t2, well, light ? 0.75 : 0.8),
    core: light ? mix(acc, t1, 0.5) : t1,
    series: ['--t-blue', '--t-green', '--t-yellow', '--t-violet', '--t-orange', '--t-pink'].map((n, i) => v(n, ['#7dd3fc', '#4ade80', '#fde047', '#c4b5fd', '#fdba74', '#f9a8d4'][i])),
  };
}
/** La palette relue au changement de thème ou de taille seulement. */
export function usePal() {
  const p = useRef<{ pal: Pal; theme: string } | null>(null);
  return (el: Element): Pal => {
    const theme = document.documentElement.dataset.theme ?? '';
    if (!p.current || p.current.theme !== theme) p.current = { pal: readPal(el), theme };
    return p.current.pal;
  };
}

const FONT = 'Inter, system-ui, sans-serif';
export const nice = (v: number) => {
  const p = 10 ** Math.floor(Math.log10(Math.max(v, 1e-9)));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v * 0.999) ?? 10 * p;
};
export const tickLabel = (v: number) => (Number.isInteger(v) ? String(v) : Math.abs(v) < 1 ? v.toFixed(2).replace(/0$/, '') : v.toFixed(1).replace(/\.0$/, ''));

export interface Series {
  color: number;
  at: (t: number) => number | null;
  dashed?: boolean;
}
export interface StackPanel {
  title: string;
  series: Series[];
  /** Plancher et plafond imposés de l'axe (sinon, d'après les valeurs). */
  min?: number;
  max?: number;
  /** Une limite à tracer (pointillé) : CMAX, VRX_FULL. */
  limit?: number | null;
  /** Le zéro reste visible. */
  zero?: boolean;
}
export const AXIS_W = 74;
export const GUTTER = 12;

/** Ce qu'un graphe qui défile garde d'une image à l'autre (`key` : les données ont pu changer). */
export interface Scroll {
  layer: Layer;
  scale: StableScale;
  key: string;
  vals?: { key: string; v: (number | null)[][] };
}

/** Un graphe de la pile : fond, grille, valeurs (une par pas), axe droit gradué et titre vertical. */
export function drawPanel(ctx: CanvasRenderingContext2D, w: number, h: number, now: number, windowMs: number, step: number, p: StackPanel, pal: Pal, sc?: Scroll) {
  const x0 = GUTTER;
  const x1 = w - AXIS_W;
  const top = 6;
  const bot = h - 6;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = pal.well;
  ctx.fillRect(x0, 0, x1 - x0, h);
  // Une source réelle défile : la ligne sort du bord droit jusqu'au pas suivant.
  const smooth = sim.smooth && !!sc;
  const tEnd = (smooth ? Math.ceil(now / step) : Math.floor(now / step)) * step;
  const n = Math.round(windowMs / step) + (smooth ? 1 : 0);
  const vk = `${tEnd}|${windowMs}|${sc?.key}`;
  const vals =
    smooth && sc.vals?.key === vk
      ? sc.vals.v
      : p.series.map((s) => {
          const a: (number | null)[] = [];
          for (let k = n; k >= 0; k--) a.push(s.at(tEnd - k * step));
          return a;
        });
  if (smooth) sc.vals = { key: vk, v: vals };
  let lo = Infinity;
  let hi = -Infinity;
  for (const a of vals) for (const v of a) if (v !== null) ((lo = Math.min(lo, v)), (hi = Math.max(hi, v)));
  if (p.limit != null) hi = Math.max(hi, p.limit);
  if (!Number.isFinite(lo)) ((lo = 0), (hi = 1));
  if (p.zero) ((lo = Math.min(lo, 0)), (hi = Math.max(hi, 0)));
  if (p.min !== undefined) lo = p.min;
  if (p.max !== undefined) hi = Math.max(hi, p.max);
  if (hi - lo < 1e-9) ((hi += 1), (lo -= 1));
  let st = nice((hi - lo) / 4);
  lo = Math.floor(lo / st) * st;
  hi = Math.ceil(hi / st) * st;
  if (hi === lo) hi = lo + st;
  if (smooth) ({ lo, hi, st } = sc.scale.fit(now, `${p.title}|${windowMs}`, { lo, hi, st }));
  const y = (v: number) => bot - ((v - lo) / (hi - lo)) * (bot - top);
  // Grille horizontale et graduations.
  ctx.font = `400 10px ${FONT}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  for (let v = lo; v <= hi + st / 2; v += st) {
    const yy = Math.round(y(v)) + 0.5;
    ctx.fillStyle = pal.grid;
    if (v > lo && v < hi) ctx.fillRect(x0, yy - 0.5, x1 - x0, 1);
    ctx.fillStyle = pal.axis;
    ctx.fillRect(x1, yy - 0.5, 4, 1);
    ctx.fillText(tickLabel(Math.round(v / st) * st), x1 + 7, Math.min(h - 6, Math.max(6, yy)));
  }
  vGrid(ctx, x0, x1, 0, h, now, windowMs, pal);
  // Limite.
  if (p.limit != null) {
    ctx.strokeStyle = pal.warn;
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    const yy = Math.round(y(p.limit)) + 0.5;
    ctx.moveTo(x0, yy);
    ctx.lineTo(x1, yy);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  // Tracés : un trait fin par série, interrompu quand la mesure manque ; `right` : l'abscisse de tEnd.
  const pw = x1 - x0;
  const trace = (c: CanvasRenderingContext2D, right: number) => {
    c.lineWidth = 1.25;
    c.lineJoin = 'round';
    p.series.forEach((s, i) => {
      c.strokeStyle = pal.series[s.color % pal.series.length];
      c.setLineDash(s.dashed ? [4, 3] : []);
      c.beginPath();
      let pen = false;
      vals[i].forEach((v, k) => {
        const x = right - ((n - k) * step * pw) / windowMs;
        if (v === null) {
          pen = false;
          return;
        }
        const yy = Math.min(bot + 4, Math.max(top - 4, y(v)));
        if (pen) c.lineTo(x, yy);
        else c.moveTo(x, yy);
        pen = true;
      });
      c.stroke();
    });
    c.setLineDash([]);
  };
  if (smooth) {
    const lw = pw + (step * pw) / windowMs;
    sc.layer.paint(lw, h, `${tEnd}|${lo}|${hi}|${sc.key}|${pal.well}`, (c) => trace(c, lw));
    sc.layer.put(ctx, x1 - lw + ((tEnd - now) / windowMs) * pw, 0, [x0, 0, pw, h]);
  } else {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, 0, pw, h);
    ctx.clip();
    trace(ctx, x1);
    ctx.restore();
  }
  // Titre vertical à droite.
  ctx.save();
  ctx.translate(w - 11, h / 2);
  ctx.rotate(Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.title;
  ctx.font = `400 10.5px ${FONT}`;
  ctx.fillText(p.title, 0, 0);
  ctx.restore();
}

const every = (windowMs: number) => (windowMs <= 60_000 ? 5 : windowMs <= 180_000 ? 15 : 60);
function vGrid(ctx: CanvasRenderingContext2D, x0: number, x1: number, y0: number, y1: number, now: number, windowMs: number, pal: Pal) {
  const e = every(windowMs) * 1000;
  ctx.fillStyle = pal.grid;
  for (let t = Math.ceil((now - windowMs) / e) * e; t <= now; t += e) {
    const x = x1 - ((now - t) / windowMs) * (x1 - x0);
    if (x > x0 + 1) ctx.fillRect(Math.round(x), y0, 1, y1 - y0);
  }
}
/** L'axe de temps commun sous la pile : « :05 », et l'heure en clair à chaque minute. */
export function drawTimeAxis(ctx: CanvasRenderingContext2D, w: number, h: number, now: number, windowMs: number, pal: Pal, clk: (t: number) => { h: number; m: number; s: number } = clock) {
  const x0 = GUTTER;
  const x1 = w - AXIS_W;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = pal.well;
  ctx.fillRect(x0, 0, x1 - x0, h);
  const e = every(windowMs) * 1000;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let t = Math.ceil((now - windowMs) / e) * e; t <= now; t += e) {
    const x = x1 - ((now - t) / windowMs) * (x1 - x0);
    if (x < x0 + 14 || x > x1 - 10) continue;
    const c = clk(t);
    const strong = c.s === 0;
    ctx.font = `${strong ? 600 : 400} 10px ${FONT}`;
    ctx.fillStyle = strong ? pal.strong : pal.axis;
    ctx.fillText(strong ? `${String(c.h).padStart(2, '0')}:${String(c.m).padStart(2, '0')}` : `:${String(c.s).padStart(2, '0')}`, x, h / 2 + 0.5);
  }
}
