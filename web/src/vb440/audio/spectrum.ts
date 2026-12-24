// Le spectre d'une paire de canaux : une FFT de 8192 points (Hann, 5,9 Hz par raie à 48 kHz) des
// deux canaux d'un coup, rangée en bandes logarithmiques de 20 Hz à 20 kHz, avec la corrélation
// de chaque bande. 0 dB : un sinus à pleine échelle.
import { FS } from './bs1770';

export const N = 8192;
export const BANDS = 280;
export const LO = 20;
export const HI = 20_000;
export const FLOOR = -120;
/** Sous ce niveau, une bande n'a pas de phase à montrer. */
export const QUIET = -90;

export const freqAt = (b: number) => LO * (HI / LO) ** (b / (BANDS - 1));
/** La place d'une fréquence (0 à 1) sur l'axe. */
export const placeOf = (f: number) => Math.log(f / LO) / Math.log(HI / LO);

const win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
const cos = Float32Array.from({ length: N / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / N));
const sin = Float32Array.from({ length: N / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / N));

function fft(re: Float32Array, im: Float32Array) {
  for (let i = 1, j = 0; i < N; i++) {
    let b = N >> 1;
    for (; j & b; b >>= 1) j ^= b;
    j ^= b;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let l = 2; l <= N; l <<= 1) {
    const step = N / l;
    for (let i = 0; i < N; i += l)
      for (let k = 0; k < l / 2; k++) {
        const c = cos[k * step];
        const s = sin[k * step];
        const u = i + k;
        const v = u + l / 2;
        const x = re[v] * c - im[v] * s;
        const y = re[v] * s + im[v] * c;
        re[v] = re[u] - x;
        im[v] = im[u] - y;
        re[u] += x;
        im[u] += y;
      }
  }
}

export type Scale = 'fine' | 'third';
export interface Bands {
  l: Float32Array;
  r: Float32Array;
  /** −1 à +1 ; NaN : trop faible pour en avoir une. */
  corr: Float32Array;
  /** Le niveau autour de 50 Hz, le plus fort des deux canaux. */
  hum: number;
  /** Gauche moins droite (dB), null en silence. */
  balance: number | null;
}

const re = new Float32Array(N);
const im = new Float32Array(N);
const db = (p: number) => Math.max(FLOOR, 10 * Math.log10(p + 1e-20));

export function analyse(a: Float32Array, b: Float32Array, scale: Scale): Bands {
  let ea = 0;
  let eb = 0;
  for (let i = 0; i < N; i++) {
    re[i] = a[i] * win[i];
    im[i] = b[i] * win[i];
    ea += a[i] * a[i];
    eb += b[i] * b[i];
  }
  fft(re, im);
  // Gauche réelle, droite imaginaire : séparées par la symétrie (2 × chacune).
  const ref = 4 * (N / 4) ** 2;
  const bin = (i: number) => {
    const j = (N - i) % N;
    const ar = re[i] + re[j];
    const ai = im[i] - im[j];
    const br = im[i] + im[j];
    const bi = re[j] - re[i];
    return [(ar * ar + ai * ai) / ref, (br * br + bi * bi) / ref, (ar * br + ai * bi) / ref];
  };
  // Une fréquence entre deux raies s'étale sur ses voisines : les trois ensemble donnent son niveau.
  const line = (i: number) => {
    const [p, q, s] = [bin(i - 1), bin(i), bin(i + 1)];
    return q.map((v, n) => (p[n] + v + s[n]) / 1.5);
  };
  const out: Bands = { l: new Float32Array(BANDS), r: new Float32Array(BANDS), corr: new Float32Array(BANDS), hum: FLOOR, balance: ea > 1e-6 && eb > 1e-6 ? 10 * Math.log10(ea / eb) : null };
  let same = -1;
  for (let k = 0; k < BANDS; k++) {
    const third = Math.round(3 * Math.log2(freqAt(k) / 1000));
    if (scale === 'third' && k && third === same) {
      for (const x of [out.l, out.r, out.corr]) x[k] = x[k - 1];
      continue;
    }
    same = third;
    const f = scale === 'third' ? 1000 * 2 ** (third / 3) : freqAt(k);
    const w = scale === 'third' ? 1 / 6 : Math.log2(HI / LO) / (BANDS - 1) / 2;
    const lo = (f * 2 ** -w * N) / FS;
    const hi = (f * 2 ** w * N) / FS;
    let l = 0;
    let r = 0;
    let x = 0;
    if (hi - lo < 1.5) {
      // Plus étroite qu'une raie : entre les deux voisines.
      const at = (f * N) / FS;
      const i = Math.floor(at);
      const t = at - i;
      const p = line(i);
      const q = line(i + 1);
      [l, r, x] = p.map((v, n) => v * (1 - t) + q[n] * t);
    } else {
      let [ll, rr] = [0, 0];
      for (let i = Math.round(lo); i < Math.max(Math.round(lo) + 1, Math.round(hi)); i++) {
        const [p, q, c] = scale === 'fine' ? line(i) : bin(i);
        l = Math.max(l, p);
        r = Math.max(r, q);
        ll += p;
        rr += q;
        x += c;
      }
      // Fin : la raie la plus haute ; tiers d'octave : l'énergie de la bande.
      if (scale === 'third') [l, r] = [ll / 1.5, rr / 1.5];
      x *= Math.sqrt((l * r) / (ll * rr + 1e-30));
    }
    out.l[k] = db(l);
    out.r[k] = db(r);
    out.corr[k] = Math.min(out.l[k], out.r[k]) < QUIET ? NaN : Math.max(-1, Math.min(1, x / Math.sqrt(l * r + 1e-30)));
  }
  for (const i of [8, 9]) {
    const [l, r] = line(i);
    out.hum = Math.max(out.hum, db(Math.max(l, r)));
  }
  return out;
}

