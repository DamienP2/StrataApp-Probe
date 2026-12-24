// Room (R17, R18) : la pièce vue de dessus, une enceinte à chaque sommet (L C R en haut, côtés,
// arrières), les anneaux 0 / −12 / −30, le niveau de chaque canal en polygone (RMS ou crête
// échantillon ; la crête tenue en gris derrière), le vecteur d'équilibre, et sur chaque arête la
// corrélation de la paire voisine (un trait centré : court et vert en phase, long et jaune quand
// la paire s'élargit, rouge en opposition). En haut, Wide / Narrow / Wide : la largeur L / R.
// Pour une paire : goniomètre (M / S) et corrélation. Le PCM est celui des mesures.
import type { MouseEvent } from 'react';
import { openContextMenu } from '@strata/ui';
import type { Service } from '../demo';
import { T0, useCanvas } from '../sim';
import { sessionOf, synth, type Group } from './demo-audio';
import { livePcm } from '../live/pcm';
import { alpha, pal } from './paint';

export type RoomMode = 'rms' | 'peak';
/** null : la pièce ; sinon une paire (indices dans le groupe) pour le goniomètre. */
export type RoomView = [number, number] | null;

/** La place d'un niveau (dB) entre le centre (0) et le bord (1) : anneaux 0, −12, −30 relevés sur R17. */
function rr(db: number): number {
  if (!(db > -60)) return 0;
  if (db >= 0) return 1;
  if (db >= -12) return 0.73 + (0.27 * (db + 12)) / 12;
  if (db >= -30) return 0.48 + (0.25 * (db + 30)) / 18;
  return (0.48 * (db + 60)) / 30;
}

// La pièce dans une boîte de 440 × 520 (R18) : sommets = enceintes.
const BOX = { w: 440, h: 520 };
const C = { x: 220, y: 246 };
const SPK: Record<string, [number, number]> = {
  L: [62, 80],
  C: [220, 80],
  R: [378, 80],
  Rs: [378, 400],
  Rrs: [306, 466],
  Lrs: [134, 466],
  Ls: [62, 400],
};
const SPK51: Record<string, [number, number]> = { L: [62, 80], C: [220, 80], R: [378, 80], Rs: [342, 452], Ls: [98, 452] };

export function Room({ svc, g, gi, mode, view }: { svc: Service; g: Group; gi: number; mode: RoomMode; view: RoomView }) {
  const ref = useCanvas((ctx, w, h, now, el) => {
    const p = pal(el);
    ctx.clearRect(0, 0, w, h);
    const s = sessionOf(svc);
    const k = Math.min(w / BOX.w, h / BOX.h);
    ctx.save();
    ctx.translate((w - BOX.w * k) / 2, (h - BOX.h * k) / 2);
    ctx.scale(k, k);
    if (view) drawGonio(ctx, p, svc, g, gi, view, now, s);
    else drawRoom(ctx, p, g, gi, mode, now, s);
    ctx.restore();
  });
  return <canvas ref={ref} className="au-room-c" role="img" aria-label={view ? 'Goniometer' : `Room ${g.name}`} />;
}

type P = ReturnType<typeof pal>;
type S = ReturnType<typeof sessionOf>;

