// AV Sync d'une source réelle : l'écart son / image mesuré par Probe sur l'éclair et le bip d'une
// mire. En grand, sur une jauge, le son face à l'éclair, dans le temps, et canal par canal.
import { useEffect, useRef, useState } from 'react';
import { Segmented } from '@strata/ui';
import { usePoll } from '../../poll';
import type { History } from '../../probe/parts';
import type { Service } from '../demo';
import { alpha, pal, type Pal } from '../audio/paint';
import { liveClock } from '../live/parts';
import { useCanvas } from '../sim';
import { frameText, mainOffset, msText, pictures, points, signed, spread, stats, type Lip, type LipLast, type Point } from './avsync';

const LEFT = 48;
const RIGHT = 14;
const SPANS = [
  [60, '1 min'],
  [600, '10 min'],
  [3600, '1 h'],
] as const;
/** La forme du son se dévoile en ce temps à chaque éclair. */
const REVEAL = 200;

type Ctx = CanvasRenderingContext2D;
const tone = (p: Pal, v: number, tol: number) => (Math.abs(v) > tol ? p.warn : p.ok);
const label = (ctx: Ctx, color: string, align: CanvasTextAlign, text: string, x: number, y: number) => {
  ctx.font = '400 11px Inter, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = align;
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
};

function drawGauge(ctx: Ctx, w: number, h: number, p: Pal, v: number | null, tol: number) {
  ctx.clearRect(0, 0, w, h);
  const far = Math.max(tol * 2, Math.abs(v ?? 0)) > 100 ? 400 : 100;
  const x = (m: number) => w / 2 + (Math.max(-far, Math.min(far, m)) / far) * (w / 2 - 34);
  const y = 38;
  ctx.fillStyle = p.line2;
  ctx.fillRect(x(-far), y - 3, x(far) - x(-far), 6);
  ctx.fillStyle = alpha(p.ok, 0.3);
  ctx.fillRect(x(-tol), y - 3, x(tol) - x(-tol), 6);
  for (let i = -10; i <= 10; i++) {
    const big = i % 5 === 0;
    ctx.fillStyle = big ? p.t3 : p.line2;
    ctx.fillRect(x((i * far) / 10) - 0.5, y + 8, 1, big ? 8 : 5);
    if (big) label(ctx, p.t3, 'center', signed((i * far) / 10, 0), x((i * far) / 10), y + 27);
  }
  label(ctx, p.t3, 'left', 'EARLY', x(-far), y - 20);
  label(ctx, p.t3, 'right', 'LATE', x(far), y - 20);
  if (v === null) return;
  ctx.fillStyle = tone(p, v, tol);
  ctx.fillRect(Math.min(x(0), x(v)), y - 3, Math.abs(x(v) - x(0)), 6);
  ctx.beginPath();
  ctx.roundRect(x(v) - 3, y - 13, 6, 26, 3);
  ctx.fill();
}

