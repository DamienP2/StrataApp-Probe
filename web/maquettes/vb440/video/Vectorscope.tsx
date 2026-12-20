// Vectorscope (R10) : Cb en abscisse, Cr en ordonnée, calculés sur la trame source avec la matrice
// Rec. 601, 709 ou 2020. Le cercle vaut |C| = 0,707 (il contient tout le carré CbCr) : la cible
// 100 % du rouge tombe aux trois quarts du rayon, comme sur R10. Cibles 75 % et 100 %, ligne des
// tons chair, graduation tous les 2°, fond teinté ; l'œil masque le graticule. Zoom 2× ou 5× sur
// le quadrant cliqué.
import type { Gamut, Path, Service } from '../demo';
import { K, type Frame } from './frame';
import { SC, blit, dpr, glow, noSignal, put, spread, useScope } from './scope';

export interface VecOpts {
  gamut: Gamut;
  graticule: boolean;
  zoom: 1 | 2 | 5;
  /** Le centre de la vue (en unités de C), quand le zoom est actif. */
  cx: number;
  cy: number;
  gain: number;
}

const C_MAX = Math.SQRT1_2;
const TARGETS: [string, number, number, number, string][] = [
  ['R', 1, 0, 0, '#d8434f'],
  ['Mg', 1, 0, 1, '#c04ad0'],
  ['B', 0, 0, 1, '#4f63e6'],
  ['Cy', 0, 1, 1, '#2bb7c4'],
  ['G', 0, 1, 0, '#2fb563'],
  ['Yl', 1, 1, 0, '#c9b52e'],
];
const cbcr = (g: Gamut, r: number, gg: number, b: number) => {
  const [kr, kb] = K[g];
  const y = kr * r + (1 - kr - kb) * gg + kb * b;
  return [(b - y) / (2 * (1 - kb)), (r - y) / (2 * (1 - kr))];
};

const wheels = new Map<string, ImageData>();
/** Le fond teinté : la teinte de chaque point du plan CbCr, très sombre. */
function wheel(n: number, g: Gamut): ImageData {
  const k = `${n}|${g}`;
  let img = wheels.get(k);
  if (img) return img;
  img = new ImageData(n, n);
  const [kr, kb] = K[g];
  const kg = 1 - kr - kb;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const u = ((x + 0.5) / n) * 2 - 1;
      const v = 1 - ((y + 0.5) / n) * 2;
      const rr = Math.hypot(u, v);
      if (rr > 1) continue;
      const cb = u * C_MAX;
      const cr = v * C_MAX;
      const Y = 0.5;
      const r = Y + 2 * (1 - kr) * cr;
      const b = Y + 2 * (1 - kb) * cb;
      const gg = (Y - kr * r - kb * b) / kg;
      const a = 0.11 * Math.min(1, rr * 1.6);
      const i = (y * n + x) * 4;
      img.data[i] = Math.max(0, Math.min(1, r)) * 255 * a;
      img.data[i + 1] = Math.max(0, Math.min(1, gg)) * 255 * a;
      img.data[i + 2] = Math.max(0, Math.min(1, b)) * 255 * a;
      img.data[i + 3] = 255;
    }
  }
  wheels.set(k, img);
  return img;
}

export function vecGeom(W: number, H: number, compact: boolean) {
  const m = compact ? 4 : 30;
  const R = Math.max(10, Math.min(W, H) / 2 - m);
  return { cx: W / 2, cy: H / 2, R };
}

