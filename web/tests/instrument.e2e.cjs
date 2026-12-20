// Parcours de la vue instrument dans le vrai plugin : strata-probe (binaire release, interface
// embarquée) branché sur un faux Core (fake-core.cjs), piloté par Playwright (Chromium).
//   node tests/instrument.e2e.cjs [chemin du binaire]
// Vérifie : LIVE avec mesures (pas de chiffres DEMO), perte sur Secondary, LIVE sans données,
// DEMO étiqueté, capture et téléchargement du pcap, Core puis backend coupés → mesures périmées
// (§7 scénario 8).
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { fakeCore } = require('./fake-core.cjs');

const BIN = process.argv[2] ?? path.resolve(__dirname, '../../../../../target/release/strata-probe');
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
  ok('backend up', await until(async () => (await fetch(`${base}/api/me`)).ok));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const shot = async (n) => SHOTS && page.screenshot({ path: path.join(SHOTS, `${n}.png`) });
  try {
    const t0 = Date.now();
    await page.goto(`${base}/#probe`);
    // ---------- LIVE, avec mesures ----------
    await page.waitForSelector('.vb[data-provenance="LIVE"]');
    ok('LIVE by default', (await page.textContent('.vb-prov-btn')).includes('LIVE'));
    ok('four rows (2 flows × 2 paths)', await until(async () => (await page.$$('.vb-flow')).length === 4));
    ok('flows say their type', (await page.textContent('.vb-flow[data-flow="cam1/Primary"] .vb-type')).includes('2110-20'));
    ok('OK badges once measured', await until(async () => (await page.textContent('.vb-flow[data-flow="cam1/Primary"] .vb-badge')).includes('OK')));
    await page.click('.vb-flow[data-flow="cam1/Primary"] .vb-flow-row');
    const cell = async (label) => page.evaluate((l) => [...document.querySelectorAll('.vb-flow.open .vb-meas > div')].find((d) => d.querySelector('label')?.textContent === l)?.querySelector('.v')?.textContent ?? null, label);
    ok('bitrate from the Core', await until(async () => /2\.60\s?Gbps/.test((await cell('Avg bitrate')) ?? '')), await cell('Avg bitrate'));
    ok('IAT not measured is a dash', (await cell('Avg IAT')) === '–');
    ok('delay with PTP locked', /1\.233\s?ms/.test((await cell('Avg delay')) ?? ''), await cell('Avg delay'));
    ok('no DEMO figures in LIVE', !(await page.content()).includes('MCR PGM'));
    await shot('live-flows');
    // Une perte sur Secondary, rattrapée par Primary.
    core.loss(3);
    ok('Secondary shows Errors', await until(async () => (await page.textContent('.vb-flow[data-flow="cam1/Secondary"] .vb-badge')).includes('Errors')));
    ok('Primary stays OK', (await page.textContent('.vb-flow[data-flow="cam1/Primary"] .vb-badge')).includes('OK'));
    await page.click('.vb-tabs button:has-text("Status")');
    ok('Status: output recovered', await until(async () => (await page.textContent('.vb-st-ess tr[data-essence="video"]')).includes('Recovered')));
    await shot('live-status');
    await page.click('.vb-tabs button:has-text("Video")');
    ok('Video without MXL: disabled with its reason', (await page.textContent('.vb-right')).includes('MXL is not available'));
    await page.click('.vb-tabs button:has-text("Network")');
    await page.click('.vb-subhead button:has-text("Timing")');
    ok('Timing: PTP locked from the Core', await until(async () => (await page.textContent('.vb-live-timing')).includes('Locked')));
    ok('Timing: ST 2110-21 not marked unimplemented', (await page.$$eval('.vb-live-timing td[title*="implemented"]', (l) => l.length)) === 0);
    // ---------- Analyseur passif, horloges voisines, essences, Canvas, widgets ----------
    const rt0 = await (await fetch(`${base}/api/instrument/runtime`)).json();
    const pk = await (await fetch(`${base}/api/instrument/packets?source=${encodeURIComponent('2110in/cam1')}&cloud=cam1`)).json();
    ok('packets: LIVE, available or with its reason', pk.provenance === 'LIVE' && Array.isArray(pk.legs) && (pk.available || typeof pk.reason === 'string') && pk.available === rt0.packets?.ok, pk.reason ?? `${pk.legs.length} legs`);
    ok('packets: one leg per flow and path', !pk.available || (await until(async () => (await (await fetch(`${base}/api/instrument/packets?source=2110in%2Fcam1`)).json()).legs.length === 4)));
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
    // ---------- Capture et pcap ----------
    await page.click('.vb-subhead button:has-text("Capture")');
    const rt = await (await fetch(`${base}/api/instrument/runtime`)).json();
    await page.fill('.vb-cap-limits label:has-text("Time Limit") input', '1000');
    await page.fill('.vb-cap-limits label:has-text("Packet Limit") input', '0');
    await page.click('.vb-cap-table tbody tr:first-child');
    const go = page.locator('button:has-text("New Capture")');
    if (rt.capture.ok) {
      await go.click();
      ok('capture done', await until(async () => (await page.textContent('.vb-cap-jobs')).includes('Done'), 8000));
      const href = await page.getAttribute('.vb-cap-jobs a[aria-label="Download"]', 'href');
      const buf = Buffer.from(await (await fetch(base + href)).arrayBuffer());
      ok('pcap downloaded (nanosecond magic)', buf.readUInt32LE(0) === 0xa1b23c4d, `${buf.length} bytes`);
    } else {
      ok('New Capture disabled with its reason', (await go.isDisabled()) && (await page.textContent('.vb-cap-go')).includes('CAP_NET_RAW'));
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
    ok('REPLAY rows from the recording', await until(async () => (await page.$$('.vb-flow')).length === 4));
    await page.click('.vb-subhead button:has-text("Capture")');
    ok('REPLAY: capture unavailable', (await page.textContent('.vb-right')).includes('Not in the recording'));
    await shot('replay');
    await page.click('.vb-prov-btn');
    await page.click('[role="menuitem"]:has-text("LIVE")');
    await page.waitForSelector('.vb[data-provenance="LIVE"]');
    // ---------- LIVE sans données ----------
    await page.click('.pb-srcbar button:has-text("SDI 1")');
    await page.click('.vb-subhead button:has-text("Flows")');
    ok('no IP flow: empty, no figures', await until(async () => (await page.textContent('.vb-right')).includes('No IP flow')));
    ok('no rows', (await page.$$('.vb-flow')).length === 0);
    await page.click('.vb-tabs button:has-text("Packet Flow")');
    ok('Packet Flow empty', (await page.textContent('.vb-right')).includes('No IP flow'));
    await shot('live-empty');
    // ---------- DEMO, étiqueté ----------
    await page.click('.vb-prov-btn');
    await page.click('.st-menu button:has-text("DEMO"), [role="menuitem"]:has-text("DEMO")');
    await page.waitForSelector('.vb[data-provenance="DEMO"]');
    ok('DEMO labelled', (await page.textContent('.vb-prov-btn')).includes('DEMO'));
    ok('DEMO services', (await page.content()).includes('MCR PGM'));
    ok('no Core source bar in DEMO', (await page.$$('.pb-srcbar')).length === 0);
    await shot('demo');
    await page.click('.vb-prov-btn');
    await page.click('.st-menu button:has-text("LIVE"), [role="menuitem"]:has-text("LIVE")');
    await page.waitForSelector('.vb[data-provenance="LIVE"]');
    await page.click('.pb-srcbar button:has-text("CAM 1")');
    await page.click('.vb-tabs button:has-text("Network")');
    await page.click('.vb-subhead button:has-text("Flows")');
    ok('back to LIVE, fresh', await until(async () => (await page.$$('.vb.is-stale')).length === 0 && (await page.$$('.vb-flow')).length === 4));
    // ---------- §7 scénario 8 : Core muet, puis backend coupé ----------
    await core.close();
    ok('Core silent → stale', await until(async () => (await page.$$('.vb.is-stale')).length === 1, 10000));
    ok('stale shows its age', /Stale \d+ s/.test(await page.textContent('.vb-prov')));
    await shot('stale-core');
    probe.kill('SIGTERM');
    await sleep(2500);
    ok('backend down → still stale', (await page.$$('.vb.is-stale')).length === 1);
    const a1 = await page.textContent('.vb-prov-age');
    await sleep(2000);
    const a2 = await page.textContent('.vb-prov-age');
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
    fs.rmSync(data, { recursive: true, force: true });
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
