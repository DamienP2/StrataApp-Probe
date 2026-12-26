import { expect, test } from 'vitest';
import { Jitter } from './sound';

const D = 0.01;
/** Des blocs de 10 ms arrivés chacun avec ce retard ; rend l'avance de chacun (null : jeté). */
const run = (j: Jitter, from: number, n: number, late: (i: number) => number) => {
  let arrived = 0;
  return Array.from({ length: n }, (_, i) => {
    arrived = Math.max(arrived, from + i * D + late(i));
    const at = j.plan(arrived, D);
    return at === null ? null : at - arrived;
  });
};

test('a steady network: played end to end, 40 ms ahead', () => {
  const j = new Jitter();
  const a = run(j, 1, 500, () => 0);
  expect(a.every((x) => x !== null && Math.abs(x - 0.04) < 0.001)).toBe(true);
});

test('an uneven network: a hole or two to learn it, then none, and little delay', () => {
  const j = new Jitter();
  let holes = 0;
  let end = 0;
  let worst = 0;
  let arrived = 0;
  for (let i = 0; i < 6000; i++) {
    arrived = Math.max(arrived, 1 + i * D + (i % 50 === 0 ? 0.09 : 0));
    const at = j.plan(arrived, D);
    if (at === null) continue;
    if (i > 500) {
      if (Math.abs(at - end) > 1e-6) holes++;
      worst = Math.max(worst, at - arrived);
    }
    end = at + D;
  }
  // Une minute : l'avance se resserre toutes les 20 s, au risque d'un trou à chaque fois.
  expect(holes).toBeLessThanOrEqual(3);
  expect(worst).toBeLessThan(0.25);
});

test('a cut does not leave a delay behind', () => {
  const j = new Jitter();
  run(j, 1, 200, () => 0);
  // Une seconde bloquée, puis tout arrive d'un coup.
  const a = run(j, 3, 600, (i) => (i < 100 ? 1 - i * D : 0));
  expect(Math.max(...a.slice(110, 150).map((x) => x ?? 0))).toBeGreaterThan(0.5);
  expect(Math.max(...a.slice(500).map((x) => x ?? 0))).toBeLessThan(0.12);
});
