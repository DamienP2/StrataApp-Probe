// Matrices de mixage du navigateur (§5), tirées du catalogue. Les sorties sont calculées en même
// temps depuis les entrées d'origine (jamais en place). Calcul de référence seulement : la
// protection du volume d'écoute est appliquée ailleurs, après. Même logique que src/caps/mix.rs.
import { catalog as defaultCatalog } from './catalog';
import type { Catalog } from './types';

export interface MixMatrix { from: string; to: string; inputs: string[]; outputs: string[]; m: number[][] }

export function mixMatrix(from: string, to: string, c: Catalog = defaultCatalog): MixMatrix | null {
  const e = c.audioMix.find((x) => x.from === from && x.to === to);
  const inputs = c.layouts[from], outputs = c.layouts[to];
  if (!e || !inputs || !outputs) return null;
  if (e.passthrough) return { from, to, inputs, outputs, m: outputs.map((o) => inputs.map((i) => (i === o ? 1 : 0))) };
  if (e.via) {
    const a = mixMatrix(from, e.via, c), b = mixMatrix(e.via, to, c);
    if (!a || !b) return null;
    // b × a : sorties de b, entrées de a.
    const m = b.outputs.map((_, r) => a.inputs.map((_, col) => b.inputs.reduce((s, _x, k) => s + b.m[r][k] * a.m[k][col], 0)));
    return { from, to, inputs, outputs, m };
  }
  const mat = e.matrix!;
  return { from, to, inputs, outputs, m: outputs.map((o) => inputs.map((i) => mat[o]?.[i] ?? 0)) };
}

/** Mixe un bloc : un tableau d'échantillons par canal d'entrée, dans l'ordre de la disposition. */
export function mixBlock(input: ArrayLike<number>[], from: string, to: string, c: Catalog = defaultCatalog): Float32Array[] {
  const mx = mixMatrix(from, to, c);
  if (!mx) throw new Error(`no mixing rule ${from} -> ${to}`);
  if (input.length !== mx.inputs.length) throw new Error(`expected ${mx.inputs.length} channels, got ${input.length}`);
  const n = input.length ? input[0].length : 0;
  for (const ch of input) if (ch.length !== n) throw new Error('channels of unequal length');
  return mx.m.map((row) => {
    const out = new Float32Array(n);
    for (let s = 0; s < n; s++) {
      let acc = 0;
      for (let k = 0; k < row.length; k++) if (row[k] !== 0) acc += row[k] * input[k][s];
      out[s] = acc;
    }
    return out;
  });
}
