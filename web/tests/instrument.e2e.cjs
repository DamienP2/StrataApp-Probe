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
  const core = fakeCore();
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
    // ---------- Aucune entrée : la vue de la maquette, sans valeur, « Aucune source » ----------
    {
      const [n, d] = await Promise.all([view(`${base}/?tab=network&sub=flows#probe`), view(`${demoBase}/?mode=demo&tab=network&sub=flows&paused#probe`)]);
      await sleep(1500);
      ok('no input: « No source », nothing else', /^(Aucune source|No source)$/.test(((await n.textContent('.vb-svc-name')) ?? '').trim()) && (await n.$$('.vb-flow')).length === 0 && (await n.$$('.vb-svcbar button')).length === 0, await n.textContent('.vb-svc-name'));
      const [rd, rn] = await Promise.all([rects(d), rects(n)]);
      const off = FRAME.filter((_, i) => (rd[i] === null) !== (rn[i] === null) || (rd[i] && ['x', 'y', 'width', 'height'].some((k) => Math.abs(rd[i][k] - rn[i][k]) > 1)));
      ok('no input: geometry of the mockup', off.length === 0, off.join(' '));
      for (const x of [n, d]) await x.context().close();
    }
    // ---------- Les entrées : Probe ne montre que les sources reliées (Core › Routage) ----------
    const keys = async () => (await (await fetch(`${base}/api/sources`)).json()).sources.map((x) => x.key);
    ok('no input: no source', (await keys()).length === 0);
    const add = async (source) => (await (await fetch(`${base}/strata/inputs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source }) })).json()).id;
    const ids = [await add('2110in/cam1'), await add('sdi/0/1'), await add('stream-in/lyon')];
    ok('three inputs', ids.join() === '1,2,3', ids.join());
    ok('three sources', (await keys()).join() === '2110in/cam1,sdi/0/1,stream-in/lyon');
    const named = (await (await fetch(`${base}/strata/inputs`)).json()).inputs;
    ok('an input has its source name', named.map((i) => i.name).join() === 'CAM 1,SDI 1,LYON');
    ok('linked twice: the same input', (await add('sdi/0/1')) === '2');
    await fetch(`${base}/strata/inputs/3`, { method: 'DELETE' });
    ok('unlinked: gone', (await keys()).join() === '2110in/cam1,sdi/0/1');
    ok('not linked: not analysed', (await fetch(`${base}/api/analyze/state?source=stream-in%2Flyon`)).status === 404);
    const flowsOf = await (await fetch(`${base}/api/instrument/flows?source=stream-in%2Flyon`)).json();
    ok('not linked: no instrument reading', flowsOf.core.ok === false || flowsOf.readAt === null);
    ok('not linked: shown nowhere', !(await (await fetch(`${base}/api/analyze/overview?keys=stream-in%2Flyon`)).text()).includes('LYON'));
    // Une source de chaque type, reliée elle aussi : toutes dans la barre du bas.
    for (const k of ['ndi-in/GFX', 'stream-in/paris', 'stream-in/udp', 'pattern/bars']) await add(k);
    ok('every linked source listed', (await keys()).join() === '2110in/cam1,sdi/0/1,ndi-in/GFX,stream-in/paris,stream-in/udp,pattern/bars', (await keys()).join());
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
    ok('only the linked sources', !(await page.content()).includes('LYON'));
    await shot('live-flows');
    // Une perte sur Secondary, rattrapée par Primary.
    core.loss(3);
    ok('Secondary shows Errors', await until(async () => (await page.textContent('.vb-flow[data-flow="cam1/Secondary"] .vb-badge')).includes('Errors')));
    ok('Primary stays OK', (await page.textContent('.vb-flow[data-flow="cam1/Primary"] .vb-badge')).includes('OK'));
    await page.click('.vb-tabs button:has-text("Status")');
    core.loss(3);
    ok('Status: output recovered', await until(async () => (await page.textContent('.vb-st-ess tr[data-essence="video"]')).includes('Recovered')));
    await shot('live-status');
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
    await page.click('.vb-svcbar button:has-text("SDI 1")');
    await page.click('.vb-subhead button:has-text("Flows")');
    ok('no IP flow: no rows', await until(async () => (await page.$$('.vb-flow')).length === 0));
    ok('no figures', !/[GM]bps/.test(await page.textContent('.vb-right')));
    await page.click('.vb-tabs button:has-text("Packet Flow")');
    ok('Packet Flow empty', (await page.$$('.vb-pf-cloud')).length === 0);
    await shot('live-empty');
    // ---------- Toutes les sources reliées, en bas, avec leur type ----------
    await page.click('.vb-tabs button:has-text("Status")');
    const bar = await page.$$eval('.vb-svcbar button', (l) => l.map((b) => `${b.dataset.source}=${b.dataset.type}=${b.querySelector('small')?.textContent}`));
    ok('bar: all six sources with their type', bar.join() === ['2110in/cam1=2110=2110', 'sdi/0/1=SDI=SDI', 'ndi-in/GFX=NDI=NDI', 'stream-in/paris=SRT=SRT', 'stream-in/udp=UDP=UDP', 'pattern/bars=Mire=Mire'].join(), bar.join());
    const TABS = ['Status', 'Network', 'Packet Flow', 'Video', 'Audio', 'Ancillary'];
    for (const k of ['sdi/0/1', 'ndi-in/GFX', 'stream-in/paris', 'stream-in/udp', 'pattern/bars', '2110in/cam1']) {
      await page.click(`.vb-svcbar button[data-source="${k}"]`);
      const e0 = errors.length;
      for (const tb of TABS) {
        await page.click(`.vb-tabs button:has-text("${tb}")`);
        await sleep(250);
      }
      const r = await rects(page);
      ok(`select ${k}: every tab, no error, same frame`, errors.length === e0 && FRAME.slice(0, 5).every((_, i) => r[i] !== null), errors.slice(e0).join(' | '));
      ok(`select ${k}: title says it`, ((await page.textContent('.vb-title')) ?? '').includes(await page.$eval(`.vb-svcbar button[data-source="${k}"] small`, (x) => x.textContent)));
    }
    await page.click('.vb-svcbar button[data-source="sdi/0/1"]');
    await page.click('.vb-tabs button:has-text("Packet Flow")');
    ok('not IP: Packet Flow « – » with its reason', ((await page.getAttribute('.vb-pf', 'title')) ?? '').includes('SDI') && (await page.$$('.vb-pf-none')).length >= 1);
    // ---------- L'EPG d'un flux TS ----------
    await page.click('.vb-svcbar button[data-source="stream-in/paris"]');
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
    await page.click('.vb-svcbar button[data-source="ndi-in/GFX"]');
    await page.click('.vb-subhead button:has-text("Flows")');
    ok('NDI: its reception in Network › Flows', await until(async () => /1080p25/.test((await page.textContent('.vb-right')) ?? '')));
    // ---------- La coquille des applis Strata : rail, titre, utilisateur ----------
    ok('rail: Probe, Mosaic, settings in the Core', (await page.$$('.vb-rail button')).length === 3 && (await page.$$('.vb-rail button.on')).length === 1);
    ok('user menu in the top bar', ((await page.textContent('.st-topbar')) ?? '').includes('Développement'));
    await page.click('.vb-rail button[aria-label="Mosaïque"]');
    ok('rail: mosaic of every source', await until(async () => (await page.$$('.vb-mosaic-view')).length === 1 && (await page.$$('.vb-svcbar button')).length === 6));
    await shot('mosaic');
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
    await page.click('.vb-svcbar button:has-text("CAM 1")');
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
