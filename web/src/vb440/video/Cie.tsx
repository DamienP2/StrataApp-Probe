// CIE Chromaticity (R11) : le diagramme CIE 1931 xy 2°, le lieu spectral, les triangles Rec. 709,
// DCI-P3 et Rec. 2020 (celui du flux en clair, nommé), le point blanc D65, et le nuage des
// chromaticités de la trame : chaque pixel linéarisé selon sa courbe (PQ, HLG, S-Log3, SDR),
// passé en XYZ avec les primaires du flux, coloré de sa propre teinte.
import type { Gamut, Path, Service, Transfer } from '../demo';
import { GAMUT_LABEL } from '../demo';
import { D65, PRIM, XYZ_TO_SRGB, lutAt, nitsLut, rgbToXyz, type Frame, type Primaries } from './frame';
import { SC, blit, dpr, glow, noSignal, useScope } from './scope';

export interface CieOpts {
  gamut: Gamut;
  transfer: Transfer;
  graticule: boolean;
  gain: number;
}

/** Le lieu spectral, 380 à 700 nm (CIE 1931 2°). */
const LOCUS: [number, number][] = [
  [0.1741, 0.005], [0.174, 0.005], [0.1738, 0.0049], [0.1736, 0.0049], [0.1733, 0.0048], [0.173, 0.0048], [0.1726, 0.0048], [0.1721, 0.0048],
  [0.1714, 0.0051], [0.1703, 0.0058], [0.1689, 0.0069], [0.1669, 0.0086], [0.1644, 0.0109], [0.1611, 0.0138], [0.1566, 0.0177], [0.151, 0.0227],
  [0.144, 0.0297], [0.1355, 0.0399], [0.1241, 0.0578], [0.1096, 0.0868], [0.0913, 0.1327], [0.0687, 0.2007], [0.0454, 0.295], [0.0235, 0.4127],
  [0.0082, 0.5384], [0.0039, 0.6548], [0.0139, 0.7502], [0.0389, 0.812], [0.0743, 0.8338], [0.1142, 0.8262], [0.1547, 0.8059], [0.1929, 0.7816],
  [0.2296, 0.7543], [0.2658, 0.7243], [0.3016, 0.6923], [0.3373, 0.6589], [0.3731, 0.6245], [0.4087, 0.5896], [0.4441, 0.5547], [0.4788, 0.5202],
  [0.5125, 0.4866], [0.5448, 0.4544], [0.5752, 0.4242], [0.6029, 0.3965], [0.627, 0.3725], [0.6482, 0.3514], [0.6658, 0.334], [0.6801, 0.3197],
  [0.6915, 0.3083], [0.7006, 0.2993], [0.7079, 0.292], [0.714, 0.2859], [0.719, 0.2809], [0.723, 0.277], [0.726, 0.274], [0.7283, 0.2717],
  [0.73, 0.27], [0.7311, 0.2689], [0.732, 0.268], [0.7334, 0.2666], [0.7344, 0.2656], [0.7347, 0.2653],
];

const TRI: { id: '601' | '709' | 'p3' | '2020'; label: string }[] = [
  { id: '709', label: 'Rec. 709' },
  { id: 'p3', label: 'P3' },
  { id: '2020', label: 'Rec. 2020' },
];

export function cieGeom(W: number, H: number, compact: boolean) {
  const L = compact ? 18 : 44;
  const R = compact ? 4 : 14;
  const T = compact ? 6 : 34;
  const B = compact ? 14 : 34;
  // x et y de 0 à 0,9 : même échelle sur les deux axes
  const s = Math.max(10, Math.min((W - L - R) / 0.9, (H - T - B) / 0.9));
  const ox = L + (W - L - R - 0.9 * s) / 2;
  const oy = T + 0.9 * s + (H - T - B - 0.9 * s) / 2;
  return { s, ox, oy, X: (x: number) => ox + x * s, Y: (y: number) => oy - y * s };
}

