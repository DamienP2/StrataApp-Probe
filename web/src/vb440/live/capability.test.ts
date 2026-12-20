// Les instruments de la vue rapportés au catalogue : profil, option, machine, implémentation.
import { beforeEach, describe, expect, it } from 'vitest';
import { limitsOf, type CapabilityProfile, type CapsSnapshot, type Runtime as CapsRuntime } from '../../probe/caps';
import { ENTRIES, capability, setCapsSnapshot, setMachine, type Runtime } from './capability';

// Ce que déclare le serveur (src/caps/api.rs, server_runtime).
const implemented: CapsRuntime['implemented'] = [
  { operation: 'detection', transports: ['ST2110-20', 'ST2110-30', 'AES67', 'ST2110-40'] },
  { operation: 'analysis', transports: ['ST2110-20', 'ST2110-30', 'AES67', 'ST2110-40'] },
  { operation: 'preview', transports: ['ST2110-20'], codecs: ['uncompressed'] },
  { operation: 'listen', transports: ['ST2110-30', 'AES67'], codecs: ['PCM'] },
  { operation: 'audio_measure', transports: ['ST2110-30', 'AES67'], codecs: ['PCM'] },
  { operation: 'decode', transports: ['ST2110-40'], codecs: ['anc:cdp', 'anc:cea608'] },
  { operation: 'mix' },
];
const snap = (active: CapabilityProfile, features = ['core', 'mxl', 'capture']): CapsSnapshot => ({
  catalogVersion: 'test',
  active,
  limits: limitsOf(active),
  runtime: { provenance: 'LIVE', connected: true, fresh: true, options: active.options, features, implemented },
  generatedAtMs: 0,
  reservations: {},
});
const BASE: CapabilityProfile = { document: 'TECH_SPECS', options: ['BASE'] };
const ALL: Runtime = { core: true, mxl: true, capture: { ok: true } };
const RAW = 'Capture needs the CAP_NET_RAW capability (strata-probe)';

describe('capability (LIVE, catalogue)', () => {
  beforeEach(() => {
    setCapsSnapshot(snap(BASE));
    setMachine(ALL);
  });

  it('every view id has an entry', () => {
    for (const id of Object.keys(ENTRIES)) expect(capability(id, 'live').status).toBeDefined();
    expect(capability('nothing', 'live')).toMatchObject({ status: 'notImplemented', catalog: 'not_implemented' });
  });

  it('what the backend measures is available', () => {
    for (const id of ['status', 'network.flows', 'network.capture', 'network.timing.ptp', 'packet.counters', 'video.scopes', 'video.cc', 'audio.meters', 'anc.packets'])
      expect(capability(id, 'live'), id).toMatchObject({ status: 'available', catalog: 'admissible' });
  });

  it('per-packet timing: hardware missing, with its reason', () => {
    expect(capability('network.flows.iat', 'live')).toEqual({ status: 'notMeasured', reason: 'The Core does not time each packet', catalog: 'hardware_missing' });
    expect(capability('network.timing.st2110-21', 'live').reason).toContain('per-packet');
    for (const id of ['packet.cloud', 'packet.differential']) expect(capability(id, 'live')).toMatchObject({ status: 'unavailable', catalog: 'hardware_missing' });
  });

  it('declared timestamps lift the hardware gap', () => {
    setCapsSnapshot(snap(BASE, ['core', 'mxl', 'capture', 'packet_timestamps']));
    expect(capability('network.flows.iat', 'live').status).toBe('available');
  });

  it('capture without CAP_NET_RAW: hardware missing with the runtime reason', () => {
    const rt: Runtime = { ...ALL, capture: { ok: false, reason: RAW } };
    expect(capability('network.capture', 'live', rt)).toEqual({ status: 'unavailable', reason: RAW, catalog: 'hardware_missing' });
  });

  it('video without MXL', () => {
    expect(capability('video.scopes', 'live', { ...ALL, mxl: false })).toMatchObject({ status: 'unavailable', reason: 'MXL is not available' });
  });

  it('JPEG XS: option first, then implementation', () => {
    expect(capability('video.jxs', 'live')).toMatchObject({ status: 'unavailable', reason: 'Option JPEGXS-OPT is not active', catalog: 'option_missing' });
    setCapsSnapshot(snap({ ...BASE, options: ['BASE', 'JPEGXS-OPT'] }));
    expect(capability('video.jxs', 'live')).toMatchObject({ status: 'notImplemented', catalog: 'not_implemented' });
    // L'option ne remplace pas la machine.
    expect(capability('video.jxs', 'live', { ...ALL, mxl: false })).toMatchObject({ catalog: 'hardware_missing' });
  });

  it('Dolby E / ED2: no decoder; S-ADM, SR Live: not implemented', () => {
    expect(capability('audio.ed2', 'live')).toMatchObject({ status: 'unavailable', reason: 'Dolby E / ED2 is not decoded', catalog: 'hardware_missing' });
    expect(capability('audio.sadm', 'live')).toMatchObject({ status: 'notImplemented', reason: 'S-ADM is not decoded' });
    expect(capability('anc.srlive', 'live')).toMatchObject({ status: 'notImplemented', reason: 'SR Live metadata is not decoded' });
  });

  it('outside the catalogue: not implemented', () => {
    for (const id of ['video.canvas', 'anc.widgets', 'network.timing.neighbors']) expect(capability(id, 'live')).toMatchObject({ status: 'notImplemented', catalog: 'not_implemented' });
  });

  it('firmware profile: same verdicts on the measured instruments', () => {
    setCapsSnapshot(snap({ document: 'FW_6_5_1_8_2', options: ['BASE'] }));
    expect(capability('network.timing.st2110-21', 'live').catalog).toBe('hardware_missing');
    expect(capability('video.scopes', 'live').status).toBe('available');
  });

  it('REPLAY and DEMO', () => {
    expect(capability('network.capture', 'replay')).toEqual({ status: 'unavailable', reason: 'Not in the recording' });
    expect(capability('network.flows', 'replay').status).toBe('available');
    expect(capability('video.jxs', 'demo').status).toBe('available');
  });
});
