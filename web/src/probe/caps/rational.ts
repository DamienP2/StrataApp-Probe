// Cadences en fractions exactes : aucune dérive. Les instants se calculent depuis l'indice
// (n × den / num), jamais en cumulant un pas arrondi.
import type { RateEntry, RateUnit, Scan } from './types';

export interface Rational { num: number; den: number }

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return Math.abs(a);
}

export function rat(num: number, den = 1): Rational {
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || den <= 0 || num <= 0) throw new Error(`invalid rational ${num}/${den}`);
  const g = gcd(num, den);
  return { num: num / g, den: den / g };
}

export const ratEq = (a: Rational, b: Rational): boolean => a.num === b.num && a.den === b.den;
/** a ≤ b, en entiers exacts. */
export const ratLe = (a: Rational, b: Rational): boolean => BigInt(a.num) * BigInt(b.den) <= BigInt(b.num) * BigInt(a.den);
export const ratMul = (a: Rational, k: number): Rational => rat(a.num * k, a.den);
export const ratDiv = (a: Rational, k: number): Rational => rat(a.num, a.den * k);
export const ratStr = (r: Rational): string => `${r.num}/${r.den}`;

/** « 60000/1001 », « 25 », ou un libellé publié (« 59.94 », « 23.976 ») trouvé dans les jeux de cadences. */
export function parseRate(s: string, sets: Record<string, RateEntry[]>): Rational | null {
  const t = s.trim();
  let m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(t);
  if (m) return rat(Number(m[1]), Number(m[2]));
  m = /^([1-9][0-9]*)$/.exec(t);
  if (m) return rat(Number(m[1]), 1);
  for (const list of Object.values(sets)) for (const e of list) if (e.labels.includes(t)) return parseRate(e.rate, {});
  return null;
}

/** Développe une liste de cadences (fractions ou noms de jeux : « F », « F5 »). */
export function expandRates(list: string[], sets: Record<string, RateEntry[]>): Rational[] {
  const out: Rational[] = [];
  for (const x of list) {
    const set = sets[x];
    if (set) for (const e of set) out.push(parseRate(e.rate, {})!);
    else {
      const r = parseRate(x, {});
      if (!r) throw new Error(`invalid rate ${x}`);
      out.push(r);
    }
  }
  return out;
}

/** Images par seconde. Entrelacé : un champ = une demi-image. */
export function frameRate(rate: Rational, unit: RateUnit, scan: Scan): Rational {
  return scan === 'interlaced' && unit === 'fields' ? ratDiv(rate, 2) : rate;
}

/** Champs par seconde d'un format entrelacé (ou segments PsF), images sinon. */
export function fieldRate(frame: Rational, scan: Scan): Rational {
  return scan === 'progressive' ? frame : ratMul(frame, 2);
}

/** Instant de l'image n en nanosecondes, arrondi à l'entier inférieur, sans cumul. */
export function frameTimeNs(n: bigint, rate: Rational): bigint {
  return (n * BigInt(rate.den) * 1_000_000_000n) / BigInt(rate.num);
}

/** Horodatage RTP de l'image n (horloge 90 kHz par défaut), modulo 2^32. */
export function rtpTimestamp(n: bigint, rate: Rational, clock = 90_000n): bigint {
  return ((n * BigInt(rate.den) * clock) / BigInt(rate.num)) % 4_294_967_296n;
}

/**
 * Analyse un libellé de format « 1080i59.94 », « 1080p59.94 », « 1080PsF25 », « 2160p60 » :
 * entrelacé, le nombre est la cadence de champs (usage SMPTE).
 */
export function parseFormatLabel(label: string, sets: Record<string, RateEntry[]>): { height: number; scan: Scan; frame: Rational; field: Rational } | null {
  const m = /^([0-9]+)(i|p|psf)([0-9./]+)$/i.exec(label.trim());
  if (!m) return null;
  const scan: Scan = m[2].toLowerCase() === 'i' ? 'interlaced' : m[2].toLowerCase() === 'p' ? 'progressive' : 'psf';
  const r = parseRate(m[3], sets);
  if (!r) return null;
  const frame = frameRate(r, scan === 'interlaced' ? 'fields' : 'frames', scan);
  return { height: Number(m[1]), scan, frame, field: fieldRate(frame, scan) };
}
