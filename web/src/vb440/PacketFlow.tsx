// Packet Flow (R02) : Primary et Secondary côte à côte, deux nuages de paquets de même échelle
// (une rangée par 100 ms, la plus récente en haut ; abscisse : écart entre paquets), et au centre
// les paquets reçus en premier sur chaque chemin, l'heure, l'état de la protection ST 2022-7, les
// pertes rattrapables par chemin et non rattrapables, l'écart de chemin. Essence au choix.
import { useRef, useState } from 'react';
import { Badge, SubTabs } from '@strata/ui';
import { iatUs, type Essence, type Flow, type Service } from './demo';
import { ROW_MS, dateTime, firstOn, fmtCount, label, pair, pathDiffUs, pfRow, pfScale, protection } from './demo-net';
import { usePal, type Pal } from './netcharts';
import { T0, cssPx, hhmmss, useCanvas, useNow } from './sim';
import './net.css';

const NB = '\u202f';
const chosen: Record<string, Essence> = {};
const FONT = 'Inter, system-ui, sans-serif';

/** Le nuage d'un chemin. `side` : où sont les heures (à gauche du Secondary, à droite du Primary). */
function Cloud({ svc, f, side }: { svc: Service; f: Flow; side: 'left' | 'right' }) {
  const pal = usePal();
  const last = useRef('');
  const ref = useCanvas((ctx, w, h, now, el) => {
    const k = `${Math.floor(now / 50)}|${w}|${h}|${document.documentElement.dataset.theme}`;
    if (k === last.current) return;
    last.current = k;
    draw(ctx, w, h, now, svc, f, side, pal(el), cssPx(el, '--pf-pitch', 4));
  });
  return <canvas ref={ref} className="vb-pf-cloud" role="img" aria-label={`${f.role} packet flow`} title={svc.live?.reason ?? undefined} />;
}

