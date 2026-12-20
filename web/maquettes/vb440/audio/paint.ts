// Les couleurs des instruments audio, tirées des jetons Strata du thème courant (relues quand le
// thème change), et quelques aides de dessin.

export function rgb(c: string): [number, number, number] {
  c = c.trim();
  if (c.startsWith('#')) {
    const h = c.length <= 5 ? c.slice(1, 4).split('').map((x) => x + x).join('') : c.slice(1, 7);
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const m = c.match(/[\d.]+/g);
  return m ? [Number(m[0]), Number(m[1]), Number(m[2])] : [128, 128, 128];
}
/** `a` posé sur `b` à `t` (0 à 1). */
export function mix(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return `rgb(${x.map((v, i) => Math.round(v * t + y[i] * (1 - t))).join(',')})`;
}
export const alpha = (c: string, a: number) => `rgba(${rgb(c).join(',')},${a})`;

export interface Pal {
  dark: boolean;
  bg: string;
  panel: string;
  line: string;
  line2: string;
  t1: string;
  t2: string;
  t3: string;
  ok: string;
  okFill: string;
  okDeep: string;
  warn: string;
  err: string;
  accent: string;
}

let cache: { theme: string; p: Pal } | null = null;
export function pal(el: Element): Pal {
  const theme = document.documentElement.dataset.theme ?? '';
  if (cache && cache.theme === theme) return cache.p;
  const cs = getComputedStyle(el);
  const v = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
  const bg = v('--vb-well', '#0b0c12');
  const panel = v('--vb-row', '#141722');
  const ok = v('--vb-ok', '#22c55e');
  const dark = rgb(bg).reduce((a, b) => a + b, 0) < 384;
  const p: Pal = {
    dark,
    bg,
    panel,
    line: v('--vb-line', '#262a3a'),
    line2: v('--vb-line-2', '#30354a'),
    t1: v('--vb-text', '#e6e8f2'),
    t2: v('--vb-text-2', '#a3a8bf'),
    t3: v('--vb-text-3', '#8a90ad'),
    ok,
    okFill: mix(ok, panel, dark ? 0.72 : 0.6),
    okDeep: mix(ok, panel, dark ? 0.46 : 0.38),
    warn: v('--vb-warn', '#ffb020'),
    err: v('--vb-err', '#ff3b5c'),
    accent: v('--vb-accent', '#6f86ff'),
  };
  cache = { theme, p };
  return p;
}

/** Une valeur de sonie à l'écran : entier ou une décimale, « –∞ » sous la porte, « – » sans mesure. */
export function fmtL(v: number | null | undefined, d = 0, rel = 0): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '–';
  if (v === -Infinity) return '-∞';
  const x = v - rel;
  const s = x.toFixed(d);
  return rel && x > 0 ? `+${s}` : s === '-0' ? '0' : s;
}
