import { expect, test } from 'vitest';
import { FLOOR, N, Trace, analyse, freqAt, placeOf, BANDS } from './spectrum';

const tone = (f: number, a: number) => Float32Array.from({ length: N }, (_, i) => a * Math.sin((2 * Math.PI * f * i) / 48000));
const at = (f: number) => Math.round(placeOf(f) * (BANDS - 1));
const near = (v: Float32Array, k: number) => Math.max(v[k - 1], v[k], v[k + 1]);

test('a full scale tone reads 0 dB on its own channel, in both scales', () => {
  for (const scale of ['fine', 'third'] as const) {
    const b = analyse(tone(1001.95, 1), tone(5003.9, 0.1), scale);
    expect(Math.abs(near(b.l, at(1000)))).toBeLessThan(0.3);
    expect(Math.abs(near(b.r, at(5000)) + 20)).toBeLessThan(0.3);
    expect(b.l[at(5000)]).toBeLessThan(-80);
    expect(b.balance).toBeCloseTo(20, 0);
  }
});

test('a tone between two lines keeps its level', () => {
  const b = analyse(tone(1000, 0.1), tone(1002.9, 0.1), 'fine');
  expect(Math.abs(near(b.l, at(1000)) + 20)).toBeLessThan(0.15);
  expect(Math.abs(near(b.r, at(1000)) + 20)).toBeLessThan(0.15);
});

test('the phase is told band by band', () => {
  const [low, high] = [tone(203, 0.2), tone(4002, 0.2)];
  const b = analyse(low.map((x, i) => x + high[i]), low.map((x, i) => x - high[i]), 'fine');
  expect(b.corr[at(203)]).toBeGreaterThan(0.95);
  expect(b.corr[at(4002)]).toBeLessThan(-0.95);
  expect(b.corr[at(15000)]).toBeNaN();
});

test('peak, bandwidth and hum of what is shown', () => {
  const t = new Trace();
  expect(t.peak()).toBeNull();
  const a = tone(1001.95, 0.5).map((x, i) => x + tone50[i]);
  t.feed(analyse(a, a, 'fine'), 1e6, true);
  const p = t.peak()!;
  expect(p.f).toBeGreaterThan(970);
  expect(p.f).toBeLessThan(1030);
  expect(p.db).toBeCloseTo(-6, 0);
  expect(p.top).toBeLessThan(1100);
  expect(Math.abs(t.hum + 41)).toBeLessThan(1.5);
  // Plus de son : tout redescend, les crêtes restent un moment.
  t.feed(null, 1000, true);
  expect(t.l[at(1000)]).toBeLessThan(-90);
  expect(near(t.topL, at(1000))).toBeGreaterThan(-9);
  t.feed(null, 1e6, true);
  expect(t.l[at(1000)]).toBeCloseTo(FLOOR);
  expect(freqAt(BANDS - 1)).toBeCloseTo(20000);
});
const tone50 = tone(50, 0.01);
