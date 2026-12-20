// La mesure de sonie, ITU-R BS.1770-4 et EBU R128 (Tech 3341, 3342), sans dépendance : filtre de
// pondération K à 48 kHz, crête vraie par suréchantillonnage ×4, sonie momentanée (400 ms),
// court terme (3 s), intégrée (double porte, −70 LUFS puis −10 LU) et plage de sonie (LRA : porte
// −20 LU, 10e au 95e centile des valeurs court terme).

export const FS = 48000;
/** Un bloc de mesure : 100 ms (le pas des blocs de 400 ms qui se recouvrent à 75 %). */
export const BLOCK = 4800;

/** Les deux étages du filtre K à 48 kHz (BS.1770-4, tableaux 1 et 2). */
const S1 = { b0: 1.53512485958697, b1: -2.69169618940638, b2: 1.19839281085285, a1: -1.69065929318241, a2: 0.73248077421585 };
const S2 = { b0: 1, b1: -2, b2: 1, a1: -1.99004745483398, a2: 0.99007225036621 };

/** L'état du filtre K d'un canal (deux biquads, forme directe I) et les 12 derniers échantillons
 *  pour la crête vraie. */
export interface KState {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
  u1: number;
  u2: number;
  z1: number;
  z2: number;
  hist: Float64Array;
}
export const kState = (): KState => ({ x1: 0, x2: 0, y1: 0, y2: 0, u1: 0, u2: 0, z1: 0, z2: 0, hist: new Float64Array(12) });
export const cloneK = (s: KState): KState => ({ ...s, hist: new Float64Array(s.hist) });

/** Le filtre de suréchantillonnage ×4 de la crête vraie (BS.1770-4, annexe 2) : 4 phases de 12. */
const TP: number[][] = [
  [0.001708984375, 0.010986328125, -0.0196533203125, 0.033203125, -0.0594482421875, 0.1373291015625, 0.97216796875, -0.102294921875, 0.0476074218750, -0.0266113281250, 0.0148925781250, -0.00830078125],
  [-0.0291748046875, 0.029296875, -0.0517578125, 0.0891113281250, -0.16650390625, 0.4650878906250, 0.7797851562500, -0.2003173828125, 0.1015625, -0.0582275390625, 0.0330810546875, -0.0189208984375],
  [-0.0189208984375, 0.0330810546875, -0.0582275390625, 0.1015625, -0.2003173828125, 0.7797851562500, 0.4650878906250, -0.16650390625, 0.0891113281250, -0.0517578125, 0.029296875, -0.0291748046875],
  [-0.00830078125, 0.0148925781250, -0.0266113281250, 0.0476074218750, -0.102294921875, 0.97216796875, 0.1373291015625, -0.0594482421875, 0.033203125, -0.0196533203125, 0.010986328125, 0.001708984375],
];

export interface ChanBlock {
  /** Carré moyen pondéré K (z de BS.1770). */
  zk: number;
  /** Carré moyen non pondéré (RMS). */
  ms: number;
  /** Crête échantillon par tranche de 10 ms (linéaire). */
  peaks: Float32Array;
  /** Crête vraie du bloc (linéaire). */
  tp: number;
}

/**
 * Analyse `n` échantillons d'un canal (un bloc) et met l'état à jour. La crête vraie n'est
 * calculée qu'autour des échantillons assez forts pour la porter (un échantillon intermédiaire ne
 * dépasse jamais 1,5 fois la plus forte valeur de ses 12 voisins).
 */
