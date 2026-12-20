// L'image de la balise vidéo du moniteur LIVE, pour les instruments Video de la maquette
// (Waveform, Vectorscope, Diamond, CIE, HDR) : l'aperçu décodé par le navigateur, 8 bits.
import type { Frame } from '../video/frame';

let scratch: HTMLCanvasElement | null = null;
/** L'image affichée par la balise vidéo, en R'G'B' 0 à 1 (8 bits), ou null sans image. */
export function grabVideo(v: HTMLVideoElement | null, w: number): Frame | null {
  if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return null;
  const h = Math.max(1, Math.round((w * v.videoHeight) / v.videoWidth));
  scratch ??= document.createElement('canvas');
  if (scratch.width !== w || scratch.height !== h) {
    scratch.width = w;
    scratch.height = h;
  }
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(v, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const px = new Float32Array(d.length);
    for (let i = 0; i < d.length; i++) px[i] = d[i] / 255;
    return { w, h, px, cut: false, bits: 8 };
  } catch {
    return null;
  }
}
