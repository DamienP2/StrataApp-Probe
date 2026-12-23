// Les tracés de Network › Flows (R01), au canevas : la bande d'historique d'une ligne, le graphe
// IAT / Drops (une barre par seconde, pertes en rouge sous la ligne de base, colonne de l'instant à
// droite) et le graphe Packet IAT (une bougie par case de 80 ms). La géométrie vient des variables
// CSS de .vb (relues au redimensionnement), les valeurs du modèle DEMO.
import { BIN_MS, candle, cutAt, iatUs, lostIn, secPeak, type Flow } from './demo';
import { LAG, Layer, edge } from './scroll';
import { T0, clock, sim } from './sim';

export interface Geo {
  gutter: number;
  axisW: number;
  instW: number;
  instGap: number;
  tick: number;
  c1PxPerS: number;
  c1Base: number;
  c1Top: number;
  c1Drop: number;
  c1Band: number;
  c2PxPerS: number;
  c2Pitch: number;
  c2Candle: number;
  c2Top: number;
  axisFs: number;
  timeFs: number;
  axisH: number;
  sparkBars: number;
  sparkBand: number;
  sparkGap: number;
  sparkTop: number;
  sparkInst: number;
  col: Record<string, string>;
}

/** Une couleur CSS (#rgb, #rrggbb, #rrggbbaa, rgb[a]()) en [r, g, b]. */
function rgb(c: string): [number, number, number] {
  c = c.trim();
  if (c.startsWith('#')) {
    const h = c.length <= 5 ? c.slice(1, 4).split('').map((x) => x + x).join('') : c.slice(1, 7);
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const m = c.match(/[\d.]+/g);
  return m ? [Number(m[0]), Number(m[1]), Number(m[2])] : [128, 128, 128];
}
/** `a` posé sur `b` à `t` (0 à 1). */
function mix(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return `rgb(${x.map((v, i) => Math.round(v * t + y[i] * (1 - t))).join(',')})`;
}

/** La palette des tracés, tirée des jetons Strata (thème clair ou sombre) : vert ok, rouge erreur,
 *  textes et traits neutres, posés sur le fond du graphe. */
function palette(cs: CSSStyleDeclaration): Record<string, string> {
  const v = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
  const well = v('--vb-well', '#0b0c12');
  const ok = v('--vb-ok', '#22c55e');
  const err = v('--vb-err', '#ff3b5c');
  const t1 = v('--vb-text', '#e6e8f2');
  const t2 = v('--vb-text-2', '#a3a8bf');
  const t3 = v('--vb-text-3', '#8a90ad');
  const line = v('--vb-line', '#262a3a');
  // Sur fond clair, le vert doit être plus dense pour rester lisible.
  const k = rgb(well).reduce((a, b) => a + b, 0) > 384 ? 1.35 : 1;
  return {
    well,
    bar: mix(ok, well, 0.42 * k),
    'bar-edge': mix(ok, well, 0.3 * k),
    base: mix(ok, well, 0.18 * k),
    drop: mix(err, well, 0.7),
    grid: mix(line, well, 0.75),
    'grid-v': mix(line, well, 0.85),
    axis: t3,
    'axis-title': t2,
    time: t3,
    'time-strong': t1,
    'candle-out': mix(t3, well, 0.28),
    candle: mix(t3, well, 0.52),
    'candle-in': mix(t2, well, 0.6),
    median: t1,
  };
}

export function readGeo(el: Element): Geo {
  const cs = getComputedStyle(el);
  const px = (n: string, d: number) => {
    const v = parseFloat(cs.getPropertyValue(n));
    return Number.isFinite(v) ? v : d;
  };
  const col = palette(cs);
  return {
    gutter: px('--vb-gutter', 12),
    axisW: px('--vb-axis-w', 90.5),
    instW: px('--vb-inst-w', 24.5),
    instGap: px('--vb-inst-gap', 7.5),
    tick: px('--vb-tick', 5),
    c1PxPerS: px('--vb-c1-px-per-s', 11),
    c1Base: px('--vb-c1-base', 88.5),
    c1Top: px('--vb-c1-top', 16),
    c1Drop: px('--vb-c1-drop', 21),
    c1Band: px('--vb-c1-band', 7),
    c2PxPerS: px('--vb-c2-px-per-s', 40),
    c2Pitch: px('--vb-c2-pitch', 3.2),
    c2Candle: px('--vb-c2-candle', 2),
    c2Top: px('--vb-c2-top', 3.5),
    axisFs: px('--vb-axis-fs', 10),
    timeFs: px('--vb-time-fs', 9.5),
    axisH: px('--vb-taxis-h', 21.5),
    sparkBars: px('--vb-spark-bars', 11.5),
    sparkBand: px('--vb-spark-band', 7),
    sparkGap: px('--vb-spark-gap', 1),
    sparkTop: px('--vb-spark-top', 3.5),
    sparkInst: px('--vb-spark-inst', 15.5),
    col,
  };
}

const NICE = [1, 2, 2.5, 5, 10];
function niceUp(v: number): number {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const n of NICE) if (n * p >= v * 0.999) return n * p;
  return 10 * p;
}
/** Les pas des deux graphes et l'unité, d'après l'écart nominal du flux. */
export function scales(f: Flow) {
  const n = iatUs(f);
  const ms = n >= 500;
  return { step1: niceUp(n * 1.08), step2: niceUp(n * 0.54), unit: ms ? 'ms' : 'µs', div: ms ? 1000 : 1 };
}
const fmtTick = (v: number, div: number) => {
  const x = v / div;
  return Number.isInteger(x) ? String(x) : x.toFixed(x < 1 ? 2 : 1).replace(/0$/, '');
};

