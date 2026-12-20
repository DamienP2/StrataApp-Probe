// Diamond (R09, R16) : le contrôle de gamut R'G'B'. Losange du haut : B − G en abscisse, B + G
// en hauteur ; losange du bas : R − G et R + G. Un signal dans le gamut reste dans les deux
// losanges ; les pointillés marquent 75 %.
import type { Path, Service } from '../demo';
import type { Frame } from './frame';
import { SC, blit, dpr, glow, noSignal, put, spread, useScope } from './scope';

export interface DiaOpts {
  graticule: boolean;
  gain: number;
}

export function drawDiamond(ctx: CanvasRenderingContext2D, W: number, H: number, f: Frame | null, o: DiaOpts, compact: boolean) {
  ctx.fillStyle = SC.bg;
  ctx.fillRect(0, 0, W, H);
  const m = compact ? 6 : 34;
  // Chaque losange : demi-largeur a, hauteur 2b, avec b = a / 2 (deux fois plus large que haut)
  const a = Math.max(8, Math.min((W - 2 * m) / 2, (H - 2 * m) / 2));
  const b = a / 2;
  const cx = W / 2;
  const cy = H / 2;
  /** (d, s) : d = différence (−1 à 1), s = somme (0 à 2) ; haut = losange du haut. */
  const P = (d: number, s: number, up: boolean): [number, number] => [cx + d * a, up ? cy - s * b : cy + s * b];
  const dia = (k: number, up: boolean) => {
    ctx.beginPath();
    const pts: [number, number][] = [
      [0, 0],
      [-k, k],
      [0, 2 * k],
      [k, k],
    ];
    pts.forEach(([d, s], i) => {
      const [x, y] = P(d, s, up);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    });
    ctx.closePath();
    ctx.stroke();
  };
  if (o.graticule) {
    ctx.lineWidth = 1;
    ctx.strokeStyle = SC.gridStrong;
    dia(1, true);
    dia(1, false);
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = SC.grid;
    dia(0.75, true);
    dia(0.75, false);
    ctx.beginPath();
    ctx.moveTo(cx - a, cy);
    ctx.lineTo(cx + a, cy);
    ctx.stroke();
    ctx.setLineDash([]);
    if (!compact) {
      ctx.fillStyle = SC.label;
      ctx.font = `500 11px ${SC.font}`;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      ctx.fillText('G', cx - a - 8, cy - b);
      ctx.fillText('G', cx - a - 8, cy + b);
      ctx.textAlign = 'left';
      ctx.fillText('B', cx + a + 8, cy - b);
      ctx.fillText('R', cx + a + 8, cy + b);
      ctx.textAlign = 'center';
      ctx.fillText('W', cx, cy - 2 * b - 12);
      ctx.fillText('W', cx, cy + 2 * b + 12);
    }
  }
  if (!f || f.cut) {
    noSignal(ctx, 0, 0, W, H, compact);
    return;
  }
  const nw = Math.max(32, Math.min(900, Math.round(2 * a * dpr())));
  const nh = Math.max(32, Math.min(900, Math.round(4 * b * dpr())));
  const cnt = new Float32Array(nw * nh);
  const p = f.px;
  const hx = nw / 2;
  const hy = nh / 2;
  for (let i = 0; i < p.length; i += 4) {
    const r = p[i];
    const g = p[i + 1];
    const bl = p[i + 2];
    const x1 = Math.round(hx + (bl - g) * hx);
    const y1 = Math.round(hy - ((bl + g) / 2) * hy);
    if (x1 >= 0 && x1 < nw && y1 >= 0 && y1 < nh) cnt[y1 * nw + x1]++;
    const x2 = Math.round(hx + (r - g) * hx);
    const y2 = Math.round(hy + ((r + g) / 2) * hy);
    if (x2 >= 0 && x2 < nw && y2 >= 0 && y2 < nh) cnt[y2 * nw + x2]++;
  }
  const img = new ImageData(nw, nh);
  const gg = 0.06 * o.gain * (768 / f.w) * (768 / f.w);
  const sp = spread(cnt, nw, nh);
  for (let i = 0; i < sp.length; i++) if (sp[i]) put(img.data, i * 4, glow(sp[i], gg), SC.trace);
  blit(ctx, img, cx - a, cy - 2 * b, 2 * a, 4 * b);
}

export function DiamondCanvas({ svc, path, o, compact = false, res = 768 }: { svc: Service; path: Path; o: DiaOpts; compact?: boolean; res?: number }) {
  const ref = useScope(svc, path, res, JSON.stringify(o) + compact, (ctx, w, h, f) => drawDiamond(ctx, w, h, f, o, compact));
  return <canvas ref={ref} className="vbv-cv" role="img" aria-label="Diamond" />;
}
