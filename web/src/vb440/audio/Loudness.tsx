// La sonie (R17, R18, R22) : la frise (momentanée en clair, court terme en foncé, au-dessus de la
// cible en ambre, au-dessus de l'échelle en rouge ; repères de Reset ; curseur avec heure, valeurs,
// max et min), la durée de la frise (30 s à 1 h 30), le radar (un tour = une période, aiguille,
// tour précédent estompé devant elle, anneaux haut / cible / bas de l'échelle) et la colonne des
// chiffres : Momentary, Shortterm (max, min), Integrated, LRA, True peak, Scale, Unit, iTime,
// Reset. Tout est calculé (BS.1770-4, EBU R128) sur le PCM de la DEMO, groupe par groupe.
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { openContextMenu } from '@strata/ui';
import type { Service } from '../demo';
import { LAG, Layer, Pace, edge } from '../scroll';
import { T0, clock, hhmmss, sim, useCanvas, useNow } from '../sim';
import { dbfs } from './bs1770';
import { blockAt, sessionOf, timeOfBlock } from './demo-audio';
import { alpha, fmtL, pal } from './paint';
import { can } from '../../rights';

export type Scale = 'ebu9' | 'ebu18' | 'full';
export type Unit = 'LUFS' | 'LKFS' | 'LU';
export interface LoudCfg {
  scale: Scale;
  unit: Unit;
  /** La cible : −23 (EBU R128) ou −24 (ATSC A/85). */
  target: number;
  radarQ: 'm' | 's';
  radarPeriod: number;
  span: number;
}
export const defaultLoud = (): LoudCfg => ({ scale: 'ebu9', unit: 'LUFS', target: -23, radarQ: 's', radarPeriod: 60, span: 60 });

const SCALE_LABEL: Record<Scale, string> = { ebu9: 'EBU +9', ebu18: 'EBU +18', full: 'Full scale' };
/** Le haut et le bas de l'échelle (LUFS). */
function range(c: LoudCfg): [number, number] {
  if (c.scale === 'ebu9') return [c.target - 18, c.target + 9];
  if (c.scale === 'ebu18') return [c.target - 36, c.target + 18];
  return [-70, 0];
}
/** La place (0,13 au centre à 1 au bord) d'une sonie sur le radar et dans la frise. Le bas de
 *  l'échelle EBU à 0,49, le haut à 0,83 (relevés sur R18) ; pleine échelle : −70 à 0 linéaire. */
function place(c: LoudCfg, l: number): number {
  if (!(l > -200)) return 0.13;
  const [lo, hi] = range(c);
  const v = c.scale === 'full' ? 0.13 + (0.87 * (l - lo)) / (hi - lo) : 0.49 + (0.34 * (l - lo)) / (hi - lo);
  return Math.max(0.13, Math.min(1, v));
}
const rel = (c: LoudCfg) => (c.unit === 'LU' ? c.target : 0);
const fmtSpan = (s: number) => (s >= 3600 ? `${+(s / 3600).toFixed(1)}h` : s >= 60 ? `${+(s / 60).toFixed(1)}m` : `${Math.round(s)}s`);
const SPAN_MIN = 30;
const SPAN_MAX = 5400;
const spanPos = (s: number) => Math.log(SPAN_MAX / s) / Math.log(SPAN_MAX / SPAN_MIN);

// ---------- La frise ----------

