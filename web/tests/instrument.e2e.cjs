// Parcours de la vue instrument dans le vrai plugin : strata-probe (binaire release, interface
// embarquée) branché sur un faux Core (fake-core.cjs), piloté par Playwright (Chromium).
//   node tests/instrument.e2e.cjs [chemin du binaire]
// Vérifie : Probe en DEMO (source de test, STRATA_PROBE_DEMO=1) identique à la maquette
// (docs/maquettes/vb440.html, au pixel, chaque écran), LIVE à la même géométrie que la DEMO, LIVE
// avec mesures du Core et de l'analyseur passif (IAT, ST 2110-21, voisins PTP, nuages, ANC, sur
// les paquets que le faux Core émet en boucle locale), pas de DEMO dans l'appli, perte sur
// Secondary, LIVE sans données, capture et téléchargement du pcap, Core puis backend coupés →
// mesures périmées (§7 scénario 8).
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { fakeCore } = require('./fake-core.cjs');

const BIN = process.argv[2] ?? path.resolve(__dirname, '../../../../../target/release/strata-probe');
const MAQUETTE = path.resolve(__dirname, '../../docs/maquettes/vb440.html');
/** Les écrans comparés à la maquette : [onglet, sous-onglet]. */
const SCREENS = [
  ['status', ''],
  ['network', 'flows'],
  ['network', 'capture'],
  ['network', 'timing'],
  ['network', 'events'],
  ['packet', ''],
  ['video', ''],
  ['audio', ''],
  ['anc', ''],
];
/** Les cases qui doivent tomber au même pixel en DEMO et en LIVE. */
const FRAME = ['.vb-top', '.vb-tabs', '.vb-left', '.vb-right', '.vb-svcbar', '.vb-subhead', '.vb-pic', '.vb-vu'];
const CORE = 18090;
const PROBE = 18131;
const SHOTS = process.env.SHOTS;
let failed = 0;
let passed = 0;
const ok = (name, cond, extra = '') => {
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
/** Ouvre une source par la barre du bas : son type, puis elle dans la liste. */
const FAMILY = { '2110in': '2110', sdi: 'SDI', 'ndi-in': 'NDI', 'stream-in': 'IP', pattern: 'Mire', plugin: 'Air' };
const tab = (page, f) => page.click(`.vb-svctypes button:has(span:text-is("${f}"))`);
async function pick(page, key) {
  await tab(page, FAMILY[key.split('/')[0]]);
  await page.click(`.vb-svclist button[data-source="${key}"]`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(f, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (await f()) return true;
    } catch {
      /* encore */
    }
    await sleep(200);
  }
  return false;
}

(async () => {
  const core = fakeCore({ many: 110, empty: true });
  await core.listen(CORE);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-e2e-'));
  const probe = spawn(BIN, [], { env: { ...process.env, STRATA_PROBE_DEV: '1', STRATA_CORE_URL: `http://127.0.0.1:${CORE}`, STRATA_APP_BIND: `127.0.0.1:${PROBE}`, STRATA_APP_DATA: data, RUST_LOG: 'warn' }, stdio: ['ignore', 'inherit', 'inherit'] });
  const base = `http://127.0.0.1:${PROBE}`;
  // La source DEMO (celle de la maquette) n'existe que pour les tests : un second Probe l'ouvre.
  const demoData = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-e2e-demo-'));
  const demoProbe = spawn(BIN, [], { env: { ...process.env, STRATA_PROBE_DEV: '1', STRATA_PROBE_DEMO: '1', STRATA_CORE_URL: `http://127.0.0.1:${CORE}`, STRATA_APP_BIND: `127.0.0.1:${PROBE + 1}`, STRATA_APP_DATA: demoData, RUST_LOG: 'warn' }, stdio: ['ignore', 'inherit', 'inherit'] });
  const demoBase = `http://127.0.0.1:${PROBE + 1}`;
  ok('backend up', await until(async () => (await fetch(`${base}/api/me`)).ok && (await fetch(`${demoBase}/api/me`)).ok));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const shot = async (n) => SHOTS && page.screenshot({ path: path.join(SHOTS, `${n}.png`) });
  try {
    // ---------- La maquette est Probe en DEMO ----------
    // Horloge DEMO figée (?paused) : le vrai plugin en DEMO et la maquette, comparés au pixel.
    const cmp = await browser.newPage();
    const pct = (a, b) =>
      cmp.evaluate(
        async ([x, y]) => {
          const load = (s) => new Promise((r) => Object.assign(new Image(), { onload: (e) => r(e.target), src: `data:image/png;base64,${s}` }));
          const [ia, ib] = await Promise.all([load(x), load(y)]);
          if (ia.width !== ib.width || ia.height !== ib.height) return 100;
          const px = (im) => {
            const c = Object.assign(document.createElement('canvas'), { width: im.width, height: im.height }).getContext('2d');
            c.drawImage(im, 0, 0);
            return c.getImageData(0, 0, im.width, im.height).data;
          };
          const [da, db] = [px(ia), px(ib)];
          let n = 0;
          for (let i = 0; i < da.length; i += 4) if (Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2])) > 16) n++;
          return (n / (da.length / 4)) * 100;
        },
        [a.toString('base64'), b.toString('base64')],
      );
    const view = async (url) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p = await ctx.newPage();
      p.on('pageerror', (e) => errors.push(String(e)));
      await p.goto(url);
      await p.waitForSelector('.vb');
      await p.evaluate(() => document.fonts.ready);
      return p;
    };
    const rects = (p) => p.evaluate((sel) => sel.map((s) => document.querySelector(s)?.getBoundingClientRect().toJSON() ?? null), FRAME);
    // ---------- Aucune source : la vue de la maquette, sans valeur, « Aucune source » ----------
    {
      const [n, d] = await Promise.all([view(`${base}/?tab=network&sub=flows#probe`), view(`${demoBase}/?mode=demo&tab=network&sub=flows&paused#probe`)]);
      await sleep(1500);
      ok('no source: « No source », nothing else', /^(Aucune source|No source)$/.test(((await n.textContent('.vb-svc-name')) ?? '').trim()) && (await n.$$('.vb-flow')).length === 0 && (await n.$$('.vb-svcbar button')).length === 0, await n.textContent('.vb-svc-name'));
      const [rd, rn] = await Promise.all([rects(d), rects(n)]);
      const off = FRAME.filter((_, i) => (rd[i] === null) !== (rn[i] === null) || (rd[i] && ['x', 'y', 'width', 'height'].some((k) => Math.abs(rd[i][k] - rn[i][k]) > 1)));
      ok('no source: geometry of the mockup', off.length === 0, off.join(' '));
      for (const x of [n, d]) await x.context().close();
    }
    // ---------- Toutes les sources du Core, inactives comprises ----------
    core.fill();
    const list = async () => (await fetch(`${base}/api/sources`)).json();
    ok('every source listed', await until(async () => (await list()).sources.length === core.total()), `${(await list()).sources.length} / ${core.total()}`);
    const st0 = (await list()).states;
    ok('each with its state', st0['2110in/cam1'] === 'active' && st0['sdi/1/1'] === 'standby' && st0['stream-in/lyon'] === 'off');
    // ---------- Le générateur : sa sortie dans le Routage, sa page ----------
    ok('the test pattern is an output', (await (await fetch(`${base}/strata/outputs`)).json()).channels[0].flow === 'probe/test');
    {
      const g = await view(`${base}/#generator`);
      await g.waitForSelector('.gn-bar .st-btn');
      ok('generator: no return, no start', await g.isDisabled('.gn-go'));
      ok('generator: seven faults, off', (await g.$$('.gn-faults button:disabled')).length === 7);
      const r = await fetch(`${base}/api/generator`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: '2110in/cam1', running: true }) });
      ok('generator: MXL asked for', r.status === 400 && /MXL/.test(await r.text()));
      ok('generator: the return is kept', await until(async () => !(await g.isDisabled('.gn-go'))));
      await g.context().close();
    }
    {
      const inputs = async () => (await (await fetch(`${base}/strata/inputs`)).json()).inputs;
      const put = (id, source) => fetch(`${base}/strata/inputs/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source }) });
      const gen = async () => (await (await fetch(`${base}/api/generator`)).json()).source;
      const one = await inputs();
      ok('the return is the only input in the Core', one.length === 1 && one[0].id === 'return' && one[0].monitor && one[0].source === '2110in/cam1', JSON.stringify(one));
      ok('the Core changes the return', (await put('return', 'sdi/1/1')).status === 204 && (await gen()) === 'sdi/1/1' && (await inputs())[0].source === 'sdi/1/1');
      ok('the Core unplugs it', (await put('return', '')).status === 204 && (await gen()) === '' && (await inputs())[0].source === '');
      ok('no other input', (await put('x', 'sdi/1/1')).status === 404);
      await put('return', 'gone/1');
      ok('a source gone from the Core is no input', (await inputs())[0].source === '');
      await put('return', '2110in/cam1');
    }
    await fetch(`${base}/api/analyze/overview`);
    ok('listing wakes nothing', core.reads().length === 0, core.reads().join());
    const types = (await (await fetch(`${base}/api/sources`)).json()).types;
    ok('stream types from the Core', types['stream-in/paris'] === 'SRT' && types['stream-in/udp'] === 'UDP', JSON.stringify(types));
    for (const [tab, sub] of SCREENS) {
      const qs = `tab=${tab}${sub ? `&sub=${sub}` : ''}&paused`;
      const name = `${tab}${sub ? `-${sub}` : ''}`;
      const [m, d] = await Promise.all([view(`file://${MAQUETTE}?${qs}`), view(`${demoBase}/?mode=demo&${qs}#probe`)]);
      await sleep(1200);
      const [sm, sd] = await Promise.all([m.screenshot(), d.screenshot()]);
      const p = await pct(sm, sd);
      ok(`DEMO = maquette: ${name}`, p < 1, `${p.toFixed(2)} % of pixels differ`);
      if (SHOTS) {
        fs.writeFileSync(path.join(SHOTS, `maquette-${name}.png`), sm);
        fs.writeFileSync(path.join(SHOTS, `demo-${name}.png`), sd);
      }
      // LIVE : les mêmes cases, au même endroit.
      const l = await view(`${base}/?mode=live&${qs}#probe`);
      await sleep(1500);
      const [rd, rl] = await Promise.all([rects(d), rects(l)]);
      const off = FRAME.filter((_, i) => (rd[i] === null) !== (rl[i] === null) || (rd[i] && ['x', 'y', 'width', 'height'].some((k) => Math.abs(rd[i][k] - rl[i][k]) > 1)));
      ok(`LIVE geometry = DEMO: ${name}`, off.length === 0, off.join(' '));
      for (const x of [m, d, l]) await x.context().close();
    }
    await cmp.close();
    demoProbe.kill('SIGTERM');
    const t0 = Date.now();
    await page.goto(`${base}/#probe`);
    // ---------- LIVE, avec mesures ----------
    await page.waitForSelector('.vb[data-provenance="LIVE"]');
    ok('LIVE by default', (await page.textContent('.vb-prov-btn')).includes('LIVE'));
    ok('six rows (3 flows × 2 paths)', await until(async () => (await page.$$('.vb-flow')).length === 6));
    ok('flows say their type', (await page.textContent('.vb-flow[data-flow="cam1/Primary"] .vb-type')).includes('2110-20'));
    ok('OK badges once measured', await until(async () => (await page.textContent('.vb-flow[data-flow="cam1/Primary"] .vb-badge')).includes('OK')));
    await page.click('.vb-flow[data-flow="cam1/Primary"] .vb-flow-row');
    const cell = async (label) => page.evaluate((l) => [...document.querySelectorAll('.vb-flow.open .vb-meas > div')].find((d) => d.querySelector('label')?.textContent === l)?.querySelector('.v')?.textContent ?? null, label);
    ok('bitrate from the Core', await until(async () => /2\.60\s?Gbps/.test((await cell('Avg bitrate')) ?? '')), await cell('Avg bitrate'));
    ok('IAT measured by Probe', await until(async () => /^\d[\d.]*\s?µs$/.test((await cell('Avg IAT')) ?? '')), await cell('Avg IAT'));
    ok('TTL and source from the packets', (await cell('IP TTL')) === '1' && (await cell('IP source')) === '127.0.0.1', `${await cell('IP TTL')} ${await cell('IP source')}`);
    ok('delay with PTP locked', /1\.233\s?ms/.test((await cell('Avg delay')) ?? ''), await cell('Avg delay'));
    ok('no DEMO figures in LIVE', !(await page.content()).includes('MCR PGM'));
    ok('LIVE: only the open source is read', core.reads().join() === '2110in/cam1', core.reads().join());
    await shot('live-flows');
    // Une perte sur Secondary, rattrapée par Primary.
    core.loss(3);
    ok('Secondary shows Errors', await until(async () => (await page.textContent('.vb-flow[data-flow="cam1/Secondary"] .vb-badge')).includes('Errors')));
    ok('Primary stays OK', (await page.textContent('.vb-flow[data-flow="cam1/Primary"] .vb-badge')).includes('OK'));
    await page.click('.vb-tabs button:has-text("Status")');
    core.loss(3);
    ok('Status: output recovered', await until(async () => (await page.textContent('.vb-st-ess tr[data-essence="video"]')).includes('Recovered')));
    await shot('live-status');
    // Une seule règle : rattrapée = avertissement, perdue = erreur, remise à zéro = plus rien.
    const health = async () => (await (await fetch(`${base}/api/analyze/state?source=2110in%2Fcam1`)).json()).health;
    const tabDot = (name) => page.evaluate((n) => [...document.querySelectorAll('.vb-tabs button')].find((b) => b.textContent.startsWith(n))?.querySelector('.dot')?.className ?? 'none', name);
    ok('recovered loss: a warning', (await health()) === 'warn' && (await until(async () => (await tabDot('Status')) === 'dot warn')), await tabDot('Status'));
    core.lose(5);
    ok('real loss: an error', (await until(async () => (await health()) === 'error')) && (await until(async () => (await tabDot('Network')) === 'dot bad')), await tabDot('Network'));
    await page.click('.vb-tabs button:has-text("Network")');
    ok('losses: last 5 min, total beside', await until(async () => /^\d+\/ \d+$/.test((await cell('Packet loss')) ?? '')), await cell('Packet loss'));
    await shot('live-loss');
    await page.click('.vb-zero');
    ok('reset: losses gone at once', await until(async () => (await cell('Packet loss')) === '0', 4000), await cell('Packet loss'));
    ok('reset: flow and tabs OK', await until(async () => (await page.textContent('.vb-flow[data-flow="cam1/Secondary"] .vb-badge')).includes('OK') && (await tabDot('Status')) === 'none' && (await tabDot('Network')) === 'none' && (await health()) === 'ok', 6000), `${await health()} ${await tabDot('Status')}`);
    await page.click('.vb-tabs button:has-text("Status")');
    await page.click('.vb-tabs button:has-text("Video")');
    ok('Video without MXL: same instrument, reason on hover', ((await page.getAttribute('.vbv', 'title')) ?? '').includes('MXL is not available'));
    await page.click('.vb-tabs button:has-text("Network")');
    await page.click('.vb-subhead button:has-text("Timing")');
    ok('Timing: PTP locked from the Core', await until(async () => /Follow[\s\S]*00:90:f9:ff:fe:34:8f:7d/.test(await page.textContent('.vb-timing'))));
    ok('Timing: neighbour clock heard', await until(async () => /Synchronized \(6\)/.test(await page.textContent('.vb-nb')), 15000), await page.textContent('.vb-nb tbody'));
    ok('Timing: ST 2110-21 measured', await until(async () => (await page.$$eval('.vb-t21 tbody tr', (l) => l.map((r) => r.children[2]?.textContent)))[0] !== '–'));
    // ---------- Analyseur passif, horloges voisines, essences, Canvas, widgets ----------
    const rt0 = await (await fetch(`${base}/api/instrument/runtime`)).json();
    const pk = await (await fetch(`${base}/api/instrument/packets?source=${encodeURIComponent('2110in/cam1')}&cloud=cam1`)).json();
    ok('packets: LIVE, available or with its reason', pk.provenance === 'LIVE' && Array.isArray(pk.legs) && (pk.available || typeof pk.reason === 'string') && pk.available === rt0.packets?.ok, pk.reason ?? `${pk.legs.length} legs`);
    ok('packets: one leg per flow and path', !pk.available || (await until(async () => (await (await fetch(`${base}/api/instrument/packets?source=2110in%2Fcam1`)).json()).legs.length === 6)));
    const ess = await (await fetch(`${base}/api/instrument/essences?source=${encodeURIComponent('2110in/cam1')}`)).json();
    ok('essences: LIVE, Dolby audio needs a licence', ess.provenance === 'LIVE' && ess.dolbyAudio?.decoded === false && /licence/.test(ess.dolbyAudio.reason));
    const nb = await (await fetch(`${base}/api/instrument/ptp/neighbors`)).json();
    ok('PTP neighbours: LIVE table', nb.provenance === 'LIVE' && Array.isArray(nb.clocks));
    const layouts = { layouts: [{ id: 'l1', name: 'Quad', cols: 2, rows: 2, tiles: [{ id: 't1', x: 0, y: 0, w: 1, h: 1, kind: 'preview', svc: '2110in/cam1' }] }] };
    const put = await fetch(`${base}/api/instrument/canvas`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(layouts) });
    const got = await (await fetch(`${base}/api/instrument/canvas`)).json();
    ok('Canvas: layouts saved per user', put.ok && got.layouts?.[0]?.name === 'Quad', String(put.status));
    const bad = await fetch(`${base}/api/instrument/canvas`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ layouts: [{ id: 'x', name: 'x', cols: 1, rows: 1, tiles: [{ id: 't1', x: 3, y: 0, w: 1, h: 1, kind: 'preview', svc: 's' }] }] }) });
    ok('Canvas: tile outside the grid refused', bad.status === 400, String(bad.status));
    const mod = await fetch(`${base}/jsapi/jsapi.mjs`);
    ok('Widgets: JS module served', mod.ok && /javascript/.test(mod.headers.get('content-type') ?? '') && (await mod.text()).includes('export class Widget'));
    const ws = await (await fetch(`${base}/api/instrument/widgets`)).json();
    ok('Widgets: services listed', Array.isArray(ws.services) && ws.services.some((x) => x.key === '2110in/cam1'));
    await shot('live-timing');
    // Les vues sur l'analyseur passif : nuage et écart entre chemins, ANC, SR Live, widgets.
    await page.click('.vb-tabs button:has-text("Packet Flow")');
    ok('Packet Flow: path differential measured', await until(async () => /µs/.test((await page.textContent('.vb-pf-mid')) ?? '')), await page.textContent('.vb-pf-mid'));
    await shot('live-packet');
    await page.click('.vb-tabs button:has-text("Ancillary")');
    ok('ANC: timecode read in the packets', await until(async () => (await page.textContent('.an-table')).includes('Timecode (ATC)')));
    await page.click('.vb-subhead button:has-text("SR Live")');
    ok('SR Live: raw unpublished packet', await until(async () => (await page.textContent('.vb-right')).includes('DID 0x51')));
    await page.click('.vb-subhead button:has-text("Widgets")');
    ok('Widgets: embed code points to Probe', ((await page.textContent('.wg-code pre')) ?? '').includes(`${base}/jsapi/jsapi.mjs`));
    await page.click('.vb-tabs button:has-text("Network")');
    // ---------- Capture et pcap ----------
    await page.click('.vb-subhead button:has-text("Capture")');
    const rt = await (await fetch(`${base}/api/instrument/runtime`)).json();
    await page.fill('.vb-cap-limits label:has-text("Time Limit") input', '1000');
    await page.fill('.vb-cap-limits label:has-text("Packet Limit") input', '0');
    const go = page.locator('button:has-text("New Capture")');
    if (rt.capture.ok) {
      await go.click();
      ok('capture done', await until(async () => (await page.textContent('.vb-cap-jobs')).includes('Done'), 8000));
      const href = await page.getAttribute('.vb-cap-jobs a[aria-label="Download"]', 'href');
      const buf = Buffer.from(await (await fetch(base + href)).arrayBuffer());
      ok('pcap downloaded (nanosecond magic)', buf.readUInt32LE(0) === 0xa1b23c4d, `${buf.length} bytes`);
    } else {
      ok('New Capture disabled with its reason', (await go.isDisabled()) && ((await go.getAttribute('title')) ?? '').includes('CAP_NET_RAW'));
    }
    await shot('live-capture');
    // ---------- Profil de capacités (catalogue) ----------
    const caps0 = await (await fetch(`${base}/api/caps`)).json();
    ok('caps: datasheet profile by default', caps0.active.document === 'TECH_SPECS' && !caps0.active.options.includes('JPEGXS-OPT'));
    ok('caps: runtime from the machine', caps0.runtime.features.includes('core') === rt.core && caps0.runtime.features.includes('capture') === rt.capture.ok);
    await page.click('.vb-prov-btn');
    await page.click('[role="menuitem"]:has-text("JPEGXS-OPT")');
    ok('caps: option set from the menu', await until(async () => (await (await fetch(`${base}/api/caps`)).json()).active.options.includes('JPEGXS-OPT')));
    await page.click('.vb-prov-btn');
    await page.click('[role="menuitem"]:has-text("JPEGXS-OPT")');
    ok('caps: option cleared', await until(async () => !(await (await fetch(`${base}/api/caps`)).json()).active.options.includes('JPEGXS-OPT')));
    // ---------- REPLAY : un enregistrement des mesures LIVE, relu ----------
    await page.click('.vb-prov-btn');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[role="menuitem"]:has-text("Save recording")')]);
    const recPath = path.join(data, 'rec.json');
    await dl.saveAs(recPath);
    const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
    ok("recording saved", rec.format === "strata-probe-instrument" && rec.snaps.length >= 3, `${rec.snaps.length} measures over ${(rec.snaps.at(-1).at - rec.snaps[0].at) / 1000} s, page ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await page.setInputFiles('.vb-prov input[type=file]', recPath);
    await page.waitForSelector('.vb[data-provenance="REPLAY"]');
    ok('REPLAY labelled', (await page.textContent('.vb-prov-btn')).includes('REPLAY'));
    await page.click('.vb-subhead button:has-text("Flows")');
    ok('REPLAY rows from the recording', await until(async () => (await page.$$('.vb-flow')).length === 6));
    await page.click('.vb-subhead button:has-text("Capture")');
    const goR = page.locator('button:has-text("New Capture")');
    ok('REPLAY: capture unavailable', (await goR.isDisabled()) && ((await goR.getAttribute('title')) ?? '').includes('Not in the recording'));
    await shot('replay');
    await page.click('.vb-prov-btn');
    await page.click('[role="menuitem"]:has-text("LIVE")');
    await page.waitForSelector('.vb[data-provenance="LIVE"]');
    // ---------- LIVE sans données ----------
    await pick(page, 'sdi/0/1');
    await page.click('.vb-subhead button:has-text("Flows")');
    ok('no IP flow: no rows', await until(async () => (await page.$$('.vb-flow')).length === 0));
    ok('no figures', !/[GM]bps/.test(await page.textContent('.vb-right')));
    await page.click('.vb-tabs button:has-text("Packet Flow")');
    ok('Packet Flow empty', (await page.$$('.vb-pf-cloud')).length === 0);
    await shot('live-empty');
    // ---------- Toutes les sources, en bas, avec leur type ----------
    await page.click('.vb-tabs button:has-text("Status")');
    const tabsOf = await page.$$eval('.vb-svctypes button span', (l) => l.map((b) => b.textContent));
    ok('bar: one tab per type', tabsOf.join() === 'SDI,2110,NDI,IP,Mire,Air', tabsOf.join());
    ok('bar: only the open source’s type underlined', (await page.$$eval('.vb-svctypes button.on span', (l) => l.map((b) => b.textContent).join())) === 'SDI');
    // ---------- Les inactives : visibles, réveillées quand on les ouvre, plus de 100 au total ----------
    const seen = [];
    let grey = true;
    for (const f of tabsOf) {
      await tab(page, f);
      const l = await page.$$eval('.vb-svclist button', (x) => x.map((b) => ({ k: b.dataset.source, t: b.dataset.type, s: b.querySelector('small')?.textContent ?? null, idle: b.classList.contains('idle'), none: !!b.querySelector('.dot.none') })));
      grey &&= l.every((x) => x.idle === x.none);
      seen.push(...l);
    }
    ok('list: every source is there', seen.length === core.total() && new Set(seen.map((x) => x.k)).size === core.total(), `${seen.length}/${core.total()}`);
    ok('list: inactive ones greyed', grey && seen.filter((x) => x.idle).length > 60);
    ok('list: the type only when the tab does not say it', seen.find((x) => x.k === 'stream-in/paris').s === 'SRT' && seen.find((x) => x.k === 'sdi/0/1').s === null);
    await tab(page, 'NDI');
    ok('list: filtered by type', (await page.$$eval('.vb-svclist button', (l) => l.every((b) => b.dataset.type === 'NDI') && l.length > 20)) === true);
    ok('list: above the bar, on screen', await page.$eval('.vb-svclist', (e) => { const r = e.getBoundingClientRect(); const b = document.querySelector('.vb-svcbar').getBoundingClientRect(); return r.top >= 0 && r.bottom <= b.top && b.top - r.bottom < 12 && e.scrollHeight > e.clientHeight; }));
    await shot('sources');
    await page.keyboard.press('Escape');
    ok('list: Escape closes it', (await page.$$('.vb-svclist')).length === 0);
    await tab(page, 'NDI');
    await page.click('.vb-tabs button:has-text("Status")');
    ok('list: a click outside closes it', (await page.$$('.vb-svclist')).length === 0);
    ok('standby before it is opened', core.state('ndi-in/N2') === 'standby');
    await pick(page, 'ndi-in/N2');
    ok('list: closed once chosen', (await page.$$('.vb-svclist')).length === 0);
    ok('opened: receiving', await until(async () => /Réception/.test((await page.textContent('.vb-nosig')) ?? ''), 4000));
    await shot('inactive-selected');
    ok('opened: woken', await until(async () => core.state('ndi-in/N2') === 'active'));
    await tab(page, 'NDI');
    ok('opened: no longer grey', await until(async () => (await page.$$('.vb-svclist button.idle[data-source="ndi-in/N2"]')).length === 0, 9000));
    await page.keyboard.press('Escape');
    await pick(page, 'stream-in/lyon');
    ok('cut in the Core: said so', await until(async () => /^Désactivé$/.test(((await page.textContent('.vb-nosig')) ?? '').trim()), 4000));
    await shot('off-selected');
    ok('left: back to standby', await until(async () => core.state('ndi-in/N2') === 'standby', 30000));
    await page.click('.vb-svc-name');
    const menu = await page.$eval('.st-ctx-menu', (e) => ({ n: e.querySelectorAll('[role=menuitem]').length, h: e.scrollHeight > e.clientHeight, b: e.getBoundingClientRect().bottom <= innerHeight }));
    ok('source menu: every source, scrolls', menu.n === core.total() && menu.h && menu.b, JSON.stringify(menu));
    await shot('source-menu');
    await page.keyboard.press('Escape');
    const TABS = ['Status', 'Network', 'Packet Flow', 'Video', 'Audio', 'Ancillary'];
    for (const k of ['sdi/0/1', 'ndi-in/GFX', 'stream-in/paris', 'stream-in/udp', 'pattern/bars', '2110in/cam1']) {
      await pick(page, k);
      const e0 = errors.length;
      for (const tb of TABS) {
        await page.click(`.vb-tabs button:has-text("${tb}")`);
        await sleep(250);
      }
      const r = await rects(page);
      ok(`select ${k}: every tab, no error, same frame`, errors.length === e0 && FRAME.slice(0, 5).every((_, i) => r[i] !== null), errors.slice(e0).join(' | '));
      ok(`select ${k}: title says it`, ((await page.textContent('.vb-title')) ?? '').includes({ 'stream-in/paris': 'SRT', 'stream-in/udp': 'UDP' }[k] ?? FAMILY[k.split('/')[0]]));
    }
    await pick(page, 'sdi/0/1');
    await page.click('.vb-tabs button:has-text("Packet Flow")');
    ok('not IP: Packet Flow « – » with its reason', ((await page.getAttribute('.vb-pf', 'title')) ?? '').includes('SDI') && (await page.$$('.vb-pf-none')).length >= 1);
    // ---------- L'EPG d'un flux TS ----------
    await pick(page, 'stream-in/paris');
    await page.click('.vb-tabs button:has-text("Status")');
    ok('EPG: now and next in Status', await until(async () => /Le Journal[\s\S]*La Météo/.test((await page.textContent('[data-section="epg"]')) ?? '')), await page.textContent('[data-section="epg"]').catch(() => ''));
    ok('EPG: service and provider', /France Info[\s\S]*Strata Test/.test((await page.textContent('[data-section="epg"]')) ?? ''));
    ok('Input: the stream as received', /1080i25/.test((await page.textContent('[data-section="input"]')) ?? ''));
    await shot('live-epg');
    await page.click('.vb-tabs button:has-text("Ancillary")');
    await page.click('.vb-subhead button:has-text("Data")');
    ok('Ancillary › Data: programme guide', await until(async () => (await page.textContent('.vb-data')).includes('Le Journal')));
    await page.click('.vb-tabs button:has-text("Network")');
    await page.click('.vb-subhead button:has-text("Flows")');
    ok('Network › Flows: the SRT link', await until(async () => /10\.0\.0\.1:9000/.test((await page.textContent('.vb-right')) ?? '')));
    await shot('live-srt');
    await page.click('.vb-subhead button:has-text("History")');
    ok('Network › History: timeline', (await page.$$('.pb-tl')).length === 1);
    await pick(page, 'ndi-in/GFX');
    await page.click('.vb-subhead button:has-text("Flows")');
    ok('NDI: its reception in Network › Flows', await until(async () => /1080p25/.test((await page.textContent('.vb-right')) ?? '')));
    // ---------- La coquille des applis Strata : rail, titre, utilisateur ----------
    ok('rail: Probe, Mosaic, Generator, settings in the Core', (await page.$$('.vb-rail button')).length === 4 && (await page.$$('.vb-rail button.on')).length === 1);
    ok('user menu in the top bar', ((await page.textContent('.st-topbar')) ?? '').includes('Développement'));
    await page.click('.vb-rail button[aria-label="Mosaïque"]');
    ok('rail: mosaic of every source', await until(async () => (await page.$$('.vb-mosaic-view')).length === 1 && (await page.$$('.vb-svctypes button')).length === tabsOf.length));
    await sleep(20000);
    core.clearReads();
    await sleep(3000);
    ok('mosaic: only the active tiles on screen are read', core.reads().length > 0 && core.reads().length <= 24 && core.reads().every((k) => core.state(k) === 'active'), `${core.reads().length} of ${core.total()}`);
    ok('mosaic: a tile for every source', (await page.$$('.pb-tile')).length === core.total());
    await shot('mosaic');
    await page.click('.pb-tile[data-key="plugin/air/B"]');
    ok('mosaic: a chosen inactive tile wakes', await until(async () => core.state('plugin/air/B') === 'active', 6000));
    await page.click('.vb-rail button[aria-label="Sonde"]');
    await page.waitForSelector('.vb[data-provenance="LIVE"]');
    // ---------- Pas de DEMO dans l'appli ----------
    await page.click('.vb-prov-btn');
    ok('no DEMO in the menu', (await page.$$('[role="menuitem"]:has-text("DEMO")')).length === 0);
    await page.keyboard.press('Escape');
    const nd = await browser.newPage();
    await nd.goto(`${base}/?mode=demo#probe`);
    ok('?mode=demo without the test flag: LIVE', await until(async () => (await nd.$$('.vb[data-provenance="LIVE"]')).length === 1 && !(await nd.content()).includes('MCR PGM')));
    await nd.close();
    await pick(page, '2110in/cam1');
    await page.click('.vb-tabs button:has-text("Network")');
    await page.click('.vb-subhead button:has-text("Flows")');
    ok('back to LIVE, fresh', await until(async () => (await page.$$('.vb.is-stale')).length === 0 && (await page.$$('.vb-flow')).length === 6));
    // ---------- §7 scénario 8 : Core muet, puis backend coupé ----------
    await core.close();
    ok('Core silent → stale', await until(async () => (await page.$$('.vb.is-stale')).length === 1, 10000));
    ok('stale shows its age', /Stale \d+ s/.test(await page.textContent('.vb-prov')));
    await shot('stale-core');
    probe.kill('SIGTERM');
    await sleep(2500);
    ok('backend down → still stale', (await page.$$('.vb.is-stale')).length === 1);
    const age = async () => /Stale \d+ s/.exec(await page.textContent('.vb-prov'))?.[0];
    const a1 = await age();
    await sleep(2000);
    const a2 = await age();
    ok('age keeps growing', a1 !== a2, `${a1} → ${a2}`);
    await shot('stale-backend');
    ok('no page error', errors.length === 0, errors.join(' | '));
  } catch (e) {
    failed++;
    console.log('FAIL', e);
    await shot('error');
  } finally {
    await browser.close();
    probe.kill('SIGKILL');
    await core.close().catch(() => undefined);
    demoProbe.kill('SIGKILL');
    fs.rmSync(data, { recursive: true, force: true });
    fs.rmSync(demoData, { recursive: true, force: true });
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
