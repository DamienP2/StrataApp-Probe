import { expect, test } from 'vitest';
import { PcmRing } from './pcm';

const block = (from: number, n: number) => Float32Array.from({ length: n * 2 }, (_, i) => (i % 2 ? -1 : 1) * (from + (i >> 1)));

test('the pair is read in order, advancing with the clock', () => {
  const r = new PcmRing();
  expect(r.read(4, 0)).toBeNull();
  for (let k = 0; k < 6; k++) r.push(block(k * 1920, 1920), k * 40);
  const [a, b] = r.read(4, 200)!;
  expect(b[0]).toBe(-a[0]);
  expect(a[3] - a[0]).toBe(3);
  // 16 ms plus tard, sans nouvel envoi : le tracé avance quand même.
  expect(r.read(4, 216)![0][0] - a[0]).toBe(768);
});

test('nothing left once the sound stops', () => {
  const r = new PcmRing();
  r.push(block(0, 9600), 0);
  expect(r.read(1920, 500)).not.toBeNull();
  expect(r.read(1920, 1100)).toBeNull();
});
