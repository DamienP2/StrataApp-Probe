// Un faux Core pour les tests de la vue instrument : une source ST 2110 redondante (vidéo, son),
// dont les compteurs avancent chaque seconde comme ceux de MTL, une source SDI sans flux IP, une
// source réseau jamais reliée à Probe, et le PTP verrouillé. `loss()` ajoute une perte sur Secondary (rattrapée par Primary).
const http = require('node:http');

function fakeCore() {
  const t0 = Date.now();
  let extraLost = 0;
  const flows = [
    { id: 'cam1', name: 'CAM 1', standard: '2110-20', essence: 'video', red: '239.0.20.53:50020', blue: '239.1.20.53:50020', pps: 259_000, mbps: 2600 },
    { id: 'cam1a', name: 'CAM 1 A', standard: '2110-30', essence: 'audio', red: '239.0.20.55:50040', blue: '239.1.20.55:50040', pps: 1000, mbps: 9.6 },
  ];
  const status = (key) => {
    const s = (Date.now() - t0) / 1000;
    if (key !== '2110in/cam1') return { source: { key, label: 'SDI 1' }, ptp: { running: true, locked: true, domain: 127, portState: 'SLAVE', grandmaster: '00:90:f9:ff:fe:34:8f:7d', offsetNs: 9.5, pathDelayNs: 812.0 } };
    return {
      source: { key, label: 'CAM 1' },
      ptp: { running: true, locked: true, domain: 127, portState: 'SLAVE', grandmaster: '00:90:f9:ff:fe:34:8f:7d', offsetNs: 8 + Math.sin(s) * 3, pathDelayNs: 812 + Math.cos(s) * 2, jitterNs: 2.1, by: 'ptp4l' },
      ip: {
        redundant: true,
        flows: flows.map((f) => {
          const n = Math.floor(s * f.pps);
          const lostB = f.id === 'cam1' ? extraLost : 0;
          return {
            id: f.id,
            name: f.name,
            standard: f.standard,
            essence: f.essence,
            red: f.red,
            blue: f.blue,
            io: { state: 'running', format: f.essence === 'video' ? '1080p50' : null, packets: n, lost: lostB, unrecovered: 0, legs: [{ packets: n, lost: 0, mbps: f.mbps }, { packets: n - lostB, lost: lostB, mbps: f.mbps }], rtpLateUs: 1233.4, mbps: f.mbps, pps: f.pps, wrongSsrc: 0, wrongPt: 0, redundant: n },
          };
        }),
      },
    };
  };
  const sources = [
    { key: '2110in/cam1', label: 'CAM 1', kind: '2110', way: 'in', video: '2110/cam1', audio: ['2110/cam1a'], data: null },
    { key: 'sdi/0/1', label: 'SDI 1', kind: 'sdi', way: 'in', video: 'sdi/0/1', audio: ['sdi/0/1/audio'], data: null },
    // Pas reliée à Probe : il ne la montre pas.
    { key: 'stream-in/lyon', label: 'LYON', kind: 'stream', way: 'in', video: 'stream-in/lyon', audio: [], data: null },
  ];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (v) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(v));
    };
    if (u.pathname === '/api/sources') return json({ sources, mxl: null });
    if (u.pathname === '/api/sources/status') return json(status(u.searchParams.get('source')));
    if (u.pathname === '/api/hardware/shared') return json({ clock: { timezone: 'Europe/Paris' } });
    res.writeHead(404);
    res.end('{}');
  });
  return {
    server,
    loss: (n = 3) => (extraLost += n),
    listen: (port) => new Promise((r) => server.listen(port, '127.0.0.1', r)),
    close: () =>
      new Promise((r) => {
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