/** Les graduations de temps sous un graphe : « :30 », et l'heure en clair à chaque minute. */
function timeAxis(ctx: CanvasRenderingContext2D, g: Geo, y: number, x0: number, x1: number, now: number, pxPerS: number, every: number) {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const first = Math.ceil((now - (x1 - x0) / pxPerS * 1000) / (every * 1000)) * every * 1000;
  for (let t = first; t <= now; t += every * 1000) {
    const x = x1 - ((now - t) / 1000) * pxPerS;
    if (x < x0 + 8 || x > x1 - 4) continue;
    const c = clock(t);
    const strong = c.s === 0;
    ctx.font = `${strong ? 600 : 400} ${g.timeFs}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = strong ? g.col['time-strong'] : g.col.time;
    ctx.fillText(strong ? `${String(c.h).padStart(2, '0')}:${String(c.m).padStart(2, '0')}` : `:${String(c.s).padStart(2, '0')}`, x, y);
  }
}
function vgrid(ctx: CanvasRenderingContext2D, g: Geo, x0: number, x1: number, y0: number, y1: number, now: number, pxPerS: number, every: number) {
  ctx.fillStyle = g.col['grid-v'];
  const first = Math.ceil((now - (x1 - x0) / pxPerS * 1000) / (every * 1000)) * every * 1000;
  for (let t = first; t <= now; t += every * 1000) {
    const x = x1 - ((now - t) / 1000) * pxPerS;
    if (x > x0 && x < x1) ctx.fillRect(Math.round(x * 2) / 2 - 0.5, y0, 1, y1 - y0);
  }
}
function yAxis(ctx: CanvasRenderingContext2D, g: Geo, x: number, ticks: [number, number][], div: number, title: string, w: number, cy: number) {
  ctx.fillStyle = g.col.axis;
  ctx.font = `400 ${g.axisFs}px Inter, system-ui, sans-serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const [v, y] of ticks) {
    ctx.fillRect(x, Math.round(y * 2) / 2 - 0.5, g.tick, 1);
    ctx.fillText(fmtTick(v, div), x + g.tick + 2.5, y + 0.5);
  }
  ctx.save();
  ctx.translate(w - 16.5, cy);
  ctx.rotate(Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.fillStyle = g.col['axis-title'];
  ctx.font = `400 ${g.axisFs + 0.5}px Inter, system-ui, sans-serif`;
  ctx.fillText(title, 0, 0);
  ctx.restore();
}

const secIdx = (t: number) => Math.floor((t - T0) / 1000);

/** Les secondes finies à `now` et avant, la dernière au bord droit `x1`. */
function dropBars(ctx: CanvasRenderingContext2D, x0: number, x1: number, ch: number, now: number, f: Flow, g: Geo, y: (v: number) => number) {
  const last = secIdx(now) - 1;
  const n = Math.ceil((x1 - x0) / g.c1PxPerS) + 1;
  ctx.fillStyle = g.col.base;
  ctx.fillRect(x0, g.c1Base, x1 - x0, g.c1Band);
  for (let s = last - n; s <= last; s++) {
    const tEnd = T0 + (s + 1) * 1000;
    const bx1 = x1 - ((now - tEnd) / 1000) * g.c1PxPerS;
    const bx0 = bx1 - g.c1PxPerS;
    const v = secPeak(f, s);
    if (v !== null) {
      ctx.fillStyle = g.col.bar;
      ctx.fillRect(bx0, y(v), g.c1PxPerS, g.c1Base - y(v) - 0.5);
      ctx.fillStyle = g.col['bar-edge'];
      ctx.fillRect(bx0, y(v), 0.5, g.c1Base - y(v) - 0.5);
    } else if (!f.live || !((f.live.packetsIn(tEnd - 1000, tEnd) ?? 0) > 0)) {
      // Pas de paquet (ou, en LIVE, pas de mesure) : la seconde reste vide.
      ctx.fillStyle = g.col.well;
      ctx.fillRect(bx0, 0, g.c1PxPerS, g.c1Base + g.c1Band);
    }
    const lost = lostIn(f, tEnd - 1000, tEnd);
    if (lost) {
      ctx.fillStyle = g.col.drop;
      ctx.fillRect(bx0, g.c1Base, g.c1PxPerS, Math.min(ch - g.c1Base, g.c1Drop * (0.75 + 0.25 * Math.min(1, Math.log10(lost + 1)))));
    }
  }
  vgrid(ctx, g, x0, x1, 0, ch, now, g.c1PxPerS, 15);
}

/** Le graphe IAT / Drops (hauteur : graphe + bande des heures). `layer` : le calque qui défile. */
export function drawIatDrops(ctx: CanvasRenderingContext2D, w: number, h: number, live: number, f: Flow, g: Geo, layer: Layer) {
  // DEMO : le graphe avance d'une barre par seconde ; la seconde en cours est dans la colonne de
  // droite. Une source réelle défile en continu.
  const now = sim.smooth ? edge(live, LAG.second) : Math.floor((live - T0) / 1000) * 1000 + T0;
  const ch = h - g.axisH;
  const x0 = g.gutter;
  const x1 = w - g.axisW;
  const i0 = x1 + g.instGap;
  const i1 = i0 + g.instW;
  const { step1, div, unit } = scales(f);
  const top = step1 * 3;
  const y = (v: number) => g.c1Base - (Math.min(v, top * 1.22) / top) * (g.c1Base - g.c1Top);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = g.col.well;
  ctx.fillRect(x0, 0, x1 - x0, ch);
  ctx.fillRect(i0, 0, i1 - i0, ch);
  // Les barres des secondes écoulées.
  if (sim.smooth) {
    // La seconde qui entre par la droite est au bout du calque, décalé de ce qui lui reste à entrer.
    const end = T0 + (secIdx(now) + 1) * 1000;
    const lw = x1 - x0 + g.c1PxPerS;
    layer.paint(lw, ch, `${end}|${Math.floor(live / 250)}|${step1}|${f.id}|${g.col.well}`, (c) => dropBars(c, 0, lw, ch, end, f, g, y));
    layer.put(ctx, x1 - lw + ((end - now) / 1000) * g.c1PxPerS, 0, [x0, 0, x1 - x0, ch]);
  } else {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, 0, x1 - x0, ch);
    ctx.clip();
    dropBars(ctx, x0, x1, ch, now, f, g, y);
    ctx.restore();
  }
  // L'instant (la seconde en cours).
  const cur = secIdx(sim.smooth ? live : now) - (sim.buffered ? 1 : 0);
  const v = secPeak(f, cur, live);
  ctx.fillStyle = g.col.base;
  ctx.fillRect(i0, g.c1Base, i1 - i0, g.c1Band);
  if (v !== null) {
    ctx.fillStyle = g.col.bar;
    ctx.fillRect(i0, y(v), i1 - i0, g.c1Base - y(v) - 0.5);
  }
  if (lostIn(f, T0 + cur * 1000, live + 1) || cutAt(f, live)) {
    ctx.fillStyle = g.col.drop;
    ctx.fillRect(i0, g.c1Base, i1 - i0, g.c1Drop);
  }
  // Graduations horizontales par-dessus les barres.
  ctx.fillStyle = g.col.grid;
  const ticks: [number, number][] = [];
  for (let k = 0; k <= 3; k++) {
    const yy = y(k * step1);
    ticks.push([k * step1, yy]);
    if (k) {
      ctx.fillRect(x0, Math.round(yy * 2) / 2 - 0.5, x1 - x0, 1);
      ctx.fillRect(i0, Math.round(yy * 2) / 2 - 0.5, i1 - i0, 1);
    }
  }
  yAxis(ctx, g, i1, ticks, div, `IAT ${unit} / Drops`, w, ch * 0.57);
  timeAxis(ctx, g, ch + g.axisH / 2 + 1, x0, x1, now, g.c1PxPerS, 15);
}