function drawRoom(ctx: CanvasRenderingContext2D, p: P, g: Group, gi: number, mode: RoomMode, now: number, s: S) {
  const is71 = g.names.length >= 8;
  const geo = is71 ? SPK : SPK51;
  const ring = is71 ? ['L', 'C', 'R', 'Rs', 'Rrs', 'Lrs', 'Ls'] : ['L', 'C', 'R', 'Rs', 'Ls'];
  // Le contour de la pièce, chanfreiné en bas (R17) ; les anneaux en sont des copies réduites.
  const outline: [number, number][] = is71 ? ring.map((n) => geo[n]) : [geo.L, geo.R, [378, 400], geo.Rs, geo.Ls, [62, 400]];
  const at = (q: [number, number], r: number): [number, number] => [C.x + (q[0] - C.x) * r, C.y + (q[1] - C.y) * r];
  const poly = (pts: [number, number][]) => {
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
  };
  ctx.lineWidth = 1;
  for (const [r, lab] of [
    [1, '0'],
    [rr(-12), '-12'],
    [rr(-30), '-30'],
  ] as [number, string][]) {
    poly(outline.map((q) => at(q, r)));
    ctx.strokeStyle = r === 1 ? p.line2 : p.line;
    ctx.stroke();
    ctx.fillStyle = p.t3;
    ctx.font = '400 10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(lab, C.x + 12, at(geo.C, r)[1] + 3);
  }
  ctx.strokeStyle = alpha(p.t3, 0.18);
  for (const n of ring) {
    ctx.beginPath();
    ctx.moveTo(C.x, C.y);
    ctx.lineTo(...geo[n]);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(C.x, at(geo.C, 1)[1]);
  ctx.lineTo(C.x, C.y);
  ctx.stroke();
  // Les noms des enceintes.
  ctx.fillStyle = p.t2;
  ctx.font = '400 15px Inter, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  const label = (n: string) => (is71 && (n === 'Ls' || n === 'Rs') ? n.replace('s', 'ss') : n);
  for (const n of ring) {
    const [x, y] = geo[n];
    const top = y < C.y;
    ctx.textAlign = top ? 'center' : x < C.x ? 'right' : 'left';
    if (top) ctx.fillText(label(n), n === 'L' ? x - 14 : n === 'R' ? x + 14 : x, y - 22);
    else if (n.endsWith('rs') || !is71) {
      ctx.textAlign = 'center';
      ctx.fillText(label(n), x + (x < C.x ? -8 : 8), y + 22);
    } else ctx.fillText(label(n), x + (x < C.x ? -10 : 10), y + 18);
  }
  // Les niveaux : la crête tenue (gris), puis la mesure (vert).
  const lv = ring.map((n) => s.level(g.first + g.names.indexOf(n), now));
  const val = lv.map((m) => (mode === 'rms' ? m.rms : m.peak));
  poly(ring.map((n, i) => at(geo[n], rr(lv[i].hold))));
  ctx.fillStyle = alpha(p.t3, 0.16);
  ctx.fill();
  ctx.strokeStyle = alpha(p.t3, 0.55);
  ctx.lineWidth = 1.5;
  ctx.stroke();
  poly(ring.map((n, i) => at(geo[n], rr(val[i]))));
  ctx.fillStyle = alpha(p.ok, 0.42);
  ctx.fill();
  ctx.strokeStyle = p.ok;
  ctx.lineWidth = 1.6;
  ctx.stroke();
  // Le vecteur d'équilibre : la somme des directions pondérées par le niveau.
  let vx = 0;
  let vy = 0;
  let sw = 0;
  ring.forEach((n, i) => {
    const a = val[i] > -60 ? 10 ** (val[i] / 20) : 0;
    const [x, y] = geo[n];
    const d = Math.hypot(x - C.x, y - C.y);
    vx += ((x - C.x) / d) * a;
    vy += ((y - C.y) / d) * a;
    sw += a;
  });
  if (sw > 0) {
    const ex = C.x + (vx / sw) * 120;
    const ey = C.y + (vy / sw) * 120;
    ctx.strokeStyle = p.t1;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(C.x, C.y);
    ctx.lineTo(ex, ey);
    ctx.stroke();
    ctx.fillStyle = p.t1;
    ctx.beginPath();
    ctx.arc(ex, ey, 2.4, 0, Math.PI * 2);
    ctx.fill();
  }
  // Corrélation de chaque paire voisine, sur son arête.
  const corrTone = (c: number) => (c < 0 ? p.err : c < 0.3 ? p.warn : p.ok);
  const seg = (a: [number, number], b: [number, number], c: number | null, off: number) => {
    const mx = (a[0] + b[0]) / 2;
    const my = (a[1] + b[1]) / 2;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const ux = (b[0] - a[0]) / len;
    const uy = (b[1] - a[1]) / len;
    const nx = -uy * off;
    const ny = ux * off;
    const half = c === null ? 0 : Math.max(5, (((1 - c) / 2) * len * 0.8) / 2);
    ctx.lineWidth = 2;
    ctx.strokeStyle = c === null ? alpha(p.t3, 0.4) : corrTone(c);
    const x0 = mx + nx - ux * half;
    const y0 = my + ny - uy * half;
    const x1 = mx + nx + ux * half;
    const y1 = my + ny + uy * half;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    for (const [x, y] of [
      [x0, y0],
      [x1, y1],
    ]) {
      ctx.moveTo(x - uy * 5, y + ux * 5);
      ctx.lineTo(x + uy * 5, y - ux * 5);
    }
    ctx.stroke();
  };
  g.pairs.forEach(([i, j], k) => {
    const a = g.names[i];
    const b = g.names[j];
    const c = s.correlation(gi, k, now);
    if ((a === 'L' && b === 'R') || (a === 'R' && b === 'L')) {
      // Wide / Narrow / Wide au-dessus de la pièce.
      const y = 30;
      ctx.strokeStyle = p.line2;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(62, y);
      ctx.lineTo(378, y);
      for (const x of [62, 160, 280, 378]) {
        ctx.moveTo(x, y - 5);
        ctx.lineTo(x, y + 5);
      }
      ctx.stroke();
      ctx.fillStyle = p.t3;
      ctx.font = '400 11px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Wide', 111, y - 13);
      ctx.fillText('Narrow', 220, y - 15);
      ctx.fillText('Wide', 329, y - 13);
      seg([62, y], [378, y], c, 0);
      return;
    }
    seg(geo[a], geo[b], c, a === 'L' || a === 'C' ? -12 : 0);
  });
}