function Timeline({ svc, gi, cfg }: { svc: Service; gi: number; cfg: LoudCfg }) {
  const [hover, setHover] = useState<number | null>(null);
  const last = useRef('');
  const [layer, pace] = useState<[Layer, Pace]>(() => [new Layer(), new Pace()])[0];
  const ref = useCanvas((ctx, w, h, live, el) => {
    const now = edge(live, LAG.loudness);
    const fixed = `${hover}|${cfg.span}|${cfg.scale}|${cfg.target}|${w}|${h}|${document.documentElement.dataset.theme}|${sessionOf(svc).loud[gi].marks.length}|${gi}`;
    if (sim.smooth && !pace.due(now, w / cfg.span / 1000, fixed)) return;
    const key = sim.smooth ? '' : `${Math.floor(now / 100)}|${hover}|${cfg.span}|${cfg.scale}|${cfg.target}|${w}|${document.documentElement.dataset.theme}|${sessionOf(svc).loud[gi].marks.length}|${sessionOf(svc).next}|${gi}`;
    if (key && key === last.current) return;
    last.current = key;
    const p = pal(el);
    const s = sessionOf(svc);
    ctx.clearRect(0, 0, w, h);
    const t1 = now;
    const t0 = now - cfg.span * 1000;
    const xOf = (t: number) => ((t - t0) / (t1 - t0)) * w;
    const top = 26;
    const mid = top + (h - top) / 2;
    const half = (h - top) / 2 - 2;
    const hOf = (l: number) => ((place(cfg, l) - 0.13) / 0.87) * half;
    const [, hi] = range(cfg);
    const hT = hOf(cfg.target);
    const hHi = hOf(hi);
    const done = s.done(now);
    // Une colonne par pixel : le plus haut de la momentanée et du court terme.
    const column = (ctx: CanvasRenderingContext2D, x: number, ta: number, tb: number) => {
      const b0 = blockAt(ta);
      const b1 = Math.min(done, blockAt(tb));
      let m = NaN;
      let st = NaN;
      for (let b = b0; b <= b1; b++) {
        const a = s.series(gi, 'm', b);
        const c = s.series(gi, 's', b);
        if (!Number.isNaN(a) && !(a <= m)) m = a;
        if (!Number.isNaN(c) && !(c <= st)) st = c;
      }
      if (Number.isNaN(m) || m === -Infinity) return;
      const band = (hh: number, a: string, b: string, c: string) => {
        const g1 = Math.min(hh, hT);
        ctx.fillStyle = a;
        ctx.fillRect(x, mid - g1, 1, 2 * g1);
        if (hh > hT) {
          ctx.fillStyle = b;
          const g2 = Math.min(hh, hHi);
          ctx.fillRect(x, mid - g2, 1, g2 - hT);
          ctx.fillRect(x, mid + hT, 1, g2 - hT);
        }
        if (hh > hHi) {
          ctx.fillStyle = c;
          ctx.fillRect(x, mid - hh, 1, hh - hHi);
          ctx.fillRect(x, mid + hHi, 1, hh - hHi);
        }
      };
      band(hOf(m), p.okFill, p.warn, p.err);
      if (!Number.isNaN(st) && st > -Infinity) band(hOf(st), p.okDeep, alpha(p.warn, 0.75), alpha(p.err, 0.75));
    };
    if (sim.smooth) {
      // Des colonnes calées sur le temps (pas sur le bord) : elles défilent sans changer de forme.
      const col = (t1 - t0) / w;
      const end = Math.ceil((t1 - T0) / col);
      layer.paint(w + 1, h, `${end}|${s.next}|${fixed}`, (c) => {
        for (let k = 0; k <= w; k++) column(c, k, T0 + (end - 1 - w + k) * col, T0 + (end - w + k) * col);
      });
      layer.put(ctx, -1 + (T0 + end * col - t1) / col, 0, [0, 0, w, h]);
    } else for (let x = 0; x < w; x++) column(ctx, x, t0 + (x / w) * (t1 - t0), t0 + ((x + 1) / w) * (t1 - t0));
    // La ligne de cible au centre.
    ctx.fillStyle = alpha(p.panel, 0.5);
    ctx.fillRect(0, mid - 0.5, w, 1);
    // L'heure : un repère toutes les 5 s … 30 min selon la durée.
    const steps = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];
    const step = (steps.find((k) => (k * w) / cfg.span >= 110) ?? 3600) * 1000;
    ctx.font = '500 11px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) {
      const x = (sim.smooth ? xOf(t) : Math.round(xOf(t))) + 0.5;
      ctx.fillStyle = alpha(p.t1, 0.35);
      ctx.fillRect(x - 0.5, top, 1, h - top);
      ctx.fillStyle = p.t2;
      const c = clock(t);
      const lab = step >= 60000 ? `${String(c.h).padStart(2, '0')}:${String(c.m).padStart(2, '0')}:00` : hhmmss(t);
      if (x > 26 && x < w - 26) ctx.fillText(lab, x, 4);
    }
    // Les Reset.
    for (const m of s.loud[gi].marks) {
      if (m < t0 || m > t1) continue;
      ctx.fillStyle = p.t1;
      ctx.fillRect(Math.round(xOf(m)), top - 4, 1.5, h - top + 4);
    }
    if (hover !== null) {
      ctx.fillStyle = p.accent;
      ctx.fillRect(Math.round(hover * w), top - 4, 1, h - top + 4);
    }
  });
  const now = useNow(200);
  let read: { t: number; m: number; s: number; mx: number; mn: number } | null = null;
  if (hover !== null) {
    const s = sessionOf(svc);
    const t = now - (1 - hover) * cfg.span * 1000;
    const b = Math.min(blockAt(t), s.done(now));
    let mx = -Infinity;
    let mn = Infinity;
    for (let k = blockAt(now - cfg.span * 1000); k <= s.done(now); k++) {
      const v = s.series(gi, 'm', k);
      if (Number.isNaN(v)) continue;
      mx = Math.max(mx, v);
      mn = Math.min(mn, v);
    }
    read = { t, m: s.series(gi, 'm', b), s: s.series(gi, 's', b), mx, mn };
  }
  const r = rel(cfg);
  const f = (v: number) => (Number.isNaN(v) ? '–' : fmtL(v, 1, r));
  return (
    <div className="au-tl">
      <canvas
        ref={ref}
        className="au-tl-c"
        role="img"
        aria-label="Loudness timeline"
        onMouseMove={(e) => {
          const b = e.currentTarget.getBoundingClientRect();
          setHover(Math.max(0, Math.min(1, (e.clientX - b.left) / b.width)));
        }}
        onMouseLeave={() => setHover(null)}
      />
      {read && hover !== null && (
        <div className="au-tl-read" style={hover > 0.6 ? { right: `${(1 - hover) * 100 + 1}%` } : { left: `${hover * 100 + 1}%` }}>
          <span>{hhmmss(read.t)}</span>
          <span>
            M <b>{f(read.m)}</b>
          </span>
          <span>
            S <b>{f(read.s)}</b>
          </span>
          <span>
            max <b>{read.mx > -Infinity ? f(read.mx) : '–'}</b>
          </span>
          <span>
            min <b>{read.mn < Infinity ? f(read.mn) : '–'}</b>
          </span>
        </div>
      )}
    </div>
  );
}

