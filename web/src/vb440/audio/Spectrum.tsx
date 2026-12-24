// Audio › Spectrum : le spectre des deux canaux d'une paire, la phase de chaque fréquence, les dix
// dernières secondes en couleurs, le goniomètre et quatre mesures. Tout est calculé ici, à chaque
// image, sur le son mesuré (pairPcm).
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { ChevronDown } from 'lucide-react';
import { Segmented, openContextMenu } from '@strata/ui';
import type { Service } from '../demo';
import { useCanvas } from '../sim';
import { groupsOf } from './demo-audio';
import { alpha, mix, pal, rgb, type Pal } from './paint';
import { pairPcm } from './pcm';
import { Room } from './Room';
import { BANDS, N, QUIET, Trace, analyse, freqAt, placeOf, type Scale } from './spectrum';

const LEFT = 44;
const RIGHT = 12;
const FONT = '400 10px Inter, system-ui, sans-serif';
const MARKS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 20_000];
const ROWS = 300;
const ROW_MS = 10_000 / ROWS;
const right = (p: Pal) => (p.dark ? '#e79bd3' : '#b0408a');
const hz = (f: number, d = 1) => (f >= 1000 ? `${(f / 1000).toFixed(d)} kHz` : `${f.toFixed(0)} Hz`);

/** Les réglages, gardés d'une source à l'autre. */
const cfg: { scale: Scale; slow: boolean; hold: boolean } = { scale: 'fine', slow: true, hold: true };

/** Les dix dernières secondes : une ligne par 33 ms, la plus récente en haut. */
class Fall {
  readonly cv = Object.assign(document.createElement('canvas'), { width: BANDS, height: ROWS });
  private ctx = this.cv.getContext('2d')!;
  private row = this.ctx.createImageData(BANDS, 1);
  private at = 0;
  private of: Pal | null = null;
  private stops: [number, number, number][] = [];
  push(t: Trace, now: number, p: Pal) {
    if (this.of !== p) {
      this.of = p;
      this.stops = [p.bg, mix(p.accent, p.bg, 0.4), mix(p.accent, p.bg, 0.85), right(p), p.dark ? '#ffe0a0' : '#8a1c1c'].map(rgb);
      this.ctx.fillStyle = p.bg;
      this.ctx.fillRect(0, 0, BANDS, ROWS);
    }
    // L'onglet revient après une pause : pas de rattrapage.
    if (now - this.at > 1000) this.at = now - ROW_MS;
    let n = 0;
    while (this.at + ROW_MS <= now) {
      this.at += ROW_MS;
      n++;
    }
    if (!n) return;
    this.ctx.globalCompositeOperation = 'copy';
    this.ctx.drawImage(this.cv, 0, n);
    this.ctx.globalCompositeOperation = 'source-over';
    for (let b = 0; b < BANDS; b++) {
      const v = Math.max(0, Math.min(0.999, (Math.max(t.l[b], t.r[b]) + 90) / 72)) * (this.stops.length - 1);
      const i = Math.floor(v);
      for (let c = 0; c < 3; c++) this.row.data[b * 4 + c] = this.stops[i][c] * (1 - v + i) + this.stops[i + 1][c] * (v - i);
      this.row.data[b * 4 + 3] = 255;
    }
    for (let y = 0; y < n; y++) this.ctx.putImageData(this.row, 0, y);
  }
}

const text = (ctx: CanvasRenderingContext2D, color: string, align: CanvasTextAlign) => {
  ctx.font = FONT;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
};