function drawGonio(ctx: CanvasRenderingContext2D, p: P, svc: Service, g: Group, gi: number, pair: [number, number], now: number, s: S) {
  const cx = 220;
  const cy = 230;
  const R = 175;
  ctx.strokeStyle = p.line;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.moveTo(cx - R, cy);
  ctx.lineTo(cx + R, cy);
  ctx.moveTo(cx, cy - R);
  ctx.lineTo(cx, cy + R);
  const d = R * Math.SQRT1_2;
  ctx.moveTo(cx - d, cy - d);
  ctx.lineTo(cx + d, cy + d);
  ctx.moveTo(cx + d, cy - d);
  ctx.lineTo(cx - d, cy + d);
  ctx.stroke();
  ctx.fillStyle = p.t2;
  ctx.font = '400 15px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(g.names[pair[0]], cx - d - 12, cy - d - 12);
  ctx.fillText(g.names[pair[1]], cx + d + 12, cy - d - 12);
  ctx.fillStyle = p.t3;
  ctx.font = '400 11px Inter, system-ui, sans-serif';
  ctx.fillText('M', cx, cy - R - 12);
  ctx.fillText('S', cx + R + 12, cy);
  // Les 40 dernières ms de la paire (le même PCM que les mesures).
  const n = 1920;
  const n0 = Math.floor((now - T0) * 48) - n;
  const [ca, cb] = [g.first + pair[0], g.first + pair[1]];
  // Une source réelle : son vrai son, lu tant qu'elle donne des niveaux.
  const heard = !svc.live || Number.isFinite(s.level(ca, now).peak) || Number.isFinite(s.level(cb, now).peak);
  const [a, b] = (svc.live ? heard && livePcm(svc.id.replace(/^live:/, ''), ca, cb, n) : [synth(svc, ca, n0, n), synth(svc, cb, n0, n)]) || [new Float32Array(n), new Float32Array(n)];
  let pk = 1e-6;
  for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(a[i]), Math.abs(b[i]));
  const gain = (R * 0.92) / Math.max(pk * 1.41, 0.02);
  ctx.fillStyle = alpha(p.ok, 0.55);
  for (let i = 0; i < n; i++) {
    const m = (a[i] + b[i]) * Math.SQRT1_2;
    const sd = (b[i] - a[i]) * Math.SQRT1_2;
    ctx.fillRect(cx + sd * gain - 0.8, cy - m * gain - 0.8, 1.6, 1.6);
  }
  // La corrélation : −1 à +1.
  const k = g.pairs.findIndex(([i, j]) => (i === pair[0] && j === pair[1]) || (i === pair[1] && j === pair[0]));
  let c: number | null = null;
  if (k >= 0) c = s.correlation(gi, k, now);
  else {
    let xy = 0;
    let xx = 0;
    let yy = 0;
    for (let i = 0; i < n; i++) {
      xy += a[i] * b[i];
      xx += a[i] * a[i];
      yy += b[i] * b[i];
    }
    c = xx > 1e-9 && yy > 1e-9 ? xy / Math.sqrt(xx * yy) : null;
  }
  const y = 455;
  const x0 = 70;
  const x1 = 370;
  ctx.fillStyle = p.line;
  ctx.fillRect(x0, y - 3, x1 - x0, 6);
  ctx.fillStyle = p.t3;
  ctx.font = '400 11px Inter, system-ui, sans-serif';
  for (const [v, t] of [
    [-1, '-1'],
    [0, '0'],
    [1, '+1'],
  ] as [number, string][]) {
    const x = x0 + ((v + 1) / 2) * (x1 - x0);
    ctx.fillRect(x - 0.5, y - 8, 1, 16);
    ctx.fillText(t, x, y + 20);
  }
  if (c !== null) {
    const x = x0 + ((c + 1) / 2) * (x1 - x0);
    ctx.fillStyle = c < 0 ? p.err : c < 0.3 ? p.warn : p.ok;
    ctx.fillRect(Math.min(x, x0 + (x1 - x0) / 2), y - 3, Math.abs(x - (x0 + (x1 - x0) / 2)), 6);
    ctx.fillRect(x - 2, y - 9, 4, 18);
  }
}

