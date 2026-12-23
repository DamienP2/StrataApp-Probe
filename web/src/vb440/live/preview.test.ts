import { describe, expect, it } from 'vitest';
import { previewText } from './preview';

const say = (st: Parameters<typeof previewText>[0]['st'], core = 'active', preview = 'waiting') => previewText({ st, core, idle: false, preview });

describe('previewText', () => {
  it('blames the preview when the source comes in', () => {
    expect(say({ alarms: [] })).toBe('Preview interrupted');
    expect(say({ alarms: [{ code: 'lost' }] })).toBe('Preview interrupted');
  });
  it('keeps No signal for a real cut', () => {
    expect(say({ alarms: [{ code: 'noPicture' }] })).toBe('No signal');
    expect(say({ alarms: [{ code: 'flowDown' }] })).toBe('No signal');
    expect(say({ alarms: [] }, 'fault')).toBe('No signal');
  });
  it('says the other states', () => {
    expect(say({ disconnected: true })).toBe('Not connected');
    expect(say({}, 'off')).toBe('Off');
    expect(say({}, 'warming')).toBe('Receiving…');
    expect(say(null)).toBe('Receiving…');
    expect(say({ alarms: [] }, 'active', 'connecting')).toBe('Receiving…');
  });
});
