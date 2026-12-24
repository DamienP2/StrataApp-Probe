// Le son d'une paire de canaux à l'instant affiché : celui de la DEMO, ou le vrai son d'une source.
import type { Service } from '../demo';
import { livePcm } from '../live/pcm';
import { T0 } from '../sim';
import { sessionOf, synth } from './demo-audio';

/** Les `n` derniers échantillons ; null : pas de son (ou pas encore). */
export function pairPcm(svc: Service, a: number, b: number, n: number, now: number): [Float32Array, Float32Array] | null {
  if (!svc.live) {
    const n0 = Math.floor((now - T0) * 48) - n;
    return [synth(svc, a, n0, n), synth(svc, b, n0, n)];
  }
  // Lu seulement tant que la source donne des niveaux.
  const s = sessionOf(svc);
  const heard = Number.isFinite(s.level(a, now).peak) || Number.isFinite(s.level(b, now).peak);
  return heard ? livePcm(svc.id.replace(/^live:/, ''), a, b, n) : null;
}