/** Ce qui s'affiche : lissé dans le temps, avec les crêtes tenues. */
export class Trace {
  l = new Float32Array(BANDS).fill(FLOOR);
  r = new Float32Array(BANDS).fill(FLOOR);
  topL = new Float32Array(BANDS).fill(FLOOR);
  topR = new Float32Array(BANDS).fill(FLOOR);
  corr = new Float32Array(BANDS).fill(NaN);
  hum = FLOOR;
  balance: number | null = null;

  clearTops() {
    this.topL.set(this.l);
    this.topR.set(this.r);
  }

  /** `b` null : plus de son, tout redescend. `dt` : le temps écoulé (ms). */
  feed(b: Bands | null, dt: number, slow: boolean) {
    const k = 1 - Math.exp(-dt / (slow ? 300 : 60));
    const up = Math.max(k, 1 - Math.exp(-dt / 40));
    const go = (from: number, to: number) => from + (to - from) * (to > from ? up : k);
    for (let i = 0; i < BANDS; i++) {
      this.l[i] = go(this.l[i], b ? b.l[i] : FLOOR);
      this.r[i] = go(this.r[i], b ? b.r[i] : FLOOR);
      // Tenues, puis 2 dB par seconde.
      this.topL[i] = Math.max(this.l[i], this.topL[i] - dt * 0.002);
      this.topR[i] = Math.max(this.r[i], this.topR[i] - dt * 0.002);
      const c = b ? b.corr[i] : NaN;
      this.corr[i] = Number.isNaN(c) || Number.isNaN(this.corr[i]) ? c : this.corr[i] + (c - this.corr[i]) * k;
    }
    this.hum = go(this.hum, b ? b.hum : FLOOR);
    this.balance = !b || b.balance === null ? null : this.balance === null ? b.balance : this.balance + (b.balance - this.balance) * k;
  }

  /** La bande la plus forte, et la fréquence la plus haute à moins de 60 dB d'elle. */
  peak(): { f: number; db: number; top: number } | null {
    let p = 0;
    const v = (i: number) => Math.max(this.l[i], this.r[i]);
    for (let i = 1; i < BANDS; i++) if (v(i) > v(p)) p = i;
    if (v(p) < QUIET) return null;
    let top = BANDS - 1;
    while (top > p && v(top) < Math.max(v(p) - 60, QUIET)) top--;
    return { f: freqAt(p), db: v(p), top: freqAt(top) };
  }
}
