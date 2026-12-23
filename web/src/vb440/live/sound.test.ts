// Le son et les sous-titres d'une source réelle : chaque programme montre sa propre mesure, et le
// service affiché est un service présent.
import { expect, test, vi } from 'vitest';
import type { Service } from '../demo';
import type { LiveSound } from './session';

// La page lit son adresse au chargement : il n'y en a pas ici.
vi.stubGlobal('location', { search: '', hash: '', pathname: '/' });
vi.mock('../../api', () => ({ api: vi.fn() }));
const { ccOf } = await import('../cc-live');
const { LiveSession } = await import('./session');

const svc = (ch: number, cc: string[] = []) => ({ id: 'live:x', key: 1, name: 'x', live: {}, video: { cc }, audio: { ch, rate: 48000, layout: '', level: 0 }, flows: [] }) as unknown as Service;
const loud = (integrated: number) => ({ momentary: integrated, shortTerm: integrated, integrated, lra: 1, truePeak: -3 });
const sound = (programmes: LiveSound['programmes']): LiveSound => ({ levels: [], ...loud(-40), phase: 0.5, programmes });

test('two 7.1 programmes are measured apart', () => {
  const s = new LiveSession(svc(16), 0, () => sound([{ loudness: loud(-23), phases: [0.1, null, 0, 0, 0, 0, 0, 0.9] }, { loudness: loud(-30), phases: [] }]));
  expect(s.loud.map((l) => l.hi.integrated())).toEqual([-23, -30]);
  expect(s.correlation(0, 0)).toBe(0.1);
  expect(s.correlation(0, 1)).toBeNull();
  expect(s.correlation(0, 7)).toBe(0.9);
});

test('a stereo source keeps its single measure', () => {
  const s = new LiveSession(svc(2), 0, () => sound([]));
  expect(s.loud[0].hi.integrated()).toBe(-40);
  expect(s.correlation(0, 0)).toBe(0.5);
});

test('the captions shown are a service of the source', () => {
  expect(ccOf(svc(2, ['708', 'op47']), '608')).toBe('708');
  expect(ccOf(svc(2, ['708', 'op47']), 'op47')).toBe('op47');
  expect(ccOf(svc(2, ['708']), 'off')).toBe('off');
  expect(ccOf(svc(2), '608')).toBe('off');
});