function drawCurves(ctx: CanvasRenderingContext2D, w: number, h: number, p: Pal, t: Trace, cursor: number | null) {
  const top = 12;
  const bot = h - 22;
  const width = w - LEFT - RIGHT;
  const y = (db: number) => top + (-db / 96) * (bot - top);
  const x = (b: number) => LEFT + (b / (BANDS - 1)) * width;
  ctx.clearRect(0, 0, w, h);
  ctx.lineWidth = 1;
  ctx.strokeStyle = alpha(p.line, 0.7);
  ctx.beginPath();
  text(ctx, p.t3, 'right');
  for (let db = 0; db >= -96; db -= bot - top < 170 ? 24 : 12) {
    ctx.moveTo(LEFT, y(db));
    ctx.lineTo(w - RIGHT, y(db));
    ctx.fillText(String(db), LEFT - 8, y(db));
  }
  text(ctx, p.t3, 'center');
  for (const f of MARKS) {
    const at = LEFT + placeOf(f) * width;
    ctx.moveTo(at, top);
    ctx.lineTo(at, bot);
    ctx.fillText(f >= 1000 ? `${f / 1000}k` : String(f), Math.min(w - 14, at), h - 10);
  }
  ctx.stroke();
  ctx.save();
  ctx.beginPath();
  ctx.rect(LEFT, top, width, bot - top);
  ctx.clip();
  const path = (v: Float32Array) => {
    ctx.beginPath();
    for (let b = 0; b < BANDS; b++) ctx.lineTo(x(b), y(v[b]));
  };
  for (const [v, tops, c] of [
    [t.r, t.topR, right(p)],
    [t.l, t.topL, p.accent],
  ] as [Float32Array, Float32Array, string][]) {
    path(v);
    ctx.strokeStyle = c;
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.lineTo(w - RIGHT, bot);
    ctx.lineTo(LEFT, bot);
    ctx.fillStyle = alpha(c, 0.13);
    ctx.fill();
    if (cfg.hold) {
      path(tops);
      ctx.strokeStyle = alpha(c, 0.45);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }
  ctx.restore();
  if (cursor === null || cursor < LEFT || cursor > w - RIGHT) return;
  const b = Math.round(((cursor - LEFT) / width) * (BANDS - 1));
  ctx.strokeStyle = p.t2;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cursor, top);
  ctx.lineTo(cursor, bot);
  ctx.stroke();
  const c = t.corr[b];
  const label = `${hz(freqAt(b), 2)}   L ${t.l[b].toFixed(1)}   R ${t.r[b].toFixed(1)}   Φ ${Number.isNaN(c) ? '–' : c.toFixed(2)}`;
  text(ctx, p.t1, 'left');
  ctx.font = '400 12px Inter, system-ui, sans-serif';
  const tw = ctx.measureText(label).width + 18;
  const tx = Math.max(LEFT, Math.min(cursor + 10, w - tw - RIGHT));
  ctx.fillStyle = p.panel;
  ctx.fillRect(tx, top + 6, tw, 24);
  ctx.strokeStyle = p.line2;
  ctx.strokeRect(tx + 0.5, top + 6.5, tw, 24);
  ctx.fillStyle = p.t1;
  ctx.fillText(label, tx + 9, top + 18);
}

function drawPhase(ctx: CanvasRenderingContext2D, w: number, h: number, p: Pal, t: Trace) {
  const mid = h / 2;
  const half = (h - 14) / 2;
  const width = w - LEFT - RIGHT;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = p.line2;
  ctx.fillRect(LEFT, mid - 0.5, width, 1);
  for (let b = 0; b < BANDS; b++) {
    const c = t.corr[b];
    if (Number.isNaN(c)) continue;
    ctx.fillStyle = alpha(c < 0 ? p.err : c < 0.3 ? p.warn : p.ok, 0.8);
    ctx.fillRect(LEFT + (b / BANDS) * width, c > 0 ? mid - c * half : mid, width / BANDS + 0.5, Math.max(1, Math.abs(c) * half));
  }
  text(ctx, p.t3, 'right');
  ctx.fillText('+1', LEFT - 8, mid - half + 3);
  ctx.fillText('Φ', LEFT - 8, mid);
  ctx.fillText('−1', LEFT - 8, mid + half - 3);
}

function drawFall(ctx: CanvasRenderingContext2D, w: number, h: number, p: Pal, f: Fall) {
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(f.cv, LEFT, 0, w - LEFT - RIGHT, h);
  text(ctx, p.t3, 'right');
  for (const s of [2, 4, 6, 8]) ctx.fillText(`${s} s`, LEFT - 8, (s / 10) * h);
}

type Figures = { peak: string; band: string; hum: string; balance: string };
const NONE: Figures = { peak: '–', band: '–', hum: '–', balance: '–' };
function figures(t: Trace): Figures {
  const p = t.peak();
  const b = t.balance;
  return {
    peak: p ? `${hz(p.f)} · ${p.db.toFixed(0)} dB` : '–',
    band: p ? hz(p.top) : '–',
    hum: t.hum < QUIET ? '–' : `${t.hum.toFixed(0)} dB`,
    balance: b === null ? '–' : Math.abs(b) < 0.05 ? '0.0 dB' : `${b > 0 ? 'L' : 'R'} +${Math.abs(b).toFixed(1)} dB`,
  };
}

