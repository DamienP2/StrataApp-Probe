import { expect, test } from 'vitest';
import { TcClock, fpsOf, tcFrames, tcText } from './tc';

test('drop frame: 00 and 01 do not exist, except every ten minutes', () => {
  const next = (tc: string) => tcText(tcFrames(tc, 30)! + 1, 30, true);
  expect(next('00:00:59;29')).toBe('00:01:00;02');
  expect(next('00:09:59;29')).toBe('00:10:00;00');
  expect(next('00:01:59;29')).toBe('00:02:00;02');
  expect(next('23:59:59;29')).toBe('00:00:00;00');
  for (let f = 0; f < 40000; f += 7) expect(tcFrames(tcText(f, 30, true), 30)).toBe(f);
});

test('the rate of a format', () => {
  expect([fpsOf('1080i50'), fpsOf('720p59.94'), fpsOf('1080p25'), fpsOf(null)]).toEqual([25, 59.94, 25, 25]);
});

test('between two uneven readings, every frame once and in order', () => {
  const c = new TcClock();
  const start = tcFrames('10:00:00:00', 25)!;
  let read = '10:00:00:00';
  let due = 0;
  const shown: number[] = [];
  for (let t = 0; t < 20000; t += 1000 / 60) {
    if (t >= due) {
      // Lu jusqu'à 80 ms en retard, toutes les 400 à 560 ms.
      const k = Math.floor(due / 400);
      read = tcText(start + ((t - (k % 3) * 40) / 1000) * 25, 25, false);
      due = t + 400 + (k % 5) * 40;
    }
    const f = tcFrames(c.text(read, 25, t)!, 25)!;
    if (f !== shown.at(-1)) shown.push(f);
  }
  const steps = shown.slice(1).map((f, i) => f - shown[i]);
  expect(steps.every((s) => s >= 1)).toBe(true);
  expect(steps.filter((s) => s > 1).length).toBeLessThan(5);
  expect(Math.abs(shown.at(-1)! - start - 500)).toBeLessThan(5);
});

test('stopped, it stays on the reading; it jumps with the source', () => {
  const c = new TcClock();
  expect(c.text('10:00:00:00', 50, 0)).toBe('10:00:00:00');
  expect(c.text('10:00:00:00', 50, 1000)).toBe('10:00:01:00');
  expect(c.text('10:00:00:00', 50, 5000)).toBe('10:00:00:00');
  expect(c.text('01:00:00:00', 50, 5100)).toBe('01:00:00:00');
  expect(c.text(null, 50, 5200)).toBe(null);
});
