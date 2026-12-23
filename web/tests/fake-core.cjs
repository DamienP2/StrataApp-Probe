// Un faux Core pour les tests de la vue instrument : une source ST 2110 redondante (vidéo, son,
// données), dont les compteurs avancent chaque seconde comme ceux de MTL, une source de chaque
// autre type sans flux IP (SDI, NDI, flux TS en SRT avec son EPG, flux UDP, mire), une source
// coupée, plus de 100 sources en veille (`many`), et le PTP verrouillé. Comme le vrai : lire l'état
// d'une source en veille la réveille, elle se rendort (ici après 4 s) quand on ne la lit plus. `loss()` ajoute une perte sur
// Secondary (rattrapée par Primary).
// Les paquets de la source sont aussi émis pour de vrai en multicast sur la boucle locale (les
// interfaces média du Core sont `lo`) : l'analyseur passif de Probe les mesure (IAT, ST 2110-21,
// nuages, écart entre chemins, ANC), et un maître PTP voisin y envoie ses Announce.
const http = require('node:http');
const dgram = require('node:dgram');

/** Les paquets synthétiques : vidéo (40 paquets par image à 50 i/s), son (1 ms), ANC (une fois par
 *  image : timecode ATC et un paquet hors registre), Announce PTP. Secondary part avant Primary. */
function sender(flows) {
  const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let timer = null;
  const seq = new Map();
  const rtp = (pt, id, ts, marker, payload) => {
    const n = ((seq.get(id) ?? 0) + 1) & 0xffff;
    seq.set(id, n);
    const h = Buffer.alloc(12);
    h[0] = 0x80;
    h[1] = (marker ? 0x80 : 0) | pt;
    h.writeUInt16BE(n, 2);
    h.writeUInt32BE(ts >>> 0, 4);
    h.writeUInt32BE(0x1234 + pt, 8);
    return Buffer.concat([h, payload]);
  };
  const out = (addr, b) => {
    const [ip, port] = addr.split(':');
    s.send(b, Number(port), ip);
  };
  // RFC 8331 : les paquets ST 291 (DID, SDID, ligne, UDW) en mots de 10 bits.
  const w10 = (v) => {
    let p = 0;
    for (let i = 0; i < 8; i++) p ^= (v >> i) & 1;
    return v | (p << 8) | ((1 - p) << 9);
  };
  const anc = (pk) => {
    const bits = [];
    const put = (v, n) => {
      for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1);
    };
    for (const [did, sdid, line, udw] of pk) {
      put(0, 1);
      put(line, 11);
      put(0xfff, 12);
      put(0, 1);
      put(0, 7);
      const words = [w10(did), w10(sdid), w10(udw.length), ...udw.map(w10)];
      let sum = 0;
      for (const w of words) {
        put(w, 10);
        sum += w & 0x1ff;
      }
      sum &= 0x1ff;
      put(sum | ((1 - ((sum >> 8) & 1)) << 9), 10);
      while (bits.length % 32) bits.push(0);
    }
    const body = Buffer.alloc(bits.length / 8);
    bits.forEach((b, i) => b && (body[i >> 3] |= 1 << (7 - (i % 8))));
    const head = Buffer.from([0, 1, 0, 0, pk.length, 0, 0, 0]);
    head.writeUInt16BE(body.length, 2);
    return Buffer.concat([head, body]);
  };
  const tc = (t) => {
    const d = new Date(t);
    const f = Math.floor((t % 1000) / 40);
    const digits = [f % 10, Math.floor(f / 10), d.getUTCSeconds() % 10, Math.floor(d.getUTCSeconds() / 10), d.getUTCMinutes() % 10, Math.floor(d.getUTCMinutes() / 10), d.getUTCHours() % 10, Math.floor(d.getUTCHours() / 10)];
    const u = new Array(16).fill(0);
    digits.forEach((x, i) => (u[i * 2] = x << 4));
    return u;
  };
  const announce = (seqId) => {
    const p = Buffer.alloc(64);
    p[0] = 0x0b;
    p[1] = 2;
    p.writeUInt16BE(64, 2);
    p[4] = 127;
    Buffer.from([0x00, 0x90, 0xf9, 0xff, 0xfe, 0x34, 0x8f, 0x7d]).copy(p, 20);
    p.writeUInt16BE(1, 28);
    p.writeUInt16BE(seqId & 0xffff, 30);
    p[33] = 0xfe;
    p.writeInt16BE(37, 44);
    p[47] = 128;
    p[48] = 6;
    p[49] = 0x21;
    p.writeUInt16BE(0x4e5d, 50);
    p[52] = 128;
    Buffer.from([0x00, 0x90, 0xf9, 0xff, 0xfe, 0x34, 0x8f, 0x7d]).copy(p, 53);
    p.writeUInt16BE(0, 61);
    p[63] = 0x20;
    return p;
  };
  let frame = 0;
  const tick = () => {
    const now = Date.now();
    const k = Math.floor(now / 20);
    if (k === frame) return;
    frame = k;
    for (const f of flows) {
      const paths = [f.blue, f.red];
      if (f.essence === 'video') {
        const ts = k * 1800;
        for (let j = 0; j < 40; j++) {
          const b = rtp(96, f.id, ts, j === 39, Buffer.alloc(200, j));
          for (const a of paths) out(a, b);
        }
      } else if (f.essence === 'audio') {
        for (let j = 0; j < 20; j++) {
          const b = rtp(97, f.id, k * 960 + j * 48, false, Buffer.alloc(288));
          for (const a of paths) out(a, b);
        }
      } else {
        const b = rtp(100, f.id, k * 1800, true, anc([[0x60, 0x60, 9, tc(now)], [0x51, 0x51, 12, [1, 2, 3, 4, 5]]]));
        for (const a of paths) out(a, b);
      }
    }
    if (k % 12 === 0) out('224.0.1.129:320', announce(k / 12));
  };
  return {
    start: () =>
      new Promise((r) =>
        s.bind(0, '127.0.0.1', () => {
          s.setMulticastInterface('127.0.0.1');
          s.setMulticastLoopback(true);
          s.setMulticastTTL(1);
          timer = setInterval(tick, 4);
          r();
        }),
      ),
    stop: () => {
      clearInterval(timer);
      try {
        s.close();
      } catch {
        /* déjà fermée */
      }
    },
  };
}