export function drawCie(ctx: CanvasRenderingContext2D, W: number, H: number, f: Frame | null, o: CieOpts, compact: boolean) {
  ctx.fillStyle = SC.bg;
  ctx.fillRect(0, 0, W, H);
  const { s, X, Y } = cieGeom(W, H, compact);
  // Grille 0,1
  ctx.lineWidth = 1;
  ctx.strokeStyle = SC.grid;
  ctx.font = `400 ${compact ? 7.5 : 11}px ${SC.font}`;
  ctx.fillStyle = SC.label;
  ctx.beginPath();
  for (let k = 0; k <= 9; k++) {
    const x = Math.round(X(k / 10)) + 0.5;
    ctx.moveTo(x, Y(0));
    ctx.lineTo(x, Y(0.9));
  }
  for (let k = 0; k <= 9; k++) {
    const y = Math.round(Y(k / 10)) + 0.5;
    ctx.moveTo(X(0), y);
    ctx.lineTo(X(0.9), y);
  }
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let k = 1; k <= 9; k += compact ? 2 : 1) ctx.fillText((k / 10).toFixed(1), X(k / 10), Y(0) + (compact ? 3 : 8));
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let k = 1; k <= 9; k += compact ? 2 : 1) ctx.fillText((k / 10).toFixed(1), X(0) - (compact ? 3 : 8), Y(k / 10));
  if (!compact) {
    ctx.font = `400 11px ${SC.font}`;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillText('CIE 1931 xy 2°', X(0), 20);
    ctx.textAlign = 'right';
    ctx.fillText(`clipped to ${GAMUT_LABEL[o.gamut]}`, X(0.9), 20);
  }
  // Lieu spectral et droite des pourpres
  ctx.strokeStyle = 'rgba(190,196,214,0.55)';
  ctx.lineWidth = compact ? 1 : 1.2;
  ctx.beginPath();
  LOCUS.forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y))));
  ctx.closePath();
  ctx.stroke();

  if (f && !f.cut) {
    // Nuage : (x, y) de chaque pixel, la couleur moyenne des pixels de chaque case
    const n = Math.max(32, Math.min(900, Math.round(s * dpr())));
    const acc = new Float32Array(n * n * 4);
    const M = rgbToXyz(PRIM[o.gamut]);
    const lut = nitsLut(o.transfer);
    const p = f.px;
    const A = XYZ_TO_SRGB;
    for (let i = 0; i < p.length; i += 4) {
      const r = lutAt(lut, p[i]);
      const g = lutAt(lut, p[i + 1]);
      const b = lutAt(lut, p[i + 2]);
      const XX = M[0] * r + M[1] * g + M[2] * b;
      const YY = M[3] * r + M[4] * g + M[5] * b;
      const ZZ = M[6] * r + M[7] * g + M[8] * b;
      const sum = XX + YY + ZZ;
      if (sum < 0.02) continue;
      const x = XX / sum;
      const y = YY / sum;
      const bx = Math.round((x / 0.9) * (n - 1));
      const by = Math.round((1 - y / 0.9) * (n - 1));
      if (bx < 0 || by < 0 || bx >= n || by >= n) continue;
      // La teinte affichée de la chromaticité (sRGB, normalisée)
      const zx = x / y;
      const zz = (1 - x - y) / y;
      let sr = A[0] * zx + A[1] + A[2] * zz;
      let sg = A[3] * zx + A[4] + A[5] * zz;
      let sb = A[6] * zx + A[7] + A[8] * zz;
      const mn = Math.min(sr, sg, sb);
      if (mn < 0) {
        sr -= mn;
        sg -= mn;
        sb -= mn;
      }
      const mx = Math.max(sr, sg, sb) || 1;
      const k = (by * n + bx) * 4;
      acc[k] += Math.sqrt(sr / mx);
      acc[k + 1] += Math.sqrt(sg / mx);
      acc[k + 2] += Math.sqrt(sb / mx);
      acc[k + 3]++;
    }
    const img = new ImageData(n, n);
    const d = img.data;
    const gg = 0.5 * o.gain * (768 / f.w) * (768 / f.w);
    for (let i = 0; i < n * n; i++) {
      const c = acc[i * 4 + 3];
      if (!c) continue;
      const a = glow(c, gg);
      d[i * 4] = (acc[i * 4] / c) * 255 * a;
      d[i * 4 + 1] = (acc[i * 4 + 1] / c) * 255 * a;
      d[i * 4 + 2] = (acc[i * 4 + 2] / c) * 255 * a;
      d[i * 4 + 3] = 255;
    }
    blit(ctx, img, X(0), Y(0.9), 0.9 * s, 0.9 * s);
  }

  if (o.graticule) {
    const tri = (p: Primaries, strong: boolean) => {
      ctx.strokeStyle = strong ? 'rgba(232,236,246,0.9)' : 'rgba(170,178,200,0.38)';
      ctx.lineWidth = strong ? (compact ? 1 : 1.4) : 1;
      ctx.beginPath();
      ctx.moveTo(X(p.r[0]), Y(p.r[1]));
      ctx.lineTo(X(p.g[0]), Y(p.g[1]));
      ctx.lineTo(X(p.b[0]), Y(p.b[1]));
      ctx.closePath();
      ctx.stroke();
    };
    const list = o.gamut === '601' ? [{ id: '601' as const, label: 'Rec. 601' }, ...TRI] : TRI;
    for (const t of list) if (t.id !== o.gamut) tri(PRIM[t.id], false);
    tri(PRIM[o.gamut], true);
    if (!compact) {
      ctx.font = `500 12px ${SC.font}`;
      ctx.textBaseline = 'bottom';
      ctx.textAlign = 'left';
      for (const t of list) {
        const p = PRIM[t.id];
        const strong = t.id === o.gamut;
        ctx.fillStyle = strong ? SC.labelStrong : SC.label;
        // Rec. 2020 au-dessus de son vert (R11) ; les autres, plus petits, au-dessus du leur
        ctx.font = `500 ${strong ? 12 : 10.5}px ${SC.font}`;
        if (t.id === '2020') {
          ctx.textAlign = 'left';
          ctx.fillText(t.label, X(p.g[0]) - 6, Y(p.g[1]) - 4);
        } else {
          ctx.textAlign = 'center';
          ctx.fillText(t.label, X(p.g[0]), Y(p.g[1]) - 3);
        }
      }
    }
    // D65
    ctx.strokeStyle = SC.labelStrong;
    ctx.beginPath();
    ctx.arc(X(D65[0]), Y(D65[1]), compact ? 2 : 3.5, 0, Math.PI * 2);
    ctx.stroke();
  }
  if (!f || f.cut) noSignal(ctx, X(0), Y(0.9), 0.9 * s, 0.9 * s, compact);
}

export function CieCanvas({ svc, path, o, compact = false, res = 768 }: { svc: Service; path: Path; o: CieOpts; compact?: boolean; res?: number }) {
  const ref = useScope(svc, path, res, JSON.stringify(o) + compact, (ctx, w, h, f) => drawCie(ctx, w, h, f, o, compact));
  return <canvas ref={ref} className="vbv-cv" role="img" aria-label="CIE Chromaticity" />;
}