function drawWave(ctx: Ctx, w: number, h: number, p: Pal, l: LipLast | null, before: LipLast | null, shown: number, tol: number) {
  ctx.clearRect(0, 0, w, h);
  const [from, to] = [l?.from ?? -60, l?.to ?? 140];
  const x = (m: number) => LEFT + ((m - from) / (to - from)) * (w - LEFT - RIGHT);
  const bot = h - 22;
  ctx.lineWidth = 1;
  for (let m = from; m <= to; m += 20) {
    ctx.fillStyle = p.line;
    ctx.fillRect(Math.round(x(m)), 0, 1, bot);
    label(ctx, p.t3, 'center', signed(m, 0), Math.max(LEFT, Math.min(w - 18, x(m))), h - 10);
  }
  // Le tracé d'avant laisse la place au nouveau, de gauche à droite.
  const edge = from + (to - from) * Math.min(1, shown);
  const half = (cur: LipLast | null, a: number, b: number) => {
    if (!cur || b <= a) return;
    const pairs = cur.shape.map((s, i) => ({ s, i })).filter(({ s, i }) => i === 0 || s.some((v) => Math.abs(v) > 3));
    const row = bot / (pairs.length + 1);
    ctx.save();
    ctx.beginPath();
    ctx.rect(x(a), 0, x(b) - x(a), bot);
    ctx.clip();
    ctx.fillStyle = p.t1;
    ctx.beginPath();
    ctx.roundRect(x(0), row * 0.2, Math.max(3, x(cur.flashMs ?? 20) - x(0)), row * 0.6, 3);
    ctx.fill();
    pairs.forEach(({ s, i }, k) => {
      const y = (k + 1.5) * row;
      const n = s.length / 2;
      const top = Math.max(50, ...s.map(Math.abs));
      const at = (j: number) => x(cur.from + ((cur.to - cur.from) * j) / n);
      const amp = row * 0.38;
      ctx.fillStyle = k % 2 ? (p.dark ? '#e79bd3' : '#b0408a') : p.accent;
      const bar = Math.max(1, at(1) - at(0));
      for (let j = 0; j < n; j++) ctx.fillRect(at(j), y - (s[2 * j + 1] / top) * amp - 0.5, bar, ((s[2 * j + 1] - s[2 * j]) / top) * amp + 1);
      const o = cur.channels[2 * i] ?? cur.channels[2 * i + 1];
      if (o == null || o < cur.from || o > cur.to) return;
      ctx.fillStyle = tone(p, o, tol);
      ctx.fillRect(x(o) - 1, y - row * 0.44, 2, row * 0.88);
      label(ctx, tone(p, o, tol), 'right', msText(o), x(o) - 8, y - row * 0.28);
    });
    ctx.restore();
    if (b === edge || a === edge || pairs.length) {
      label(ctx, p.t3, 'right', 'Video', LEFT - 8, row / 2);
      if (cur === l || !l) pairs.forEach(({ i }, k) => label(ctx, p.t3, 'right', 2 * i + 1 < cur.channels.length ? `${2 * i + 1}–${2 * i + 2}` : `${2 * i + 1}`, LEFT - 8, (k + 1.5) * row));
    }
  };
  half(before, edge, to);
  half(l, from, edge);
  ctx.strokeStyle = p.t2;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(x(0), 0);
  ctx.lineTo(x(0), bot);
  ctx.stroke();
  ctx.setLineDash([]);
  if (l && shown < 1) {
    ctx.fillStyle = alpha(p.accent, 0.6);
    ctx.fillRect(x(edge), 0, 1.5, bot);
  }
}