export function SpectrumView({ svc }: { svc: Service }) {
  const groups = groupsOf(svc);
  // Les paires de canaux, dans l'ordre du flux (L R, C LFE, Ls Rs…).
  const pairs = groups.flatMap((g, gi) => g.names.flatMap((n, i) => (i % 2 ? [] : [{ g, gi, i, label: `${n} ${g.names[i + 1]}${groups.length > 1 ? ` · ${g.first + 1}–${g.first + g.names.length}` : ''}` }])));
  const [at, setAt] = useState(0);
  const [, redraw] = useState(0);
  const [fig, setFig] = useState(NONE);
  const pair = pairs[at] ?? pairs[0];
  const st = useRef({ of: '', trace: new Trace(), fall: new Fall(), last: 0, told: 0 });
  const cursor = useRef<number | null>(null);
  const set = (x: Partial<typeof cfg>) => {
    Object.assign(cfg, x);
    st.current.trace.clearTops();
    redraw((n) => n + 1);
  };
  const id = `${svc.id}/${pair?.label}`;
  useEffect(() => setFig(NONE), [id]);
  // Le premier canevas mène : il calcule, les autres dessinent.
  const curves = useCanvas((ctx, w, h, now, el) => {
    const s = st.current;
    if (!pair) return;
    if (s.of !== id) Object.assign(s, { of: id, trace: new Trace(), fall: new Fall(), told: 0 });
    const wall = performance.now();
    const dt = wall - s.last;
    if (dt >= 12) {
      s.last = wall;
      const pcm = pairPcm(svc, pair.g.first + pair.i, pair.g.first + pair.i + 1, N, now);
      s.trace.feed(pcm && analyse(pcm[0], pcm[1], cfg.scale), Math.min(dt, 1000), cfg.slow);
      s.fall.push(s.trace, wall, pal(el));
    }
    if (wall - s.told > 400) {
      s.told = wall;
      setFig(figures(s.trace));
    }
    drawCurves(ctx, w, h, pal(el), s.trace, cursor.current);
  });
  const phase = useCanvas((ctx, w, h, _now, el) => drawPhase(ctx, w, h, pal(el), st.current.trace));
  const fall = useCanvas((ctx, w, h, _now, el) => drawFall(ctx, w, h, pal(el), st.current.fall));
  if (!pair) return null;
  const pick = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, pairs.map((x, i) => ({ label: x.label, side: x === pair ? '✓' : undefined, onClick: () => setAt(i) })));
  };
  const names = [pair.g.names[pair.i], pair.g.names[pair.i + 1]];
  return (
    <div className="au-sp">
      <div className="au-sp-main">
        <div className="au-sp-bar">
          {pairs.length > 1 && (
            <button type="button" className="au-sp-btn" aria-haspopup="menu" aria-label="Channels" onClick={pick}>
              {pair.label}
              <ChevronDown size={14} />
            </button>
          )}
          <Segmented<Scale> value={cfg.scale} onChange={(scale) => set({ scale })} options={[{ value: 'fine', label: 'Fine' }, { value: 'third', label: '1/3 oct' }]} />
          <Segmented<string> value={cfg.slow ? 'slow' : 'fast'} onChange={(v) => set({ slow: v === 'slow' })} options={[{ value: 'fast', label: 'Fast' }, { value: 'slow', label: 'Slow' }]} />
          <button type="button" className={`au-sp-btn${cfg.hold ? ' on' : ''}`} aria-pressed={cfg.hold} onClick={() => set({ hold: !cfg.hold })}>
            Peak hold
          </button>
          <span className="au-sp-key">
            <i className="l" /> {names[0]} <i className="r" /> {names[1]}
          </span>
        </div>
        <canvas ref={curves} role="img" aria-label="Spectrum from 20 Hz to 20 kHz" onPointerMove={(e) => (cursor.current = e.nativeEvent.offsetX)} onPointerLeave={() => (cursor.current = null)} />
        <canvas ref={phase} role="img" aria-label="Phase by frequency" />
        <canvas ref={fall} role="img" aria-label="Spectrum, last 10 s" />
      </div>
      <div className="au-sp-side">
        <div className="au-sp-gonio">
          <Room svc={svc} g={pair.g} gi={pair.gi} mode="rms" view={[pair.i, pair.i + 1]} />
        </div>
        <dl>
          {(
            [
              ['Peak', fig.peak],
              ['Bandwidth', fig.band],
              ['Hum 50 Hz', fig.hum],
              ['Balance', fig.balance],
            ] as const
          ).map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
