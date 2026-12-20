// Ce que partagent les instruments vidéo : le canevas redessiné seulement quand la trame ou les
// réglages changent, la densité des traces (comptes par case → image), la palette des écrans
// d'instrument (toujours sombres, comme l'image, dans les deux thèmes).
import { useRef } from 'react';
import type { Path, Service } from '../demo';
import { useCanvas } from '../sim';
import { grab, type Frame } from './frame';

/** Écrans d'instrument : fond noir, graticule et textes neutres, traces Strata. */
export const SC = {
  bg: '#000000',
  grid: 'rgba(150,158,182,0.20)',
  gridStrong: 'rgba(170,178,200,0.42)',
  tick: 'rgba(170,178,200,0.50)',
  label: '#8a90ad',
  labelStrong: '#c4c8d8',
  ref: 'rgba(143,163,255,0.70)',
  trace: [61, 220, 120] as RGB,
  over: [245, 165, 36] as RGB,
  cb: [96, 140, 255] as RGB,
  cr: [255, 92, 122] as RGB,
  r: [255, 77, 94] as RGB,
  g: [61, 220, 120] as RGB,
  b: [88, 130, 255] as RGB,
  font: 'Inter, system-ui, sans-serif',
};
export type RGB = [number, number, number];

/** Un canevas d'instrument : `draw` ne repasse que si la trame, les réglages ou la taille changent. */
export function useScope(svc: Service, path: Path, res: number, key: string, draw: (ctx: CanvasRenderingContext2D, w: number, h: number, f: Frame | null, now: number) => void) {
  const last = useRef<{ f: Frame | null | undefined; k: string }>({ f: undefined, k: '' });
  return useCanvas((ctx, w, h, now) => {
    const f = grab(svc, path, now, res);
    const k = `${key}|${w}x${h}|${svc.id}|${path}`;
    if (last.current.f === f && last.current.k === k) return;
    last.current = { f, k };
    ctx.clearRect(0, 0, w, h);
    draw(ctx, w, h, f, now);
  });
}

let scratch: HTMLCanvasElement | null = null;
/** Une image (bw × bh) posée, lissée, dans le rectangle (x, y, w, h). */
export function blit(ctx: CanvasRenderingContext2D, img: ImageData, x: number, y: number, w: number, h: number) {
  scratch ??= document.createElement('canvas');
  if (scratch.width !== img.width || scratch.height !== img.height) {
    scratch.width = img.width;
    scratch.height = img.height;
  }
  scratch.getContext('2d')!.putImageData(img, 0, 0);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.globalCompositeOperation = 'lighter';
  ctx.drawImage(scratch, x, y, w, h);
  ctx.restore();
}

/** Comptes → luminosité de la trace (0 à 1). */
export const glow = (n: number, g: number) => 1 - Math.exp(-n * g);

/** Écrit un pixel de trace : la couleur monte avec la densité, puis blanchit au cœur. */
export function put(d: Uint8ClampedArray, i: number, a: number, c: RGB) {
  const hot = a > 0.8 ? ((a - 0.8) / 0.2) * 0.62 : 0;
  const k = Math.min(1, a * 1.25);
  d[i] = c[0] * k + (255 - c[0]) * hot;
  d[i + 1] = c[1] * k + (255 - c[1]) * hot;
  d[i + 2] = c[2] * k + (255 - c[2]) * hot;
  d[i + 3] = 255;
}

/** Le texte « No signal » au centre d'un écran. */
export function noSignal(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, small: boolean) {
  ctx.fillStyle = SC.label;
  ctx.font = `400 ${small ? 10 : 13}px ${SC.font}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('No signal', x + w / 2, y + h / 2);
}

/** Un léger étalement (croix de 3 px) : un point isolé reste visible, comme un spot. */
export function spread(c: Float32Array, w: number, h: number): Float32Array {
  const o = new Float32Array(c.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const v = c[i];
      if (!v) continue;
      o[i] += v;
      const s = v * 0.35;
      if (x > 0) o[i - 1] += s;
      if (x < w - 1) o[i + 1] += s;
      if (y > 0) o[i - w] += s;
      if (y < h - 1) o[i + w] += s;
    }
  return o;
}

export const dpr = () => Math.min(window.devicePixelRatio || 1, 2);
