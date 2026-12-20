// Les bargraphes par canal (R22) : un cadre par service, le nom de chaque canal, l'échelle dBFS
// de 0 (haut) à 60 (bas), la crête échantillon (retombée 20 dB/s), le RMS (trait) et la crête
// tenue 2 s ; un bouton S (solo) sous chaque barre, puis l'accolade de chaque groupe (7.1…) qui
// choisit le groupe mesuré par Room et la sonie. Clic droit sur une barre : inverser la polarité
// du canal (DEMO).
import type { MouseEvent } from 'react';
import { openContextMenu } from '@strata/ui';
import type { Service } from '../demo';
import { sim, useCanvas } from '../sim';
import { inverted, sessionOf, togglePolarity, type Group } from './demo-audio';
import { groupOf, listen, soloOf, useListen } from './listen';

const VU = { scale: '#8d93a5', tick: '#4a5063', track: '#1b1f2b', green: '#1fcf6e', amber: '#ffb020', red: '#ff4458', hold: '#f4f6fb', rms: 'rgba(8,10,16,0.55)', ref: 'rgba(159,176,255,0.55)' };
export const PITCH = 20;
export const SCALE_W = 30;
const NAMES_H = 26;
const BAR_H = 150;

export function Bargraphs({ svc, groups }: { svc: Service; groups: Group[] }) {
  const ls = useListen();
  const solo = soloOf(svc);
  const gsel = groupOf(svc);
  const n = groups.reduce((a, g) => a + g.names.length, 0);
  const names = groups.flatMap((g) => g.names);
  const w = SCALE_W + n * PITCH + 6;
  const ref = useCanvas((ctx, cw, ch, now) => {
    const s = sessionOf(svc);
    ctx.clearRect(0, 0, cw, ch);
    const y = (db: number) => NAMES_H + 6 + (Math.min(60, Math.max(0, db)) / 60) * BAR_H;
    ctx.font = '500 9.5px Inter, system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const d of [0, 6, 12, 20, 30, 40, 50, 60]) {
      ctx.fillStyle = VU.scale;
      ctx.fillText(String(d), SCALE_W - 9, y(d));
      ctx.fillStyle = VU.tick;
      ctx.fillRect(SCALE_W - 6, y(d) - 0.5, 4, 1);
    }
    const bw = PITCH - 7;
    for (let c = 0; c < n; c++) {
      const x = SCALE_W + c * PITCH + 2;
      ctx.save();
      ctx.translate(x + bw / 2, NAMES_H - 2);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'left';
      ctx.fillStyle = inverted(svc, c, now) ? VU.red : VU.scale;
      ctx.font = '500 9px Inter, system-ui, sans-serif';
      ctx.fillText(names[c], 0, 0);
      ctx.restore();
      ctx.fillStyle = VU.track;
      ctx.fillRect(x, y(0), bw, y(60) - y(0));
      const m = s.level(c, now);
      if (m.peak > -60) {
        const top = y(-m.peak);
        const seg = (a: number, b: number, col: string) => {
          if (b > a) {
            ctx.fillStyle = col;
            ctx.fillRect(x, a, bw, b - a);
          }
        };
        seg(Math.max(top, y(9)), y(60), VU.green);
        seg(Math.max(top, y(1)), y(9), VU.amber);
        seg(top, y(1), VU.red);
      }
      ctx.fillStyle = 'rgba(0,0,0,0.3)';
      for (let d = 3; d < 60; d += 3) ctx.fillRect(x, y(d) - 0.5, bw, 1);
      ctx.fillStyle = VU.ref;
      ctx.fillRect(x, y(18) - 0.5, bw, 1);
      if (m.rms > -60) {
        ctx.fillStyle = VU.rms;
        ctx.fillRect(x, y(-m.rms) - 1, bw, 2);
      }
      if (m.hold > -60) {
        ctx.fillStyle = VU.hold;
        ctx.fillRect(x, y(-m.hold) - 1, bw, 2);
      }
    }
  });
  const menu = (e: MouseEvent) => {
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const c = Math.floor((e.clientX - r.left - SCALE_W) / PITCH);
    if (c < 0 || c >= n) return;
    openContextMenu(e, [{ note: `${names[c]} · DEMO` }, { label: inverted(svc, c, sim.now()) ? 'Restore polarity' : 'Invert polarity', onClick: () => togglePolarity(svc, c, sim.now()) }]);
  };
  const toggleSolo = (c: number) => {
    const cur = soloOf(svc);
    listen.set({ solo: { ...ls.solo, [svc.id]: cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c].sort((a, b) => a - b) } });
  };
  return (
    <div className="au-bars">
      <div className="au-bars-head">{svc.name}</div>
      <div className="au-bars-body" style={{ width: w }}>
        <canvas ref={ref} className="au-bars-c" style={{ height: NAMES_H + BAR_H + 12 }} role="img" aria-label="Channel levels" onContextMenu={menu} />
        <div className="au-solo" style={{ paddingLeft: SCALE_W }}>
          {names.map((nm, c) => (
            <button key={c} type="button" className={solo.includes(c) ? 'on' : ''} aria-pressed={solo.includes(c)} title={`Solo ${nm} (${c + 1})`} onClick={() => toggleSolo(c)}>
              S
            </button>
          ))}
        </div>
        <div className="au-groups" style={{ paddingLeft: SCALE_W }}>
          {groups.map((g, gi) => (
            <button
              key={gi}
              type="button"
              className={gi === gsel ? 'on' : ''}
              style={{ width: g.names.length * PITCH }}
              aria-pressed={gi === gsel}
              title={`${g.first + 1}–${g.first + g.names.length}`}
              onClick={() => listen.set({ group: { ...ls.group, [svc.id]: gi } })}
            >
              <span>{g.name}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