export function drawVector(ctx: CanvasRenderingContext2D, W: number, H: number, f: Frame | null, o: VecOpts, compact: boolean) {
  ctx.fillStyle = SC.bg;
  ctx.fillRect(0, 0, W, H);
  const { cx, cy, R } = vecGeom(W, H, compact);
  const z = o.zoom;
  const ox = z === 1 ? 0 : o.cx;
  const oy = z === 1 ? 0 : o.cy;
  /** Un point (Cb, Cr) à l'écran. */
  const P = (cb: number, cr: number): [number, number] => [cx + ((cb - ox) / C_MAX) * R * z, cy - ((cr - oy) / C_MAX) * R * z];
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R + (compact ? 2 : 12), 0, Math.PI * 2);
  ctx.clip();
  if (o.graticule) {
    const n = Math.max(32, Math.min(720, Math.round(2 * R * z * dpr())));
    const [x0, y0] = P(-C_MAX, C_MAX);
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.clip();
    blit(ctx, wheel(Math.min(n, 400), o.gamut), x0, y0, 2 * R * z, 2 * R * z);
    ctx.restore();
    // Le cercle et ses graduations (tous les 2°, plus longues tous les 10°)
    const [pcx, pcy] = P(0, 0);
    const RR = R * z;
    ctx.strokeStyle = SC.tick;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let d = 0; d < 360; d += 2) {
      const a = (d * Math.PI) / 180;
      const len = d % 90 === 0 ? 0.06 : d % 10 === 0 ? 0.035 : 0.016;
      const r0 = RR * (1 - len);
      ctx.moveTo(pcx + Math.cos(a) * r0, pcy - Math.sin(a) * r0);
      ctx.lineTo(pcx + Math.cos(a) * RR, pcy - Math.sin(a) * RR);
    }
    ctx.stroke();
    ctx.strokeStyle = SC.grid;
    ctx.beginPath();
    ctx.moveTo(pcx - RR * 0.04, pcy);
    ctx.lineTo(pcx + RR * 0.04, pcy);
    ctx.moveTo(pcx, pcy - RR * 0.04);
    ctx.lineTo(pcx, pcy + RR * 0.04);
    ctx.stroke();
    // La ligne des tons chair (123°)
    const sa = (123 * Math.PI) / 180;
    ctx.strokeStyle = 'rgba(190,196,214,0.55)';
    ctx.beginPath();
    ctx.moveTo(pcx + Math.cos(sa) * RR * 0.375, pcy - Math.sin(sa) * RR * 0.375);
    ctx.lineTo(pcx + Math.cos(sa) * RR * 0.75, pcy - Math.sin(sa) * RR * 0.75);
    ctx.stroke();
    // Les cibles : 75 % (sans nom) et 100 % (nommée)
    const box = Math.max(4, R * (compact ? 0.05 : 0.036));
    ctx.font = `500 ${compact ? 8 : 11.5}px ${SC.font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    for (const [name, r, g, b, col] of TARGETS) {
      for (const amp of [0.75, 1]) {
        const [u, v] = cbcr(o.gamut, r * amp, g * amp, b * amp);
        const [x, y] = P(u, v);
        ctx.strokeStyle = col;
        ctx.lineWidth = compact ? 1 : 1.4;
        ctx.strokeRect(Math.round(x - box / 2) + 0.5, Math.round(y - box / 2) + 0.5, Math.round(box), Math.round(box));
        if (amp === 1 && !compact) {
          ctx.fillStyle = SC.label;
          ctx.fillText(name, x, y - box * 1.15);
        }
      }
    }
  }
  if (!f || f.cut) {
    ctx.restore();
    noSignal(ctx, cx - R, cy - R, 2 * R, 2 * R, compact);
    return;
  }
  // Trace
  const n = Math.max(32, Math.min(800, Math.round(2 * R * dpr())));
  const cnt = new Float32Array(n * n);
  const [kr, kb] = K[o.gamut];
  const kg = 1 - kr - kb;
  const p = f.px;
  const sc = (z / C_MAX) * (n / 2);
  for (let i = 0; i < p.length; i += 4) {
    const r = p[i];
    const g = p[i + 1];
    const b = p[i + 2];
    const y = kr * r + kg * g + kb * b;
    const u = (b - y) / (2 * (1 - kb));
    const v = (r - y) / (2 * (1 - kr));
    const x = Math.round(n / 2 + (u - ox) * sc);
    const yy = Math.round(n / 2 - (v - oy) * sc);
    if (x < 0 || yy < 0 || x >= n || yy >= n) continue;
    cnt[yy * n + x]++;
  }
  const img = new ImageData(n, n);
  const g = 0.05 * o.gain * (768 / f.w) * (768 / f.w);
  const sp = spread(cnt, n, n);
  for (let i = 0; i < sp.length; i++) if (sp[i]) put(img.data, i * 4, glow(sp[i], g), SC.trace);
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.clip();
  blit(ctx, img, cx - R, cy - R, 2 * R, 2 * R);
  ctx.restore();
  if (z > 1 && !compact) {
    ctx.fillStyle = SC.labelStrong;
    ctx.font = `600 11px ${SC.font}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(`${z}×`, 12, 10);
  }
}

export function VectorCanvas({ svc, path, o, compact = false, res = 768, onPick }: { svc: Service; path: Path; o: VecOpts; compact?: boolean; res?: number; onPick?: (cx: number, cy: number) => void }) {
  const ref = useScope(svc, path, res, JSON.stringify(o) + compact, (ctx, w, h, f) => drawVector(ctx, w, h, f, o, compact));
  return (
    <canvas
      ref={ref}
      className={`vbv-cv${onPick ? ' zoomable' : ''}`}
      role="img"
      aria-label="Vectorscope"
      onClick={
        onPick
          ? (e) => {
              const r = e.currentTarget.getBoundingClientRect();
              const { cx, cy, R } = vecGeom(r.width, r.height, compact);
              const dx = e.clientX - r.left - cx;
              const dy = e.clientY - r.top - cy;
              // Le quadrant cliqué, dans la vue en cours ; près du centre : retour au centre.
              if (Math.hypot(dx, dy) < R * 0.2) return onPick(0, 0);
              const z = o.zoom === 1 ? 1 : o.zoom;
              const u = (o.zoom === 1 ? 0 : o.cx) + (dx / (R * z)) * C_MAX;
              const v = (o.zoom === 1 ? 0 : o.cy) - (dy / (R * z)) * C_MAX;
              onPick(Math.sign(u) * C_MAX * 0.5, Math.sign(v) * C_MAX * 0.5);
            }
          : undefined
      }
    />
  );
}
