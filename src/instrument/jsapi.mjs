// Strata Probe — widgets intégrables (module servi par Probe : /jsapi/jsapi.mjs).
//
//   import('https://<serveur>/probe/jsapi/jsapi.mjs').then((api) => {
//     new api.Widget({
//       serviceName: 'CAM 1',                 // ou source: '<clé de la source>'
//       video: { element, timecode: true, safeArea: 'title' | 'action' | 'none' },
//       audioMeter: { element },
//       scope: { element, type: 'waveform' },
//     });
//   });
//
// Les données viennent de Probe avec la session de l'utilisateur (cookies du Core) :
// GET api/instrument/widgets (services), api/instrument/widgets/data?source= (format, niveaux,
// timecode), api/analyze/preview.jpg?source= (image). Rien n'est envoyé ailleurs.
const BASE = new URL('../', import.meta.url);
const get = (path) => fetch(new URL(path, BASE), { credentials: 'include' }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${r.status} ${path}`))));

export const version = 1;

/** Les services (sources) que l'utilisateur peut intégrer. */
export function services() {
  return get('api/instrument/widgets').then((v) => v.services);
}

const css = (el, s) => Object.assign(el.style, s);

export class Widget {
  constructor(opts) {
    this.opts = opts ?? {};
    this.alive = true;
    this.timers = [];
    this.ready = this.start();
  }

  async start() {
    const o = this.opts;
    let key = o.source;
    if (!key) {
      const list = await services();
      const s = list.find((x) => x.label === o.serviceName || x.key === o.serviceName);
      if (!s) throw new Error(`no service ${o.serviceName}`);
      key = s.key;
    }
    this.key = key;
    if (o.video?.element) this.video(o.video);
    if (o.audioMeter?.element) this.meter(o.audioMeter);
    if (o.scope?.element) this.scope(o.scope);
    const tick = async () => {
      if (!this.alive) return;
      try {
        this.data = await get(`api/instrument/widgets/data?source=${encodeURIComponent(key)}`);
        this.paint();
      } catch {
        this.data = null;
        this.paint();
      }
    };
    await tick();
    this.timers.push(setInterval(tick, o.interval ?? 500));
  }

  video(v) {
    const box = document.createElement('div');
    css(box, { position: 'relative', background: '#000', aspectRatio: '16 / 9', overflow: 'hidden', font: '12px system-ui, sans-serif', color: '#fff' });
    const img = document.createElement('img');
    css(img, { width: '100%', height: '100%', objectFit: 'contain', display: 'block' });
    img.alt = '';
    box.append(img);
    if (v.safeArea && v.safeArea !== 'none') {
      const inset = v.safeArea === 'action' ? '3.5%' : '5%';
      const safe = document.createElement('div');
      css(safe, { position: 'absolute', inset, border: '1px solid rgba(255,255,255,.45)', pointerEvents: 'none' });
      box.append(safe);
    }
    const tc = document.createElement('div');
    css(tc, { position: 'absolute', left: '50%', bottom: '4px', transform: 'translateX(-50%)', background: 'rgba(0,0,0,.6)', padding: '1px 6px', fontVariantNumeric: 'tabular-nums', display: v.timecode ? '' : 'none' });
    box.append(tc);
    v.element.replaceChildren(box);
    this.img = img;
    this.tc = tc;
    const w = Math.max(320, Math.min(1920, Math.round((v.element.clientWidth || 640) * devicePixelRatio)));
    const load = () => {
      if (!this.alive) return;
      const next = new Image();
      next.onload = () => {
        img.src = next.src;
        this.frame = next;
        if (this.scopeCanvas) this.drawScope();
      };
      next.src = new URL(`api/analyze/preview.jpg?source=${encodeURIComponent(this.key)}&w=${w}&t=${Date.now()}`, BASE).href;
    };
    load();
    this.timers.push(setInterval(load, 500));
  }

  meter(m) {
    const c = document.createElement('canvas');
    css(c, { width: '100%', height: '100%', minHeight: '120px', minWidth: '40px', background: '#111', display: 'block' });
    m.element.replaceChildren(c);
    this.meterCanvas = c;
  }

  scope(s) {
    const c = document.createElement('canvas');
    css(c, { width: '100%', aspectRatio: '16 / 9', background: '#000', display: 'block' });
    s.element.replaceChildren(c);
    this.scopeCanvas = c;
    if (!this.img) {
      const load = () => {
        const next = new Image();
        next.onload = () => {
          this.frame = next;
          this.drawScope();
        };
        next.src = new URL(`api/analyze/preview.jpg?source=${encodeURIComponent(this.key)}&w=480&t=${Date.now()}`, BASE).href;
      };
      load();
      this.timers.push(setInterval(load, 500));
    }
  }

  /** La waveform de luminance (Rec. 709) de la dernière image. */
  drawScope() {
    const c = this.scopeCanvas;
    const f = this.frame;
    if (!c || !f) return;
    const W = (c.width = 320);
    const H = (c.height = 180);
    const off = document.createElement('canvas');
    off.width = W;
    off.height = Math.round((W * f.naturalHeight) / f.naturalWidth) || 180;
    const g = off.getContext('2d', { willReadFrequently: true });
    g.drawImage(f, 0, 0, off.width, off.height);
    const px = g.getImageData(0, 0, off.width, off.height).data;
    const ctx = c.getContext('2d');
    const out = ctx.createImageData(W, H);
    const acc = new Uint16Array(W * H);
    for (let y = 0; y < off.height; y++)
      for (let x = 0; x < W; x++) {
        const k = (y * W + x) * 4;
        const l = 0.2126 * px[k] + 0.7152 * px[k + 1] + 0.0722 * px[k + 2];
        const yy = H - 1 - Math.round((l / 255) * (H - 1));
        acc[yy * W + x]++;
      }
    for (let i = 0; i < acc.length; i++) {
      const v = Math.min(255, acc[i] * 40);
      out.data[i * 4] = out.data[i * 4 + 1] = out.data[i * 4 + 2] = v;
      out.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(out, 0, 0);
  }

  paint() {
    const d = this.data;
    if (this.tc) this.tc.textContent = d?.timecode ?? '–';
    const c = this.meterCanvas;
    if (c) {
      const W = (c.width = c.clientWidth || 40);
      const H = (c.height = c.clientHeight || 120);
      const g = c.getContext('2d');
      g.clearRect(0, 0, W, H);
      const lv = d?.levels ?? [];
      const n = Math.max(1, lv.length);
      const bw = W / n;
      lv.forEach((db, i) => {
        if (db === null || db === undefined) return;
        const v = Math.max(0, Math.min(1, (db + 60) / 60));
        g.fillStyle = db > -0.1 ? '#e5484d' : db > -18 ? '#f5a623' : '#30a46c';
        g.fillRect(i * bw + 1, H * (1 - v), bw - 2, H * v);
      });
    }
  }

  destroy() {
    this.alive = false;
    this.timers.forEach(clearInterval);
  }
}