/** Les bougies finies avant `now` (le bord droit `x1`). */
function candles(ctx: CanvasRenderingContext2D, x0: number, x1: number, now: number, f: Flow, g: Geo, y: (v: number) => number) {
  const binPx = (BIN_MS / 1000) * g.c2PxPerS;
  const last = Math.floor((now - T0) / BIN_MS) - 1;
  const n = Math.ceil((x1 - x0) / binPx) + 1;
  const cw = g.c2Candle;
  for (let b = last - n; b <= last; b++) {
    const c = candle(f, b);
    if (!c) continue;
    const cx = x1 - ((now - (T0 + (b + 1) * BIN_MS)) / 1000) * g.c2PxPerS - binPx / 2;
    const l = cx - cw / 2;
    ctx.fillStyle = g.col['candle-out'];
    ctx.fillRect(l, y(c.max), cw, y(c.min) - y(c.max));
    ctx.fillStyle = g.col.candle;
    ctx.fillRect(l, y(c.hi), cw, y(c.lo) - y(c.hi));
    const a = c.med - (c.med - c.lo) * 0.35;
    const z = c.med + (c.hi - c.med) * 0.25;
    ctx.fillStyle = g.col['candle-in'];
    ctx.fillRect(l, y(z), cw, y(a) - y(z));
    ctx.fillStyle = g.col.median;
    ctx.fillRect(l, y(c.med) - 0.5, cw, 1);
  }
}