function fakeCore({ many = 0, empty = false } = {}) {
  const t0 = Date.now();
  let extraLost = 0;
  let gone = 0;
  const flows = [
    { id: 'cam1', name: 'CAM 1', standard: '2110-20', essence: 'video', red: '239.0.20.53:50020', blue: '239.1.20.53:50020', pps: 259_000, mbps: 2600 },
    { id: 'cam1a', name: 'CAM 1 A', standard: '2110-30', essence: 'audio', red: '239.0.20.55:50040', blue: '239.1.20.55:50040', pps: 1000, mbps: 9.6 },
    { id: 'cam1d', name: 'CAM 1 ANC', standard: '2110-40', essence: 'data', red: '239.0.20.57:50060', blue: '239.1.20.57:50060', pps: 50, mbps: 0.1 },
  ];
  const pk = sender(flows);
  const status = (key) => {
    const s = (Date.now() - t0) / 1000;
    const ptp = { running: true, locked: true, domain: 127, portState: 'SLAVE', grandmaster: '00:90:f9:ff:fe:34:8f:7d', offsetNs: 9.5, pathDelayNs: 812.0 };
    const frames = Math.floor(s * 25);
    if (key === 'sdi/0/1') return { source: { key, label: 'SDI 1' }, ptp, timecode: '10:00:00:00' };
    if (key === 'ndi-in/GFX') return { source: { key, label: 'GFX' }, ptp, receiver: { state: 'running', format: '1080p25', frames, fps: 25, channels: 2, repeated: 0 } };
    if (key === 'pattern/bars') return { source: { key, label: 'MIRE' }, ptp };
    if (key === 'stream-in/paris' || key === 'stream-in/udp') {
      // Un flux TS : SRT reçu par le Core (son lien), ou UDP multicast ; son service et son EPG.
      const srt = key === 'stream-in/paris' ? { mode: 'caller', state: 'connected', peer: '10.0.0.1:9000', connections: 1, rttMs: 12, rateMbps: 8.1, linkMbps: 900, latencyMs: 120, bufferMs: 118, received: frames * 60, lost: 0, retransmitted: 0, dropped: 0, belated: 0, undecrypted: 0, history: [] } : null;
      const start = Math.floor(Date.now() / 1000 / 3600) * 3600;
      return {
        source: { key },
        ptp,
        settling: false,
        stream: {
          state: 'running',
          source: ['Video: h264 (High), yuv420p, 1920x1080, 25 fps', 'Audio: aac, 48000 Hz, stereo'],
          format: '1080i25',
          frames,
          fps: 25,
          audio: true,
          decoder: 'cpu',
          restarts: 0,
          bufferMs: 400,
          repeated: 0,
          dropped: 0,
          service: 'France Info',
          provider: 'Strata Test',
          epg: { now: { name: 'Le Journal', text: 'Les titres de l’actualité', start, duration: 3600 }, next: { name: 'La Météo', text: '', start: start + 3600, duration: 600 } },
          srt,
        },
      };
    }
    if (key !== '2110in/cam1') return { source: { key, label: 'SDI 1' }, ptp };
    return {
      source: { key, label: 'CAM 1' },
      ptp: { running: true, locked: true, domain: 127, portState: 'SLAVE', grandmaster: '00:90:f9:ff:fe:34:8f:7d', offsetNs: 8 + Math.sin(s) * 3, pathDelayNs: 812 + Math.cos(s) * 2, jitterNs: 2.1, by: 'ptp4l' },
      ip: {
        redundant: true,
        flows: flows.map((f) => {
          const n = Math.floor(s * f.pps);
          const lostB = f.id === 'cam1' ? extraLost : 0;
          const both = f.id === 'cam1' ? gone : 0;
          return {
            id: f.id,
            name: f.name,
            standard: f.standard,
            essence: f.essence,
            red: f.red,
            blue: f.blue,
            io: { state: 'running', format: f.essence === 'video' ? '1080p50' : null, packets: n, lost: lostB + both, unrecovered: both, legs: [{ packets: n, lost: both, mbps: f.mbps }, { packets: n - lostB, lost: lostB, mbps: f.mbps }], rtpLateUs: 1233.4, mbps: f.mbps, pps: f.pps, wrongSsrc: 0, wrongPt: 0, redundant: n },
          };
        }),
      },
    };
  };
  const sources = [
    { key: '2110in/cam1', label: 'CAM 1', kind: '2110', way: 'in', video: '2110/cam1', audio: ['2110/cam1a'], data: null },
    { key: 'sdi/0/1', label: 'SDI 1', kind: 'sdi', way: 'in', video: 'sdi/0/1', audio: ['sdi/0/1/audio'], data: null },
    { key: 'ndi-in/GFX', label: 'GFX', kind: 'ndi', way: 'in', video: 'ndi-in/GFX', audio: ['ndi-in/GFX/audio'], data: null, onDemand: true },
    { key: 'stream-in/paris', label: 'PARIS', kind: 'stream', way: 'in', video: 'stream-in/paris', audio: ['stream-in/paris/audio'], data: null, relay: 'tcp://127.0.0.1:1' },
    { key: 'stream-in/udp', label: 'MULTICAST', kind: 'stream', way: 'in', video: 'stream-in/udp', audio: [], data: null, raw: 'tcp://127.0.0.1:1' },
    { key: 'pattern/bars', label: 'MIRE', kind: 'pattern', way: 'in', video: 'pattern/bars', audio: ['pattern/bars/audio'], data: null },
    // Coupée dans le Core : montrée avec `all=1`, jamais réveillée.
    { key: 'stream-in/lyon', label: 'LYON', kind: 'stream', way: 'in', video: 'stream-in/lyon', audio: [], data: null, off: true, protocol: 'srt' },
    { key: 'plugin/air/B', label: 'Air · Player B', kind: 'mxl', way: 'app', app: 'Air', video: 'air/B', audio: ['air/B/audio'], data: null, idle: true },
  ];
  sources.find((s) => s.key === 'stream-in/paris').protocol = 'srt';
  sources.find((s) => s.key === 'stream-in/udp').protocol = 'udp';
  const KINDS = [['2110in/s', '2110', '2110'], ['sdi/1/', 'sdi', 'sdi'], ['ndi-in/N', 'ndi', 'ndi'], ['stream-in/r', 'stream', 'stream-in']];
  for (let i = 1; i <= many; i++) {
    const [pre, kind, flow] = KINDS[i % KINDS.length];
    sources.push({ key: `${pre}${i}`, label: `SRC ${i}`, kind, way: 'in', video: `${flow}/v${i}`, audio: [`${flow}/a${i}`], data: null, idle: i % 3 !== 0, protocol: kind === 'stream' ? 'hls' : undefined });
  }
  const read = new Map();
  /** Les états demandés depuis le départ, par source. */
  const reads = new Map();
  const stateOf = (s) => {
    if (s.off) return 'off';
    if (!s.idle) return 'active';
    const r = read.get(s.key);
    if (!r || Date.now() - r.last > 4000) return 'standby';
    return Date.now() - r.first < 1500 ? 'warming' : 'active';
  };
  const shown = () => sources.map(({ idle, off, ...s }) => ({ ...s, state: stateOf({ idle, off, ...s }), enabled: !off, standby: stateOf({ idle, off, ...s }) === 'standby' }));
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (v) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(v));
    };
    const all = u.searchParams.get('all') === '1';
    if (u.pathname === '/api/sources') return json({ sources: empty ? [] : shown().filter((s) => all || s.state !== 'off'), mxl: null });
    if (u.pathname === '/api/sources/status') {
      const key = u.searchParams.get('source');
      const s = sources.find((x) => x.key === key);
      if (!s || (s.off && !all)) {
        res.writeHead(404);
        return res.end('no such source');
      }
      const was = stateOf(s);
      read.set(key, { first: was === 'standby' ? Date.now() : (read.get(key)?.first ?? Date.now()), last: Date.now() });
      reads.set(key, (reads.get(key) ?? 0) + 1);
      return json({ ...status(key), ...(stateOf(s) === 'warming' ? { settling: true } : {}) });
    }
    if (u.pathname === '/api/hardware/shared') return json({ clock: { timezone: 'Europe/Paris' }, network: { media1: { interface: 'lo' }, media2: { interface: 'lo' }, ptp: { interface: 'lo' } } });
    res.writeHead(404);
    res.end('{}');
  });
  return {
    server,
    loss: (n = 3) => (extraLost += n),
    /** Perdus sur les deux réseaux. */
    lose: (n = 3) => ((extraLost += n), (gone += n)),
    fill: () => (empty = false),
    total: () => sources.length,
    reads: () => [...reads.keys()],
    clearReads: () => reads.clear(),
    state: (key) => stateOf(sources.find((s) => s.key === key)),
    listen: (port) => new Promise((r) => server.listen(port, '127.0.0.1', r)).then(pk.start),
    close: () =>
      new Promise((r) => {
        pk.stop();
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
}

module.exports = { fakeCore };
if (require.main === module) {
  const c = fakeCore();
  void c.listen(Number(process.argv[2] ?? 18080)).then(() => console.log('fake Core ready'));
}