export function analyse(x: Float32Array, st: KState, tpFloor = 0): ChanBlock {
  const n = x.length;
  let { x1, x2, y1, y2, u1, u2, z1, z2 } = st;
  let sk = 0;
  let sm = 0;
  const peaks = new Float32Array(Math.ceil(n / 480));
  let pk = 0;
  for (let i = 0; i < n; i++) {
    const v = x[i];
    const y = S1.b0 * v + S1.b1 * x1 + S1.b2 * x2 - S1.a1 * y1 - S1.a2 * y2;
    x2 = x1;
    x1 = v;
    y2 = y1;
    y1 = y;
    const z = S2.b0 * y + S2.b1 * u1 + S2.b2 * u2 - S2.a1 * z1 - S2.a2 * z2;
    u2 = u1;
    u1 = y;
    z2 = z1;
    z1 = z;
    sk += z * z;
    sm += v * v;
    const a = v < 0 ? -v : v;
    if (a > pk) pk = a;
    if (i % 480 === 479 || i === n - 1) {
      peaks[(i / 480) | 0] = pk;
      pk = 0;
    }
  }
  Object.assign(st, { x1, x2, y1, y2, u1, u2, z1, z2 });
  // Crête vraie : la fenêtre glissante de 12 échantillons (histoire du bloc précédent comprise).
  const h = st.hist;
  const w = new Float64Array(12 + n);
  w.set(h, 0);
  w.set(x, 12);
  let blockPeak = 0;
  for (let i = 0; i < peaks.length; i++) blockPeak = Math.max(blockPeak, peaks[i]);
  let tp = blockPeak;
  const need = Math.max(tpFloor, blockPeak) / 1.5;
  for (let i = 12; i < 12 + n; i++) {
    const a = w[i] < 0 ? -w[i] : w[i];
    if (a < need) continue;
    for (let p = 0; p < 4; p++) {
      const c = TP[p];
      let s = 0;
      for (let k = 0; k < 12; k++) s += c[k] * w[i - k];
      const sa = s < 0 ? -s : s;
      if (sa > tp) tp = sa;
    }
  }
  h.set(w.subarray(n, n + 12));
  return { zk: sk / n, ms: sm / n, peaks, tp };
}

/** Le poids d'un canal (BS.1770-4) : 1,41 pour les côtés (±60° à ±120°), 0 pour le LFE. */
export function weightOf(name: string): number {
  if (/^LFE/.test(name)) return 0;
  if (/^(Ls|Rs|Lss|Rss)$/.test(name)) return 1.41;
  return 1;
}

/** La sonie d'une énergie pondérée (somme des G·z). */
/** La sonie d'une énergie pondérée ; sous −120 (silence numérique, résidu du filtre) : −∞. */
export const lufs = (e: number) => (e > 1e-12 ? -0.691 + 10 * Math.log10(e) : -Infinity);
export const dbfs = (lin: number) => (lin > 1e-6 ? 20 * Math.log10(lin) : -Infinity);

/**
 * Un histogramme de sonie (pas de 0,1 dB, de −70 à +10) qui garde le nombre et l'énergie de chaque
 * case : la sonie intégrée et la LRA se lisent sans garder chaque bloc.
 */
export class Hist {
  static readonly LO = -70;
  static readonly STEP = 0.1;
  static readonly N = 800;
  n = new Uint32Array(Hist.N);
  e = new Float64Array(Hist.N);
  count = 0;
  /** Blocs vus, porte absolue comprise. */
  seen = 0;
  add(l: number, energy: number) {
    this.seen++;
    if (!(l > Hist.LO)) return; // porte absolue (−70)
    const i = Math.min(Hist.N - 1, Math.floor((l - Hist.LO) / Hist.STEP));
    this.n[i]++;
    this.e[i] += energy;
    this.count++;
  }
  clear() {
    this.n.fill(0);
    this.e.fill(0);
    this.count = 0;
    this.seen = 0;
  }
  private meanAbove(gate: number): [number, number] {
    let n = 0;
    let e = 0;
    const g = Math.max(0, Math.floor((gate - Hist.LO) / Hist.STEP));
    for (let i = g; i < Hist.N; i++) {
      n += this.n[i];
      e += this.e[i];
    }
    return [n, e];
  }
  /** La sonie intégrée (BS.1770-4) : porte absolue, puis relative à −10 LU. */
  integrated(): number | null {
    if (!this.seen) return null;
    const [n0, e0] = this.meanAbove(Hist.LO);
    if (!n0) return -Infinity;
    const gate = lufs(e0 / n0) - 10;
    const [n1, e1] = this.meanAbove(gate);
    return n1 ? lufs(e1 / n1) : -Infinity;
  }
  /** La plage de sonie (EBU Tech 3342) sur des valeurs court terme : porte −20 LU, 10e – 95e centile. */
  lra(): number | null {
    if (!this.seen) return null;
    const [n0, e0] = this.meanAbove(Hist.LO);
    if (n0 < 2) return -Infinity;
    const gate = lufs(e0 / n0) - 20;
    const g = Math.max(0, Math.floor((gate - Hist.LO) / Hist.STEP));
    let n = 0;
    for (let i = g; i < Hist.N; i++) n += this.n[i];
    if (n < 2) return -Infinity;
    const pct = (p: number) => {
      const target = p * (n - 1);
      let c = 0;
      for (let i = g; i < Hist.N; i++) {
        c += this.n[i];
        if (c > target) return Hist.LO + (i + 0.5) * Hist.STEP;
      }
      return Hist.LO + Hist.N * Hist.STEP;
    };
    return pct(0.95) - pct(0.1);
  }
}