/** Le graphe Packet IAT : une bougie par case de 80 ms (min–max, cœur de la distribution, médiane). */
export function drawPacketIat(ctx: CanvasRenderingContext2D, w: number, h: number, live: number, f: Flow, g: Geo, layer: Layer) {
  const now = edge(live, LAG.packet);
  const ch = h - g.axisH;
  const x0 = g.gutter;
  const x1 = w - g.axisW + g.instGap + g.instW;
  const { step2, div, unit } = scales(f);
  const top = step2 * 7;
  const yb = ch - 0.5;
  const y = (v: number) => yb - (Math.min(v, top * 1.02) / top) * (yb - g.c2Top);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = g.col.well;
  ctx.fillRect(x0, 0, x1 - x0, ch);
  ctx.fillStyle = g.col.grid;
  const ticks: [number, number][] = [];
  for (let k = 0; k <= 7; k++) {
    const yy = y(k * step2);
    ticks.push([k * step2, yy]);
    if (k) ctx.fillRect(x0, Math.round(yy * 2) / 2 - 0.5, x1 - x0, 1);
  }
  vgrid(ctx, g, x0, x1, 0, ch, now, g.c2PxPerS, 5);
  const binPx = (BIN_MS / 1000) * g.c2PxPerS;
  if (sim.smooth) {
    const end = T0 + Math.floor((now - T0) / BIN_MS) * BIN_MS;
    const lw = x1 - x0 + binPx;
    layer.paint(lw, ch, `${end}|${step2}|${f.id}|${g.col.well}`, (c) => candles(c, 0, lw, end, f, g, y));
    layer.put(ctx, x1 - lw - ((now - end) / 1000) * g.c2PxPerS, 0, [x0, 0, x1 - x0, ch]);
  } else {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, 0, x1 - x0, ch);
    ctx.clip();
    candles(ctx, x0, x1, now, f, g, y);
    ctx.restore();
  }
  yAxis(ctx, g, x1, ticks, div, `Packet IAT (${unit})`, w, ch * 0.5);
  timeAxis(ctx, g, ch + g.axisH / 2 + 1, x0, x1, now, g.c2PxPerS, 5);
}