const TIME_W = 34;
const HEAD = 22;
function draw(ctx: CanvasRenderingContext2D, w: number, h: number, now: number, svc: Service, f: Flow, side: 'left' | 'right', pal: Pal, pitch: number) {
  ctx.clearRect(0, 0, w, h);
  const x0 = side === 'left' ? TIME_W : 0;
  const x1 = side === 'left' ? w : w - 10;
  const top = HEAD;
  const n = iatUs(f);
  const { max, step } = pfScale(f);
  const px = (us: number) => x0 + 6 + (us / max) * (x1 - x0 - 12);
  ctx.fillStyle = pal.well;
  ctx.fillRect(x0, top, x1 - x0, h - top);
  // Graduations de l'abscisse.
  ctx.font = `400 10px ${FONT}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  for (let v = 0; v <= max + 1e-9; v += step) {
    const x = Math.round(px(v)) + 0.5;
    ctx.fillStyle = pal.grid;
    ctx.fillRect(x - 0.5, top, 1, h - top);
    ctx.fillStyle = pal.axis;
    ctx.fillRect(x - 0.5, top - 5, 1, 5);
    const us = v >= 1000 ? `${+(v / 1000).toFixed(2)}${NB}ms` : `${+v.toFixed(2)}${NB}µs`;
    if (x < x1 - 20) ctx.fillText(us, x - 3, top - 12);
  }
  // Rangées : la plus récente en haut, défilement continu.
  const rowNow = Math.floor((now - T0) / ROW_MS);
  const frac = ((now - T0) % ROW_MS) / ROW_MS;
  const rows = Math.ceil((h - top) / pitch) + 1;
  const dash = Math.max(2, (x1 - x0) * 0.008);
  const halo = Math.max(4, (x1 - x0) * 0.045);
  const core = Math.max(1.5, (x1 - x0) * 0.012);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, top, x1 - x0, h - top);
  ctx.clip();
  const marks: number[] = [];
  for (let k = 1; k <= rows; k++) {
    const r = rowNow - k;
    const y = top + (k - 1 + frac) * pitch;
    const row = pfRow(svc, f, r);
    const rh = Math.max(1, pitch - 1);
    if (row.cut) {
      ctx.fillStyle = pal.errSoft;
      ctx.fillRect(x0, y, x1 - x0, pitch);
      marks.push(y);
      continue;
    }
    let mx = 0;
    for (const s of row.samples) mx = Math.max(mx, s);
    ctx.fillStyle = pal.line;
    ctx.fillRect(px(0), y + rh / 2 - 0.5, px(mx * n) - px(0), 1);
    ctx.fillStyle = pal.cloud;
    for (const s of row.samples) ctx.fillRect(px(s * n) - dash / 2, y, dash, rh);
    if (f.pps * (ROW_MS / 1000) >= 40)
      for (const m of row.modes) {
        ctx.fillStyle = pal.cloudHi;
        ctx.globalAlpha = 0.45;
        ctx.fillRect(px(m * n) - halo / 2, y, halo, rh);
        ctx.globalAlpha = 1;
        ctx.fillStyle = pal.core;
        ctx.fillRect(px(m * n) - core / 2, y, core, rh);
      }
    if (row.lost) {
      const gap = (row.lost + 1) * n;
      const x = Math.min(px(gap), x1 - 8);
      ctx.fillStyle = pal.err;
      ctx.fillRect(px(0), y + rh / 2 - 0.5, x - px(0), 1);
      ctx.fillRect(x - 3, y - 1, 7, rh + 2);
      marks.push(y);
    }
  }
  ctx.restore();
  // Les heures (toutes les 5 s) et les pertes, sur le bord intérieur.
  const tx = side === 'left' ? x0 : x1;
  ctx.fillStyle = pal.axis;
  ctx.textAlign = 'right';
  ctx.font = `400 10px ${FONT}`;
  const first = Math.floor(now / 5000) * 5000;
  for (let t = first; ; t -= 5000) {
    const y = top + ((now - t) / ROW_MS) * pitch;
    if (y > h - 4) break;
    if (y < top + 4) continue;
    ctx.fillStyle = pal.axis;
    ctx.fillRect(side === 'left' ? tx - 5 : tx, Math.round(y), 5, 1);
    if (side === 'left') {
      const s = Math.round((t / 1000) % 60);
      ctx.fillText(`:${String(s === 60 ? 0 : s).padStart(2, '0')}`, tx - 8, y + 0.5);
    }
  }
  ctx.fillStyle = pal.err;
  for (const y of marks) ctx.fillRect(side === 'left' ? tx - 4 : tx + 1, y, 3, pitch);
}

function Split({ svc, e, now }: { svc: Service; e: Essence; now: number }) {
  const fo = firstOn(svc, e, now);
  const tot = fo ? fo.Primary + fo.Secondary : 0;
  const side = (r: 'Primary' | 'Secondary') => {
    if (!fo || !tot) return { pct: 0, txt: '–' };
    const pct = (fo[r] / tot) * 100;
    return { pct, txt: pct >= 1 ? `${pct.toFixed(0)}${NB}%` : `${fmtCount(fo[r])}${NB}packets` };
  };
  const p = side('Primary');
  const s = side('Secondary');
  return (
    <div className="vb-pf-split" role="group" aria-label="Packets received first on">
      <span className="p">
        <i style={{ width: `${p.pct}%` }} />
        <em>Primary</em>
        <b>{p.txt}</b>
      </span>
      <span className="s">
        <i style={{ width: `${s.pct}%` }} />
        <b>{svc.redundant ? s.txt : '–'}</b>
        <em>Secondary</em>
      </span>
    </div>
  );
}

function Center({ svc, e, off }: { svc: Service; e: Essence; off?: string }) {
  const now = useNow(250);
  const pr = protection(svc, e, now);
  const d = pathDiffUs(svc, e, now);
  const n = (v: number | null) => (v === null ? '–' : fmtCount(v));
  return (
    <div className="vb-pf-mid">
      <div className="vb-pf-k">
        <label>Current time</label>
        <b className="num">{hhmmss(now)}</b>
      </div>
      <div className="vb-pf-k">
        <label>Protection status</label>
        {off ? <b>–</b> : <Badge tone={pr.tone === 'none' ? undefined : pr.tone}>{pr.status}</Badge>}
        {!off && pr.since !== null && <span className="since">since {dateTime(pr.since)}</span>}
      </div>
      <div className="vb-pf-k">
        <label>Recoverable loss</label>
        <span className="two">
          <span>
            <b className="num">{n(pr.recoverable.Primary)}</b>
            <small>Primary</small>
          </span>
          <span>
            <b className="num">{n(pr.recoverable.Secondary)}</b>
            <small>Secondary</small>
          </span>
        </span>
      </div>
      <div className="vb-pf-k">
        <label>Unrecoverable loss</label>
        <b className={`num${pr.unrecoverable ? ' bad' : ''}`}>{n(pr.unrecoverable)}</b>
      </div>
      <div className="vb-pf-k">
        <label>Path differential</label>
        <b className="num" title="Primary − Secondary">
          {d === null ? '–' : `${d >= 0 ? '+' : '−'}${Math.abs(d).toFixed(3)}${NB}µs`}
        </b>
      </div>
    </div>
  );
}

/** `off` : la source n'a pas de flux IP (SDI, NDI, flux réseau…) : « – » et le motif au survol. */
export function PacketFlowView({ svc, off }: { svc: Service; off?: string }) {
  const ess = svc.flows.map((f) => f.essence).filter((x, i, a) => a.indexOf(x) === i);
  const [e0, setE] = useState<Essence>(chosen[svc.id] && ess.includes(chosen[svc.id]) ? chosen[svc.id] : ess[0]);
  // Les essences d'une source réelle arrivent avec la première mesure.
  const e = ess.includes(e0) ? e0 : ess[0];
  const pick = (x: Essence) => {
    chosen[svc.id] = x;
    setE(x);
  };
  const now = useNow(250);
  const [p, s] = pair(svc, e);
  return (
    <div className="vb-pf" title={off}>
      <div className="vb-subhead">
        <SubTabs<Essence> items={ess.map((x) => ({ id: x, label: label(svc, x) }))} value={e} onChange={pick} />
      </div>
      <div className="vb-pf-head">
        <span className="t">Primary</span>
        <div className="vb-pf-first">
          <label>Packets received first on</label>
          <Split svc={svc} e={e} now={now} />
        </div>
        <span className="t">Secondary</span>
      </div>
      <div className="vb-pf-body">
        <div className="vb-pf-col">{p ? <Cloud key={p.id} svc={svc} f={p} side="right" /> : off ? <div className="vb-pf-none">–</div> : null}</div>
        <Center svc={svc} e={e} off={off} />
        <div className="vb-pf-col">{s ? <Cloud key={s.id} svc={svc} f={s} side="left" /> : <div className="vb-pf-none">–</div>}</div>
      </div>
    </div>
  );
}
