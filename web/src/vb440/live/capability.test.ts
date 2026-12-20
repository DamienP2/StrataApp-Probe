// Les instruments de la vue rapportés au catalogue : profil, option, machine, implémentation.
import { beforeEach, describe, expect, it } from 'vitest';
import { limitsOf, type CapabilityProfile, type CapsSnapshot, type Runtime as CapsRuntime } from '../../probe/caps';
import { ENTRIES, capability, setCapsSnapshot, setMachine, type Runtime } from './capability';

// Ce que déclare le serveur (src/caps/api.rs, server_runtime).
const STREAMS = ['ST2110-20', 'ST2110-22', 'ST2110-30', 'AES67', 'ST2110-31', 'ST2110-40', 'ST2110-41', 'TR-07', 'TR-08'];
const implemented: CapsRuntime['implemented'] = [
  { operation: 'detection', transports: STREAMS },
  { operation: 'analysis', transports: STREAMS },
  { operation: 'preview', transports: ['ST2110-20'], codecs: ['uncompressed'] },
  { operation: 'listen', transports: ['ST2110-30', 'AES67'], codecs: ['PCM'] },
  { operation: 'audio_measure', transports: ['ST2110-30', 'AES67'], codecs: ['PCM'] },
  {
    operation: 'decode',
    transports: ['ST2110-40'],
    codecs: ['anc:cdp', 'anc:cea608', 'anc:atc', 'anc:st352', 'anc:scte104', 'anc:afd', 'anc:st2031', 'anc:st2108', 'anc:op47', 'anc:edh', 'anc:service_id', 'anc:srlive'],
  },
  { operation: 'decode', transports: ['ST2110-31', 'ST2110-30', 'AES67'], codecs: ['anc:st337', 'anc:st337a', 'anc:sadm2116'] },
  { operation: 'decode', transports: ['ST2110-41'], codecs: ['anc:sadm2127'] },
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
const ALL: Runtime = { core: true, mxl: true, capture: { ok: true }, packets: { ok: true } };
const RAW = 'Capture needs the CAP_NET_RAW capability (strata-probe)';
const DPDK = 'ens2f0 is driven by DPDK: the kernel does not see its packets (hardware missing for per-packet timing)';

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

  it('per-packet timing: measured by the passive analyser', () => {
    for (const id of ['network.flows.iat', 'network.timing.st2110-21', 'packet.cloud', 'packet.differential'])
      expect(capability(id, 'live'), id).toMatchObject({ status: 'available', catalog: 'admissible' });
  });

  it('per-packet timing in DPDK / AF_XDP: hardware missing with the machine reason', () => {
    const rt: Runtime = { ...ALL, packets: { ok: false, reason: DPDK } };
    expect(capability('network.flows.iat', 'live', rt)).toEqual({ status: 'notMeasured', reason: DPDK, catalog: 'hardware_missing' });
    expect(capability('network.timing.st2110-21', 'live', rt)).toMatchObject({ status: 'notMeasured', reason: DPDK });
    for (const id of ['packet.cloud', 'packet.differential', 'anc.srlive', 'audio.sadm', 'audio.ed2'])
      expect(capability(id, 'live', rt), id).toMatchObject({ status: 'unavailable', catalog: 'hardware_missing', reason: DPDK });
    // Sans CAP_NET_RAW : le motif de la capture.
    expect(capability('network.timing.neighbors', 'live', { ...ALL, capture: { ok: false, reason: RAW } })).toMatchObject({ status: 'unavailable', reason: RAW });
  });

  it('capture without CAP_NET_RAW: hardware missing with the runtime reason', () => {
    const rt: Runtime = { ...ALL, capture: { ok: false, reason: RAW } };
    expect(capability('network.capture', 'live', rt)).toEqual({ status: 'unavailable', reason: RAW, catalog: 'hardware_missing' });
  });

  it('video without MXL', () => {
    expect(capability('video.scopes', 'live', { ...ALL, mxl: false })).toMatchObject({ status: 'unavailable', reason: 'MXL is not available' });
  });

  it('JPEG XS: option first, then the packets; the picture from MXL', () => {
    expect(capability('video.jxs', 'live')).toMatchObject({ status: 'unavailable', reason: 'Option JPEGXS-OPT is not active', catalog: 'option_missing' });
    setCapsSnapshot(snap({ ...BASE, options: ['BASE', 'JPEGXS-OPT'] }));
    expect(capability('video.jxs', 'live')).toMatchObject({ status: 'available', catalog: 'admissible' });
    expect(capability('video.jxs.image', 'live')).toMatchObject({ status: 'available' });
    expect(capability('video.jxs.image', 'live', { ...ALL, mxl: false })).toMatchObject({ status: 'unavailable', reason: 'The JPEG XS picture comes from the Core (MXL)' });
  });

  it('Dolby E / ED2: ST 337 and header read, audio decoding needs a licence; S-ADM and SR Live from the packets', () => {
    expect(capability('audio.ed2', 'live')).toMatchObject({ status: 'available', catalog: 'admissible' });
    expect(capability('audio.ed2.stream', 'live')).toMatchObject({ status: 'available' });
    expect(capability('audio.ed2.decode', 'live')).toMatchObject({ status: 'unavailable', reason: 'Dolby E / ED2 audio decoding needs a Dolby licence', catalog: 'hardware_missing' });
    expect(capability('audio.sadm', 'live')).toMatchObject({ status: 'available', catalog: 'admissible' });
    expect(capability('audio.sadm.41', 'live')).toMatchObject({ status: 'available', catalog: 'to_confirm' });
    expect(capability('anc.srlive', 'live')).toMatchObject({ status: 'available', catalog: 'to_confirm' });
    expect(capability('anc.packets.decoded', 'live')).toMatchObject({ status: 'available' });
  });

  it('interface functions and PTP neighbours: available', () => {
    for (const id of ['video.canvas', 'anc.widgets', 'network.timing.neighbors']) expect(capability(id, 'live')).toMatchObject({ status: 'available' });
  });

  it('nothing is left not implemented', () => {
    for (const id of Object.keys(ENTRIES)) expect(capability(id, 'live').status, id).not.toBe('notImplemented');
  });

  it('firmware profile: same verdicts on the measured instruments', () => {
    setCapsSnapshot(snap({ document: 'FW_6_5_1_8_2', options: ['BASE'] }));
    expect(capability('network.timing.st2110-21', 'live').catalog).toBe('admissible');
    expect(capability('audio.ed2', 'live').status).toBe('available');
    expect(capability('video.scopes', 'live').status).toBe('available');
  });

  it('REPLAY and DEMO', () => {
    expect(capability('network.capture', 'replay')).toEqual({ status: 'unavailable', reason: 'Not in the recording' });
    expect(capability('network.flows', 'replay').status).toBe('available');
    expect(capability('video.jxs', 'demo').status).toBe('available');
  });
});
