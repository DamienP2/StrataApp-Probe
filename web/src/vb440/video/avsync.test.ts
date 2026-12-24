import { expect, test } from 'vitest';
import type { History } from '../../probe/parts';
import { frameText, mainOffset, msText, pictures, points, spread, stats, type LipLast } from './avsync';

const last = (channels: (number | null)[]): LipLast => ({ id: 1, channels, flashMs: 40, from: -60, to: 140, shape: [] });

test('two fields make a picture', () => {
  expect(pictures({ fps: 50, scan: 'i' })).toBe(25);
  expect(frameText(10, pictures({ fps: 50, scan: 'i' }))).toBe('+0.25');
  expect(frameText(-20, pictures({ fps: 50, scan: 'p' }))).toBe('−1.00');
});

test('offsets of the channels', () => {
  expect(mainOffset(last([null, 9.4, 15.6]))).toBe(9.4);
  expect(spread(last([null, 9.4, 15.6]))).toBeCloseTo(6.2);
  expect(spread(last([9.4, null]))).toBeNull();
  expect([mainOffset(null), spread(null), msText(null), msText(-0.02), msText(0)]).toEqual([null, null, '–', '0.0 ms', '0.0 ms']);
});

test('history: holes, limits and the last time out of tolerance', () => {
  const h = { end: 1000, step: 1, length: 6, series: { lip: [50, 10, null, 31, 9, 11] } } as unknown as History;
  expect(points(h, 5).map((p) => p[0])).toEqual([996, 997, 998, 999, 1000]);
  const s = stats(points(h, 5), 20)!;
  expect([s.min, s.max, s.out]).toEqual([9, 31, 998]);
  expect(s.mean).toBeCloseTo(15.25);
  expect(stats(points(h, 2), 20)!.out).toBeNull();
  expect(points({ end: 1, length: 0, series: {} } as unknown as History, 60)).toEqual([]);
  expect(stats([[1, null]], 20)).toBeNull();
});
