// Waveform (R09) : la forme d'onde calculée sur la trame source (frame.ts), colonne par colonne.
// Échelle verticale des codes 10 bits 0 à 1023 (−7,3 à 109,5 IRE, comme R09), graduée en IRE,
// en valeurs de code ou en nits selon la courbe de transfert ; Y, CbCr, YCbCr ou RGB en parade ;
// hors plage (au-dessus de 940 ou au-dessous de 64) en ambre ; une ligne seule au choix.
import type { Gamut, Path, Service, Transfer } from '../demo';
import { K, cCode, nitsToCode, yCode, type Frame } from './frame';
import { SC, blit, dpr, glow, noSignal, put, spread, useScope, type RGB } from './scope';

export type WfScale = 'ire' | 'value' | 'nits';
export type WfMode = 'y' | 'cbcr' | 'ycbcr' | 'rgb';
export interface WfOpts {
  /** La largeur de l'image (1920 sans). */
  width?: number;
  scale: WfScale;
  mode: WfMode;
  gamut: Gamut;
  transfer: Transfer;
  /** Intensité de la trace (0,25 à 4). */
  gain: number;
  /** Une ligne seule (1 à la hauteur de l'image), ou toutes. */
  line: number | null;
}

const SECTIONS: Record<WfMode, { name: string; col: RGB; chroma: boolean }[]> = {
  y: [{ name: 'Y', col: SC.trace, chroma: false }],
  cbcr: [
    { name: 'Cb', col: SC.cb, chroma: true },
    { name: 'Cr', col: SC.cr, chroma: true },
  ],
  ycbcr: [
    { name: 'Y', col: SC.trace, chroma: false },
    { name: 'Cb', col: SC.cb, chroma: true },
    { name: 'Cr', col: SC.cr, chroma: true },
  ],
  rgb: [
    { name: 'R', col: SC.r, chroma: false },
    { name: 'G', col: SC.g, chroma: false },
    { name: 'B', col: SC.b, chroma: false },
  ],
};

const NITS: Record<Transfer, number[]> = {
  pq: [0, 1, 10, 100, 203, 400, 1000, 2000, 4000, 10000],
  hlg: [0, 1, 10, 50, 100, 203, 400, 1000],
  slog3: [0, 1, 10, 100, 1000, 10000],
  sdr: [0, 1, 5, 10, 20, 50, 100],
};

/** Les graduations : [code 10 bits, texte, ligne forte]. */
function grads(o: WfOpts, compact: boolean): [number, string, boolean][] {
  if (o.scale === 'ire') {
    const step = compact ? 20 : 10;
    const out: [number, string, boolean][] = [];
    for (let v = 0; v <= 100; v += step) out.push([yCode(v / 100), String(v), v === 0 || v === 100]);
    return out;
  }
  if (o.scale === 'value') {
    if (compact) return [[64, '64', true], [512, '512', false], [940, '940', true]];
    return [[0, '0', false], [64, '64', true], [200, '200', false], [300, '300', false], [400, '400', false], [512, '512', false], [600, '600', false], [700, '700', false], [800, '800', false], [940, '940', true], [1023, '1023', false]];
  }
  const list = NITS[o.transfer].filter((n, i, a) => !compact || i === 0 || n === 100 || n === a[a.length - 1] || n === 1000);
  return list.map((n): [number, string, boolean] => [yCode(nitsToCode(n, o.transfer)), n >= 1000 ? `${n / 1000}k` : String(n), n === 0 || n === 100 || n === 203]).filter(([c]) => c <= 1023);
}