function Span({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const marks: [number, string][] = [
    [5400, '1.5h'],
    [3600, '60m'],
    [1800, '30m'],
    [900, '15m'],
    [300, '5m'],
    [120, '2m'],
    [60, '1m'],
  ];
  const pos = spanPos(value);
  return (
    <div className="au-span">
      <div className="au-span-marks" aria-hidden>
        {marks
          .filter(([s]) => Math.abs(spanPos(s) - pos) > 0.06)
          .map(([s, l]) => (
            <span key={s} style={{ left: `${spanPos(s) * 100}%` }}>
              {l}
            </span>
          ))}
        <b style={{ left: `${pos * 100}%` }}>{fmtSpan(value)}</b>
      </div>
      <input
        type="range"
        min={0}
        max={1000}
        value={Math.round(pos * 1000)}
        aria-label="Timeline period"
        aria-valuetext={fmtSpan(value)}
        step={4}
        onChange={(e) => onChange(SPAN_MAX / Math.exp((Number(e.target.value) / 1000) * Math.log(SPAN_MAX / SPAN_MIN)))}
      />
    </div>
  );
}

// ---------- Le radar ----------

const PERIODS = [60, 180, 600, 1800];
/** Les angles (degrés depuis le haut, sens horaire) des inscriptions de l'anneau. */
const ARC = { itime: 17, period: 37, scale: 54, q: 138 };

function drawArcText(ctx: CanvasRenderingContext2D, text: string, cx: number, cy: number, r: number, deg: number, bottom = false) {
  const total = ctx.measureText(text).width / r;
  let a = (deg * Math.PI) / 180 + (bottom ? total / 2 : -total / 2);
  for (const ch of text) {
    const cw = ctx.measureText(ch).width / r;
    const m = a + (bottom ? -cw / 2 : cw / 2);
    ctx.save();
    ctx.translate(cx + Math.sin(m) * r, cy - Math.cos(m) * r);
    ctx.rotate(bottom ? m + Math.PI : m);
    ctx.fillText(ch, 0, 0);
    ctx.restore();
    a += bottom ? -cw : cw;
  }
}

const fmtITime = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return [String(s), 's'];
  if (s < 3600) return [String(Math.floor(s / 60)), 'm'];
  return [`${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`, ''];
};

