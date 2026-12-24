// AV Sync d'une source réelle : la dernière mesure de Probe, et ce qu'on en tire (sans dessin).
import type { History } from '../../probe/parts';

export interface LipLast {
  /** Change à chaque éclair mesuré. */
  id: number;
  channels: (number | null)[];
  flashMs: number | null;
  from: number;
  to: number;
  /** Par paire de canaux : le plus bas et le plus haut de chaque tranche, en millièmes. */
  shape: number[][];
}
export interface Lip {
  tolerance: number;
  last: LipLast | null;
}

export const signed = (v: number, d = 1) => {
  const a = Math.abs(v).toFixed(d);
  return `${Number(a) === 0 ? '' : v > 0 ? '+' : '−'}${a}`;
};
export const msText = (v: number | null | undefined, d = 1) => (v == null ? '–' : `${signed(v, d)} ms`);

/** Les images entières par seconde : en entrelacé, deux trames font une image. */
export const pictures = (v: { fps: number; scan: 'p' | 'i' } | undefined | null) => (v ? (v.scan === 'i' ? v.fps / 2 : v.fps) : 25);
export const frameText = (v: number | null | undefined, fps: number) => (v == null ? '–' : signed((v * fps) / 1000, 2));

/** L'écart de la source : celui de son premier canal qui en a un. */
export const mainOffset = (l: LipLast | null | undefined) => l?.channels.find((c) => c != null) ?? null;

export type Point = [t: number, v: number | null];
/** L'écart, valeur par valeur (heures en secondes), sur les `span` dernières secondes. */
export function points(h: History | null | undefined, span: number): Point[] {
  const v = h?.series?.lip;
  if (!v || h.end == null) return [];
  const step = h.step ?? 1;
  const end = h.end;
  return v.map((x, i): Point => [end - (v.length - 1 - i) * step, x]).filter(([t]) => t > end - span);
}

export interface Stats {
  min: number;
  max: number;
  mean: number;
  jitter: number;
  /** La dernière heure hors tolérance (s). */
  out: number | null;
}
export function stats(p: Point[], tolerance: number): Stats | null {
  const v = p.flatMap(([, x]) => (x == null ? [] : [x]));
  if (!v.length) return null;
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const out = p.filter(([, x]) => x != null && Math.abs(x) > tolerance).at(-1);
  return { min: Math.min(...v), max: Math.max(...v), mean, jitter: Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length), out: out ? out[0] : null };
}

/** L'écart entre le canal le plus en avance et le plus en retard ; null à moins de deux. */
export function spread(l: LipLast | null | undefined): number | null {
  const v = (l?.channels ?? []).filter((c): c is number => c != null);
  return v.length < 2 ? null : Math.max(...v) - Math.min(...v);
}