export function drawWaveform(ctx: CanvasRenderingContext2D, W: number, H: number, f: Frame | null, o: WfOpts, compact: boolean) {
  const L = compact ? 24 : 46;
  const R = compact ? 6 : 16;
  const T = compact ? 8 : 40;
  const B = compact ? 6 : 28;
  const px = L;
  const py = T;
  const pw = Math.max(10, W - L - R);
  const ph = Math.max(10, H - T - B);
  const yOf = (code: number) => py + ph * (1 - code / 1023);
  ctx.fillStyle = SC.bg;
  ctx.fillRect(0, 0, W, H);
  const secs = SECTIONS[o.mode];
  const gap = secs.length > 1 ? (compact ? 4 : 10) : 0;
  const sw = (pw - gap * (secs.length - 1)) / secs.length;
  const sx = (i: number) => px + i * (sw + gap);

  // Graticule
  ctx.font = `400 ${compact ? 8 : 10.5}px ${SC.font}`;
  ctx.textBaseline = 'middle';
  for (const [code, label, strong] of grads(o, compact)) {
    const y = Math.round(yOf(code)) + 0.5;
    ctx.strokeStyle = strong ? SC.gridStrong : SC.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < secs.length; i++) {
      ctx.moveTo(sx(i), y);
      ctx.lineTo(sx(i) + sw, y);
    }
    ctx.stroke();
    ctx.fillStyle = SC.label;
    ctx.textAlign = 'right';
    ctx.fillText(label, px - (compact ? 4 : 9), y);
  }
  // 0 IRE (code 64) : la ligne de référence
  ctx.strokeStyle = SC.ref;
  ctx.beginPath();
  for (let i = 0; i < secs.length; i++) {
    if (secs[i].chroma) continue;
    const y = Math.round(yOf(64)) + 0.5;
    ctx.moveTo(sx(i), y);
    ctx.lineTo(sx(i) + sw, y);
  }
  ctx.stroke();
  // Le zéro des différences de couleur
  ctx.setLineDash([3, 3]);
  ctx.strokeStyle = SC.gridStrong;
  ctx.beginPath();
  for (let i = 0; i < secs.length; i++) {
    if (!secs[i].chroma) continue;
    const y = Math.round(yOf(512)) + 0.5;
    ctx.moveTo(sx(i), y);
    ctx.lineTo(sx(i) + sw, y);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  // Colonnes : 10 divisions de la largeur de l'image, petites graduations en haut et en bas
  const srcW = o.width ?? 1920;
  for (let i = 0; i < secs.length; i++) {
    const x0 = sx(i);
    const div = secs.length === 1 ? 10 : 4;
    for (let k = 0; k <= div * 4; k++) {
      const x = Math.round(x0 + (sw * k) / (div * 4)) + 0.5;
      const major = k % 4 === 0;
      ctx.strokeStyle = major ? SC.tick : SC.grid;
      ctx.beginPath();
      if (!compact) {
        ctx.moveTo(x, py - (major ? 7 : 4));
        ctx.lineTo(x, py);
        ctx.moveTo(x, py + ph);
        ctx.lineTo(x, py + ph + (major ? 7 : 4));
      }
      ctx.stroke();
      if (major) {
        ctx.strokeStyle = SC.grid;
        ctx.beginPath();
        ctx.moveTo(x, py);
        ctx.lineTo(x, py + ph);
        ctx.stroke();
      }
    }
    if (!compact) {
      ctx.fillStyle = SC.label;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      if (secs.length === 1) {
        for (let k = 0; k <= div; k++) ctx.fillText(`${Math.round((srcW * k) / div)}x`, Math.min(W - 18, Math.max(px + 6, x0 + (sw * k) / div)), py - 14);
      } else {
        ctx.fillStyle = SC.labelStrong;
        ctx.fillText(secs[i].name, x0 + sw / 2, py - 14);
      }
      ctx.textBaseline = 'middle';
    }
  }
  if (!compact) {
    ctx.save();
    ctx.translate(14, py + ph - 6);
    ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = SC.label;
    ctx.textAlign = 'left';
    ctx.font = `500 9.5px ${SC.font}`;
    ctx.fillText(o.scale === 'ire' ? 'IRE' : o.scale === 'value' ? 'CODE' : 'NITS', 0, 0);
    ctx.restore();
  }
  if (!f || f.cut) {
    noSignal(ctx, px, py, pw, ph, compact);
    return;
  }

  // Trace : comptes par (colonne source, case verticale)
  const bw = f.w;
  const bh = Math.max(16, Math.min(1024, Math.round(ph * dpr())));
  const [kr, kb] = K[o.gamut];
  const kg = 1 - kr - kb;
  const rows0 = o.line === null ? 0 : Math.min(f.h - 1, Math.max(0, Math.round(((o.line - 0.5) / 1080) * f.h)));
  const rows1 = o.line === null ? f.h : rows0 + 1;
  const g = 0.11 * o.gain * (o.line === null ? 432 / f.h : 22);
  for (let s = 0; s < secs.length; s++) {
    const cnt = new Float32Array(bw * bh);
    const name = secs[s].name;
    const p = f.px;
    for (let y = rows0; y < rows1; y++) {
      let i = y * f.w * 4;
      for (let x = 0; x < f.w; x++, i += 4) {
        const r = p[i];
        const gg = p[i + 1];
        const b = p[i + 2];
        let code: number;
        if (name === 'R') code = yCode(r);
        else if (name === 'G') code = yCode(gg);
        else if (name === 'B') code = yCode(b);
        else {
          const yy = kr * r + kg * gg + kb * b;
          if (name === 'Y') code = yCode(yy);
          else if (name === 'Cb') code = cCode((b - yy) / (2 * (1 - kb)));
          else code = cCode((r - yy) / (2 * (1 - kr)));
        }
        const row = Math.round((1 - code / 1023) * (bh - 1));
        if (row < 0 || row >= bh) continue;
        cnt[row * bw + x]++;
      }
    }
    const sp = spread(cnt, bw, bh);
    const img = new ImageData(bw, bh);
    const d = img.data;
    const top = Math.round((1 - 940 / 1023) * (bh - 1));
    const bot = Math.round((1 - 64 / 1023) * (bh - 1));
    for (let row = 0; row < bh; row++) {
      const out = !secs[s].chroma && (row < top - 1 || row > bot + 1);
      const col = out ? SC.over : secs[s].col;
      for (let x = 0; x < bw; x++) {
        const n = sp[row * bw + x];
        if (!n) continue;
        put(d, (row * bw + x) * 4, glow(n, g), col);
      }
    }
    blit(ctx, img, sx(s), py, sw, ph);
  }
}

export function WaveformCanvas({ svc, path, o, compact = false, res = 768 }: { svc: Service; path: Path; o: WfOpts; compact?: boolean; res?: number }) {
  const ref = useScope(svc, path, res, JSON.stringify(o) + compact + (svc.live ? svc.video?.w : ''), (ctx, w, h, f) => drawWaveform(ctx, w, h, f, svc.live ? { ...o, width: svc.video?.w } : o, compact));
  return <canvas ref={ref} className="vbv-cv" role="img" aria-label="Waveform" />;
}