function Radar({ svc, gi, cfg, set }: { svc: Service; gi: number; cfg: LoudCfg; set: (p: Partial<LoudCfg>) => void }) {
  const last = useRef('');
  // Une source réelle : l'aiguille tourne à chaque image ; le tracé et les inscriptions, eux, ne
  // changent qu'à chaque bloc de 100 ms.
  const [under, over, pace] = useState<[Layer, Layer, Pace]>(() => [new Layer(), new Layer(), new Pace()])[0];
  const ref = useCanvas((screen, w, h, live, el) => {
    const now = edge(live, LAG.loudness);
    const smooth = sim.smooth;
    const fixed = `${cfg.radarQ}|${cfg.radarPeriod}|${cfg.scale}|${cfg.unit}|${cfg.target}|${document.documentElement.dataset.theme}|${sessionOf(svc).loud[gi].marks.length}|${gi}`;
    if (smooth && !pace.due(now, (Math.min(w, h) * 0.455 * 2 * Math.PI) / (cfg.radarPeriod * 1000), `${fixed}|${w}|${h}`)) return;
    const key = smooth ? '' : `${Math.floor(now / 50)}|${cfg.radarQ}|${cfg.radarPeriod}|${cfg.scale}|${cfg.unit}|${cfg.target}|${w}|${h}|${document.documentElement.dataset.theme}|${sessionOf(svc).loud[gi].marks.length}|${sessionOf(svc).next}`;
    if (key && key === last.current) return;
    last.current = key;
    const p = pal(el);
    const s = sessionOf(svc);
    screen.clearRect(0, 0, w, h);
    const size = Math.min(w, h);
    const cx = w / 2;
    const cy = h / 2;
    const R = size * 0.455;
    const rad = (l: number) => place(cfg, l) * R;
    const per = cfg.radarPeriod * 1000;
    const ang = (t: number) => (((t - T0) % per) / per) * Math.PI * 2;
    const [lo, hi] = range(cfg);
    const N = 720;
    const done = s.done(now);
    const paint = (l: Layer, draw: (ctx: CanvasRenderingContext2D) => void) => {
      if (!smooth) return draw(screen);
      l.paint(w, h, `${done}|${fixed}`, draw);
      l.put(screen, 0, 0, [0, 0, w, h]);
    };
    // Le bord du tracé, et l'aiguille (au même endroit en DEMO).
    const tNow = timeOfBlock(done + 1);
    const tNeedle = smooth ? Math.max(tNow, now) : tNow;
    paint(under, (ctx) => {
      // Le fond : anneau extérieur, rayons, anneaux de l'échelle.
      ctx.lineWidth = 1;
      ctx.strokeStyle = p.line2;
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = p.line;
      ctx.beginPath();
      ctx.arc(cx, cy, R * 1.04, -Math.PI / 2 - 0.05, Math.PI * 1.5 - 0.05);
      ctx.stroke();
      for (let k = 0; k < 12; k++) {
        const a = (k * Math.PI) / 6;
        ctx.beginPath();
        ctx.moveTo(cx + Math.sin(a) * rad(lo), cy - Math.cos(a) * rad(lo));
        ctx.lineTo(cx + Math.sin(a) * R, cy - Math.cos(a) * R);
        ctx.stroke();
      }
      for (const l of [lo, hi]) {
        ctx.beginPath();
        ctx.arc(cx, cy, rad(l), 0, Math.PI * 2);
        ctx.stroke();
      }
      // Les mesures : 720 pas sur le tour ; devant l'aiguille, le tour précédent, estompé.
      const q = cfg.radarQ;
      const a0 = ang(tNow);
      const start = tNow - (a0 / (Math.PI * 2)) * per;
      const pts: { a: number; r: number; old: boolean }[] = [];
      for (let i = 0; i <= N; i++) {
        const a = (i / N) * Math.PI * 2;
        let t = start + (i / N) * per;
        const old = t > tNow;
        if (old) t -= per;
        const v = s.series(gi, q, blockAt(t));
        pts.push({ a, r: Number.isNaN(v) ? 0 : rad(v), old });
      }
      const wedge = (filter: (o: boolean) => boolean, fill: string | CanvasGradient) => {
        ctx.beginPath();
        let open = false;
        for (let i = 0; i < pts.length; i++) {
          const pt = pts[i];
          if (!filter(pt.old) || pt.r <= 0) {
            if (open) {
              ctx.lineTo(cx, cy);
              open = false;
            }
            continue;
          }
          const x = cx + Math.sin(pt.a) * pt.r;
          const y = cy - Math.cos(pt.a) * pt.r;
          if (!open) {
            ctx.moveTo(cx, cy);
            open = true;
          }
          ctx.lineTo(x, y);
        }
        if (open) ctx.lineTo(cx, cy);
        ctx.fillStyle = fill;
        ctx.fill();
      };
      const layer = (old: boolean, k: number) => {
        // Chaque couleur dans son anneau : sous l'échelle, jusqu'à la cible, au-dessus, hors échelle.
        const rings: [number, number, string][] = [
          [0, rad(lo), p.okDeep],
          [rad(lo), rad(cfg.target), p.okFill],
          [rad(cfg.target), rad(hi), p.warn],
          [rad(hi), R * 1.2, p.err],
        ];
        ctx.save();
        ctx.globalAlpha = k;
        for (const [r1, r2, col] of rings) {
          if (r2 <= r1) continue;
          ctx.save();
          ctx.beginPath();
          ctx.arc(cx, cy, r2, 0, Math.PI * 2);
          if (r1 > 0) ctx.arc(cx, cy, r1, 0, Math.PI * 2, true);
          ctx.clip();
          wedge((o) => o === old, col);
          ctx.restore();
        }
        ctx.restore();
      };
      layer(true, 0.38);
      layer(false, 1);
    });
    const ctx = screen;
    const a0 = ang(tNeedle);
    // L'estompage juste devant l'aiguille.
    const fade = ctx.createConicGradient(a0 - Math.PI / 2, cx, cy);
    fade.addColorStop(0, alpha(p.panel, 1));
    fade.addColorStop(0.09, alpha(p.panel, 0));
    fade.addColorStop(1, alpha(p.panel, 0));
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, R - 1, a0 - Math.PI / 2, a0 - Math.PI / 2 + 0.6);
    ctx.closePath();
    ctx.fillStyle = fade;
    ctx.fill();
    // La cible.
    ctx.strokeStyle = p.ok;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, rad(cfg.target), 0, Math.PI * 2);
    ctx.stroke();
    // Le centre.
    ctx.fillStyle = alpha(p.accent, 0.28);
    ctx.beginPath();
    ctx.arc(cx, cy, 0.13 * R, 0, Math.PI * 2);
    ctx.fill();
    // Les Reset (pointillés) et l'aiguille.
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = alpha(p.t1, 0.55);
    ctx.lineWidth = 1;
    for (const m of s.loud[gi].marks) {
      if (m < tNow - per || m > tNow) continue;
      const a = ang(m);
      ctx.beginPath();
      ctx.moveTo(cx + Math.sin(a) * 0.13 * R, cy - Math.cos(a) * 0.13 * R);
      ctx.lineTo(cx + Math.sin(a) * R, cy - Math.cos(a) * R);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.strokeStyle = p.t1;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.sin(a0) * R * 1.04, cy - Math.cos(a0) * R * 1.04);
    ctx.stroke();
    ctx.fillStyle = p.t1;
    ctx.beginPath();
    ctx.arc(cx, cy, 2.2, 0, Math.PI * 2);
    ctx.fill();
    paint(over, (ctx) => {
      // Les chiffres des anneaux, en haut.
      const r = rel(cfg);
      ctx.font = `500 ${Math.max(10, size * 0.032)}px Inter, system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (const l of [hi, cfg.target, lo]) {
        ctx.fillStyle = l === cfg.target ? p.t1 : p.t2;
        ctx.fillText(fmtL(l, 0, r), cx, cy - rad(l) + 3);
      }
      // Les inscriptions de l'anneau.
      ctx.font = `500 ${Math.max(10, size * 0.034)}px Inter, system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      const L = s.loud[gi];
      const [iv, iu] = fmtITime(now - timeOfBlock(L.from));
      const rt = R * 1.04 + size * 0.022;
      ctx.fillStyle = p.t2;
      drawArcText(ctx, `${iv}${iu} iTime`, cx, cy, rt, ARC.itime);
      drawArcText(ctx, fmtSpan(cfg.radarPeriod), cx, cy, rt, ARC.period);
      drawArcText(ctx, SCALE_LABEL[cfg.scale], cx, cy, rt, ARC.scale);
      ctx.fillStyle = p.t3;
      drawArcText(ctx, cfg.radarQ === 'm' ? 'MOMENTARY' : 'SHORTTERM', cx, cy, rt, ARC.q, true);
    });
  });
  // Des boutons posés sur les inscriptions de l'anneau.
  const btn = (deg: number, label: string, onClick: (e: MouseEvent) => void, wpct = 13) => {
    const a = (deg * Math.PI) / 180;
    const r = 0.455 * 1.04 + 0.022;
    return (
      <button type="button" className="au-arc-btn" aria-label={label} title={label} onClick={onClick} style={{ left: `${50 + Math.sin(a) * r * 100}%`, top: `${50 - Math.cos(a) * r * 100}%`, width: `${wpct}%` }} />
    );
  };
  const at = (e: MouseEvent) => ({ clientX: e.clientX, clientY: e.clientY + 8, currentTarget: e.currentTarget });
  return (
    <div className="au-radar">
      <canvas ref={ref} className="au-radar-c" role="img" aria-label="Loudness radar" />
      {btn(ARC.period, 'Radar period', (e) =>
        openContextMenu(
          at(e),
          PERIODS.map((x) => ({ label: fmtSpan(x), side: x === cfg.radarPeriod ? '✓' : undefined, onClick: () => set({ radarPeriod: x }) })),
        ),
      )}
      {btn(ARC.scale, 'Scale', (e) => scaleMenu(e, cfg, set), 16)}
      {btn(ARC.q, 'Radar measure', () => set({ radarQ: cfg.radarQ === 'm' ? 's' : 'm' }), 22)}
    </div>
  );
}

