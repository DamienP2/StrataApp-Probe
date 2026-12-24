import { beforeEach, expect, test, vi } from 'vitest';
import { setPref, setPrefUser } from '../prefs';
import { firstSub } from './useSub';

const ids = ['meters', 'ed2', 'spectrum'] as const;
beforeEach(() => {
  const m = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
});

test('each user finds the last sub-tab of each tab', () => {
  setPrefUser('ana');
  expect(firstSub('audio', ids, null)).toBe('meters');
  setPref('sub.audio', 'spectrum');
  expect(firstSub('audio', ids, null)).toBe('spectrum');
  expect(firstSub('video', ids, null)).toBe('meters');
  setPrefUser('bob');
  expect(firstSub('audio', ids, null)).toBe('meters');
});

test('the address wins, an unknown sub-tab is ignored', () => {
  setPrefUser('ana');
  setPref('sub.audio', 'gone');
  expect(firstSub('audio', ids, null)).toBe('meters');
  setPref('sub.audio', 'spectrum');
  expect(firstSub('audio', ids, 'ed2')).toBe('ed2');
  expect(firstSub('audio', ids, 'capture')).toBe('spectrum');
});