/** Le titre de Room : la pièce ou une paire (goniomètre) ; dessous, RMS ou crête et PHASE. */
export function RoomHead({ g, mode, view, setMode, setView }: { g: Group; mode: RoomMode; view: RoomView; setMode: (m: RoomMode) => void; setView: (v: RoomView) => void }) {
  const at = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return { clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget };
  };
  const pairs: [number, number][] = [];
  const ix = (n: string) => g.names.indexOf(n);
  for (const [a, b] of [
    ['L', 'R'],
    ['Ls', 'Rs'],
    ['Lrs', 'Rrs'],
  ])
    if (ix(a) >= 0 && ix(b) >= 0) pairs.push([ix(a), ix(b)]);
  const title = view ? `${g.names[view[0]]} ${g.names[view[1]]}` : g.names.length > 2 ? `Room ${g.name}` : 'Stereo';
  return (
    <div className="au-room-head">
      <button
        type="button"
        className="au-room-t"
        aria-haspopup="menu"
        onClick={(e) =>
          openContextMenu(at(e), [
            ...(g.names.length > 2 ? [{ label: `Room ${g.name}`, side: !view ? '✓' : undefined, onClick: () => setView(null) }] : []),
            ...pairs.map((pr) => ({ label: `${g.names[pr[0]]} ${g.names[pr[1]]}`, side: view && view[0] === pr[0] && view[1] === pr[1] ? '✓' : undefined, onClick: () => setView(pr) })),
          ])
        }
      >
        {title}
      </button>
      <button
        type="button"
        className="au-room-m"
        aria-haspopup="menu"
        disabled={!!view}
        onClick={(e) =>
          openContextMenu(at(e), [
            { label: 'RMS & PHASE', side: mode === 'rms' ? '✓' : undefined, onClick: () => setMode('rms') },
            { label: 'S.Peak & PHASE', side: mode === 'peak' ? '✓' : undefined, onClick: () => setMode('peak') },
          ])
        }
      >
        {view ? 'PHASE' : mode === 'rms' ? 'RMS & PHASE' : 'S.Peak & PHASE'}
      </button>
    </div>
  );
}