function scaleMenu(e: MouseEvent, cfg: LoudCfg, set: (p: Partial<LoudCfg>) => void) {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  openContextMenu(
    { clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget },
    (Object.keys(SCALE_LABEL) as Scale[]).map((k) => ({ label: SCALE_LABEL[k], side: k === cfg.scale ? '✓' : undefined, onClick: () => set({ scale: k }) })),
  );
}

// ---------- Les chiffres ----------

/** Un nouveau rendu toutes les `ms` (les mesures avancent même horloge figée, au rattrapage). */
function useTick(ms: number) {
  const [n, setN] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
  return n;
}

function Numbers({ svc, gi, cfg, set }: { svc: Service; gi: number; cfg: LoudCfg; set: (p: Partial<LoudCfg>) => void }) {
  const now = useNow(200);
  const tick = useTick(200);
  const s = sessionOf(svc);
  const L = s.loud[gi];
  const b = s.done(now);
  const m = s.series(gi, 'm', b);
  const st = s.series(gi, 's', b);
  const I = L.hi.integrated();
  const lra = L.hs.lra();
  void tick;
  const tp = dbfs(L.tp);
  const r = rel(cfg);
  const [, hi] = range(cfg);
  const unit = cfg.unit;
  // Une source réelle : la sonie est une information, sans couleur d'alerte.
  const info = !!svc.live;
  const tone = (v: number) => (info || Number.isNaN(v) ? '' : v > hi ? 'bad' : v > cfg.target + 1 ? 'warn' : '');
  const iTone = info || I === null || I === -Infinity ? '' : I - cfg.target > 0.5 || I - cfg.target < -1 ? 'warn' : '';
  const n = (v: number) => (Number.isNaN(v) ? '–' : fmtL(v, 0, r));
  const [iv, iu] = fmtITime(now - timeOfBlock(L.from));
  const unitMenu = (e: MouseEvent) => {
    const rc = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: rc.left, clientY: rc.bottom + 4, currentTarget: e.currentTarget }, [
      { label: 'LUFS', side: unit === 'LUFS' ? '✓' : 'EBU R128 · −23', onClick: () => set({ unit: 'LUFS', target: -23 }) },
      { label: 'LKFS', side: unit === 'LKFS' ? '✓' : 'ATSC A/85 · −24', onClick: () => set({ unit: 'LKFS', target: -24 }) },
      { label: 'LU', side: unit === 'LU' ? '✓' : undefined, onClick: () => set({ unit: 'LU' }) },
    ]);
  };
  const q = (id: 'm' | 's', label: string, v: number, mx: number, mn: number) => (
    <div className={`au-q${cfg.radarQ === id ? ' sel' : ''}`}>
      <button type="button" className="au-q-l" aria-pressed={cfg.radarQ === id} onClick={() => set({ radarQ: id })}>
        {label}
      </button>
      <div className="au-q-v">
        <b className={tone(v)}>{n(v)}</b>
        <small>
          <span>{mx > -Infinity ? fmtL(mx, 0, r) : '–'} max</span>
          <span>{mn < Infinity ? fmtL(mn, 0, r) : '–'} min</span>
        </small>
      </div>
    </div>
  );
  return (
    <div className="au-nums">
      {q('m', 'MOMENTARY', m, L.mMax, L.mMin)}
      {q('s', 'SHORTTERM', st, L.sMax, L.sMin)}
      <div className="au-q">
        <span className="au-q-l">INTEGRATED</span>
        <div className="au-q-v">
          <b className={`big ${iTone}`}>{fmtL(I, 1, r)}</b>
          <em className={iTone}>{unit}</em>
        </div>
      </div>
      <div className="au-kv">
        <span>LRA</span>
        <b>{lra === null ? '–' : lra > -Infinity ? `${lra.toFixed(1)} LU` : '-∞'}</b>
      </div>
      <div className="au-kv">
        <span>True peak</span>
        <b className={!info && tp > -1 ? 'warn' : ''}>{tp > -Infinity ? `${tp.toFixed(1)} dBTP` : '–'}</b>
      </div>
      <hr />
      <div className="au-kv">
        <span>Scale</span>
        <button type="button" aria-haspopup="menu" onClick={(e) => scaleMenu(e, cfg, set)}>
          {SCALE_LABEL[cfg.scale]}
        </button>
      </div>
      <div className="au-kv">
        <span>Unit</span>
        <button type="button" aria-haspopup="menu" onClick={unitMenu}>
          {unit}
        </button>
      </div>
      <hr />
      <div className="au-kv">
        <span>iTime</span>
        <b>
          {iv}
          <small>{iu}</small>
        </b>
      </div>
      <button type="button" className="st-btn danger au-reset" disabled={!can('probe.reset')} onClick={() => s.reset(gi, sim.now())}>
        Reset
      </button>
    </div>
  );
}

export function Loudness({ svc, gi, cfg, set }: { svc: Service; gi: number; cfg: LoudCfg; set: (p: Partial<LoudCfg>) => void }) {
  return (
    <div className="au-loud">
      <Timeline svc={svc} gi={gi} cfg={cfg} />
      <Span value={cfg.span} onChange={(v) => set({ span: v })} />
      <Radar svc={svc} gi={gi} cfg={cfg} set={set} />
      <Numbers svc={svc} gi={gi} cfg={cfg} set={set} />
    </div>
  );
}