function drawHist(ctx: Ctx, w: number, h: number, p: Pal, list: Point[], step: number, now: number, span: number, scale: number, tol: number) {
  ctx.clearRect(0, 0, w, h);
  const b = h - 20;
  const x = (t: number) => w - RIGHT - ((now - t) / span) * (w - LEFT - RIGHT);
  const y = (v: number) => b / 2 - (v / scale) * (b / 2 - 8);
  ctx.fillStyle = alpha(p.ok, 0.07);
  ctx.fillRect(LEFT, y(tol), w - LEFT - RIGHT, y(-tol) - y(tol));
  for (const v of [-tol, 0, tol]) {
    ctx.fillStyle = p.line;
    ctx.fillRect(LEFT, Math.round(y(v)), w - LEFT - RIGHT, 1);
    label(ctx, p.t3, 'right', signed(v, 0), LEFT - 8, y(v));
  }
  for (let k = 1; k < 4; k++) {
    const ago = (span * k) / 4;
    label(ctx, p.t3, 'center', ago < 90 ? `${Math.round(ago)} s` : `${Math.round(ago / 60)} min`, x(now - ago), h - 9);
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(LEFT, 0, w - LEFT - RIGHT, b);
  ctx.clip();
  ctx.lineWidth = 1.8;
  list.forEach(([t, v], i) => {
    if (v == null) return;
    // Chaque valeur tient jusqu'à la suivante ; la dernière, jusqu'au bord (2 lectures au plus).
    const next = list[i + 1];
    const prev = list[i - 1]?.[1];
    const end = next ? next[0] : Math.min(now, t + step + 5);
    ctx.strokeStyle = tone(p, v, tol) === p.warn ? p.warn : p.accent;
    ctx.beginPath();
    ctx.moveTo(x(t), y(prev ?? v));
    ctx.lineTo(x(t), y(v));
    ctx.lineTo(x(end), y(v));
    ctx.stroke();
  });
  ctx.restore();
}

export function AvSyncLive({ svc }: { svc: Service }) {
  const src = encodeURIComponent(svc.id.replace(/^live:/, ''));
  const [span, setSpan] = useState<number>(60);
  const lip = usePoll<Lip>(`/api/analyze/lipsync?source=${src}`, 200);
  const hist = usePoll<History>(`/api/analyze/history?source=${src}&range=${span}`, 1000);
  const last = lip?.last ?? null;
  const tol = lip?.tolerance ?? 20;
  const value = mainOffset(last);
  const fps = pictures(svc.video);
  const list = points(hist, span);
  const s = stats(list, tol);
  // Ce que les dessins lisent à chaque image, sans attendre un rendu.
  const st = useRef({ last: null as LipLast | null, before: null as LipLast | null, at: 0, value, tol, list, step: 1, span, end: 0, endAt: 0, now: 0, x: null as number | null, zoom: 60, scale: 30, tick: 0 });
  const big = useRef<HTMLElement>(null);
  const frames = useRef<HTMLElement>(null);
  const c = st.current;
  if (last?.id !== c.last?.id) {
    c.before = c.last;
    c.last = last;
    c.at = performance.now();
  }
  if (hist?.end != null && hist.end !== c.end) [c.end, c.endAt] = [hist.end, performance.now()];
  Object.assign(c, { value, tol, list, step: hist?.step ?? 1, span });
  const [lit, setLit] = useState(false);
  useEffect(() => {
    if (last?.id == null) return;
    setLit(true);
    const off = setTimeout(() => setLit(false), 160);
    return () => clearTimeout(off);
  }, [last?.id]);

  // La jauge mène : elle avance l'aiguille, l'heure et les échelles ; les autres dessinent.
  const gauge = useCanvas((ctx, w, h, _t, el) => {
    const t = performance.now();
    const dt = Math.min(200, t - c.tick);
    c.tick = t;
    const near = (from: number, to: number, ms: number) => from + (to - from) * (1 - Math.exp(-dt / ms));
    c.x = c.value === null ? null : c.x === null ? c.value : near(c.x, c.value, 110);
    c.zoom = near(c.zoom, c.span, 130);
    const top = Math.max(c.tol, ...c.list.map(([, v]) => Math.abs(v ?? 0)));
    c.scale = near(c.scale, Math.max(c.tol * 1.5, top * 1.25), 200);
    // L'heure avance sans à-coup, ramenée doucement sur celle des mesures.
    const real = c.end + (t - c.endAt) / 1000;
    c.now = Math.abs(real - c.now) > 5 ? real : near(c.now + dt / 1000, real, 1500);
    if (big.current) big.current.textContent = msText(c.x);
    if (frames.current) frames.current.textContent = c.x === null ? '' : `${frameText(c.x, fps)} frame`;
    drawGauge(ctx, w, h, pal(el), c.x, c.tol);
  });
  const wave = useCanvas((ctx, w, h, _t, el) => drawWave(ctx, w, h, pal(el), c.last, c.before, (performance.now() - c.at) / REVEAL, c.tol));
  const line = useCanvas((ctx, w, h, _t, el) => drawHist(ctx, w, h, pal(el), c.list, c.step, c.now, c.zoom, c.scale, c.tol));

  const out = value !== null && Math.abs(value) > tol;
  const at = s?.out != null ? liveClock(s.out * 1000) : null;
  const two = (n: number) => String(n).padStart(2, '0');
  const rows: [string, string][] = [
    ['Min', msText(s?.min)],
    ['Average', msText(s?.mean)],
    ['Max', msText(s?.max)],
    ['Jitter', s ? `${s.jitter.toFixed(1)} ms` : '–'],
    ['Between channels', spread(last) === null ? '–' : `${spread(last)!.toFixed(1)} ms`],
    ['Tolerance', `± ${tol} ms`],
    ['Last out', at ? `${two(at.h)}:${two(at.m)}:${two(at.s)}` : '–'],
  ];
  return (
    <div className="vbv-ls">
      <div className="vbv-ls-main">
        <div className="vbv-ls-top">
          <b ref={big} />
          <span ref={frames} />
          <em className={value === null ? '' : out ? 'warn' : 'ok'}>
            <i />
            {value === null ? 'No sync pattern' : !out ? 'In sync' : value > 0 ? 'Audio late' : 'Audio early'}
          </em>
        </div>
        <canvas ref={gauge} role="img" aria-label="Audio offset" />
        <canvas ref={wave} role="img" aria-label="Sound around the flash" />
        <div className="vbv-ls-bar">
          <Segmented<string> value={String(span)} onChange={(v) => setSpan(Number(v))} options={SPANS.map(([v, l]) => ({ value: String(v), label: l }))} />
        </div>
        <canvas ref={line} role="img" aria-label="Audio offset history" />
      </div>
      <div className="vbv-ls-side">
        <table>
          <thead>
            <tr>
              <th>Channel</th>
              <th>Offset</th>
              <th>Frames</th>
            </tr>
          </thead>
          <tbody>
            {(last?.channels ?? []).map((o, i) => (
              <tr key={i} className={o != null && Math.abs(o) > tol ? 'warn' : ''}>
                <td>
                  <i className={lit && o != null ? 'on' : ''} />
                  {i + 1}
                </td>
                <td>{msText(o)}</td>
                <td>{frameText(o, fps)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl>
          {rows.map(([k, v]) => (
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