/** Les `seconds` secondes finies à `now` et avant, à partir de la gauche. */
function sparkBars(ctx: CanvasRenderingContext2D, now: number, seconds: number, bw: number, f: Flow, g: Geo, y: (v: number) => number) {
  const yb = g.sparkTop + g.sparkBars;
  const bandY = yb + g.sparkGap;
  const last = secIdx(now) - 1;
  for (let k = 0; k < seconds; k++) {
    const s = last - (seconds - 1 - k);
    const x = k * bw;
    const v = secPeak(f, s);
    if (v !== null) {
      ctx.fillStyle = g.col.bar;
      ctx.fillRect(x, y(v), bw, yb - y(v));
      ctx.fillStyle = g.col['bar-edge'];
      ctx.fillRect(x, y(v), 0.5, yb - y(v));
    }
    const t1 = T0 + (s + 1) * 1000;
    // Une perte, ou aucun paquet (en LIVE : une seconde mesurée sans paquet).
    if (lostIn(f, t1 - 1000, t1) || (v === null && (!f.live || f.live.packetsIn(t1 - 1000, t1) === 0))) {
      ctx.fillStyle = g.col.drop;
      ctx.fillRect(x, bandY, bw, g.sparkBand);
    }
  }
}

/** La bande d'historique d'une ligne : les mêmes secondes que le graphe IAT / Drops, tassées. */
export function drawSpark(ctx: CanvasRenderingContext2D, w: number, h: number, now: number, f: Flow, g: Geo, seconds: number, layer: Layer) {
  ctx.clearRect(0, 0, w, h);
  const mainW = w - g.instGap - g.sparkInst;
  const iw = w - mainW - g.instGap;
  const i0 = mainW + g.instGap;
  const { step1 } = scales(f);
  const top = step1 * 3;
  const yb = g.sparkTop + g.sparkBars;
  const y = (v: number) => yb - Math.min(1, v / (top * 0.87)) * g.sparkBars;
  const bandY = yb + g.sparkGap;
  for (const [x0, ww] of [
    [0, mainW],
    [i0, iw],
  ]) {
    ctx.fillStyle = g.col.well;
    ctx.fillRect(x0, 0, ww, h);
    ctx.fillStyle = g.col.base;
    ctx.fillRect(x0, bandY, ww, g.sparkBand);
  }
  const bw = mainW / seconds;
  if (sim.smooth) {
    const at = edge(now, LAG.second);
    const end = T0 + (secIdx(at) + 1) * 1000;
    const lw = mainW + bw;
    layer.paint(lw, h, `${end}|${Math.floor(now / 250)}|${step1}|${f.id}|${g.col.well}`, (c) => sparkBars(c, end, seconds + 1, bw, f, g, y));
    layer.put(ctx, mainW - lw + ((end - at) / 1000) * bw, 0, [0, 0, mainW, h]);
  } else sparkBars(ctx, now, seconds, bw, f, g, y);
  const cur = secIdx(now) - (sim.buffered ? 1 : 0);
  const v = secPeak(f, cur, now);
  if (v !== null) {
    ctx.fillStyle = g.col.bar;
    ctx.fillRect(i0, y(v), iw, yb - y(v));
  }
  if (lostIn(f, T0 + cur * 1000, now + 1) || cutAt(f, now)) {
    ctx.fillStyle = g.col.drop;
    ctx.fillRect(i0, bandY, iw, g.sparkBand);
  }
}
