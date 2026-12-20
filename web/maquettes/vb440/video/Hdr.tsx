// HDR : la répartition des luminances de la trame source (en nits, axe PQ), le niveau de lumière
// de la trame (crête et moyenne de max(R, G, B), CTA-861.3) et leurs maxima depuis la remise à
// zéro (MaxCLL, MaxFALL), et la part de l'image dans chaque plage des fausses couleurs du
// moniteur (mêmes seuils et couleurs que F.Color, que l'interrupteur commande).
import { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Switch } from '@strata/ui';
import type { Gamut, Path, Service, Transfer } from '../demo';
import { TRANSFER_LABEL } from '../demo';
import type { View } from '../Monitor';
import { useCanvas, useNow } from '../sim';
import { grab, lutAt, nitsLut, nitsToPq, pqToNits, type Frame } from './frame';
import { SC } from './scope';

/** Les plages de F.Color (scene.ts) : bornes en nits, couleur. */
export const BANDS: { lo: number; hi: number; label: string; col: string }[] = [
  { lo: 0, hi: 0.5, label: '< 0.5', col: 'rgb(31,51,199)' },
  { lo: 0.5, hi: 203, label: '0.5 – 203', col: 'rgb(128,128,128)' },
  { lo: 203, hi: 400, label: '203 – 400', col: 'rgb(255,230,51)' },
  { lo: 400, hi: 1000, label: '400 – 1000', col: 'rgb(255,140,13)' },
  { lo: 1000, hi: Infinity, label: '> 1000', col: 'rgb(242,31,26)' },
];
const NBIN = 128;

interface Stats {
  hist: Float32Array;
  bands: number[];
  peak: number;
  avg: number;
}
function stats(f: Frame, tr: Transfer): Stats {
  const lut = nitsLut(tr);
  const hist = new Float32Array(NBIN);
  const bands = [0, 0, 0, 0, 0];
  let peak = 0;
  let sum = 0;
  const p = f.px;
  const n = p.length / 4;
  for (let i = 0; i < p.length; i += 4) {
    const r = lutAt(lut, p[i]);
    const g = lutAt(lut, p[i + 1]);
    const b = lutAt(lut, p[i + 2]);
    const m = Math.max(r, g, b);
    if (m > peak) peak = m;
    sum += m;
    const y = 0.2627 * r + 0.678 * g + 0.0593 * b;
    hist[Math.min(NBIN - 1, Math.floor(nitsToPq(y) * NBIN))]++;
    bands[y < 0.5 ? 0 : y > 1000 ? 4 : y > 400 ? 3 : y > 203 ? 2 : 1]++;
  }
  return { hist, bands: bands.map((c) => (100 * c) / n), peak, avg: sum / n };
}

const fmtN = (n: number | null) => (n === null ? '–' : n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
const TICKS = [0, 0.1, 1, 10, 100, 203, 400, 1000, 4000, 10000];

export function HdrView({ svc, path, transfer, gamut, view, setView }: { svc: Service; path: Path; transfer: Transfer; gamut: Gamut; view: View; setView: (v: View) => void }) {
  const now = useNow(160);
  const f = grab(svc, path, now, 768);
  const live = f && !f.cut ? f : null;
  const st = useMemo(() => (live ? stats(live, transfer) : null), [live, transfer]);
  const max = useRef(new Map<string, { cll: number; fall: number }>());
  const [, bump] = useState(0);
  const key = `${svc.id}|${transfer}`;
  useEffect(() => {
    if (!st) return;
    const m = max.current.get(key);
    if (!m || st.peak > m.cll || st.avg > m.fall) {
      max.current.set(key, { cll: Math.max(m?.cll ?? 0, st.peak), fall: Math.max(m?.fall ?? 0, st.avg) });
      bump((x) => x + 1);
    }
  }, [st, key]);
  const m = max.current.get(key) ?? null;
  const stRef = useRef(st);
  stRef.current = st;
  const ref = useCanvas((ctx, W, H) => {
    const s = stRef.current;
    const L = 48;
    const R = 18;
    const T = 18;
    const B = 30;
    const pw = W - L - R;
    const ph = H - T - B;
    ctx.fillStyle = SC.bg;
    ctx.fillRect(0, 0, W, H);
    const X = (nits: number) => L + nitsToPq(nits) * pw;
    ctx.font = `400 10.5px ${SC.font}`;
    ctx.lineWidth = 1;
    for (const t of TICKS) {
      const x = Math.round(X(t)) + 0.5;
      ctx.strokeStyle = t === 203 || t === 1000 ? SC.gridStrong : SC.grid;
      ctx.beginPath();
      ctx.moveTo(x, T);
      ctx.lineTo(x, T + ph);
      ctx.stroke();
      ctx.fillStyle = SC.label;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(t >= 1000 ? `${t / 1000}k` : String(t), x, T + ph + 8);
    }
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let k = 0; k <= 4; k++) {
      const y = Math.round(T + ph * (1 - k / 4)) + 0.5;
      ctx.strokeStyle = SC.grid;
      ctx.beginPath();
      ctx.moveTo(L, y);
      ctx.lineTo(L + pw, y);
      ctx.stroke();
    }
    ctx.save();
    ctx.translate(14, T + ph);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'left';
    ctx.fillStyle = SC.label;
    ctx.font = `500 9.5px ${SC.font}`;
    ctx.fillText('NITS', 0, 0);
    ctx.restore();
    if (!s) return;
    const total = s.hist.reduce((a, b) => a + b, 0) || 1;
    // Échelle racine : les petites populations restent visibles
    const top = Math.sqrt(Math.max(...s.hist) / total) || 1;
    const bw = pw / NBIN;
    for (let i = 0; i < NBIN; i++) {
      const c = s.hist[i];
      if (!c) continue;
      const nits = pqToNits((i + 0.5) / NBIN);
      const band = BANDS.find((b) => nits >= b.lo && nits < b.hi) ?? BANDS[4];
      const h = (Math.sqrt(c / total) / top) * ph;
      ctx.fillStyle = band.col;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(L + i * bw + 0.5, T + ph - h, Math.max(1, bw - 1), h);
    }
    ctx.globalAlpha = 1;
    // Crête et moyenne de la trame
    for (const [v, dash] of [
      [s.peak, false],
      [s.avg, true],
    ] as const) {
      const x = Math.round(X(v)) + 0.5;
      ctx.strokeStyle = SC.labelStrong;
      ctx.setLineDash(dash ? [4, 3] : []);
      ctx.beginPath();
      ctx.moveTo(x, T);
      ctx.lineTo(x, T + ph);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  });
  const hdr = transfer !== 'sdr';
  return (
    <>
      <div className="vbv-stage">
        <canvas ref={ref} className="vbv-cv" role="img" aria-label="Luminance histogram" />
        {!live && <div className="vbv-nosig">No signal</div>}
      </div>
      <div className="vbv-hdr">
        <div className="vb-meas vbv-hdr-meas">
          <div>
            <label>Transfer</label>
            <div className="v">
              {TRANSFER_LABEL[transfer]} <span className="dim">{gamut === '2020' ? 'Rec. 2020' : gamut === '709' ? 'Rec. 709' : 'Rec. 601'}</span>
            </div>
          </div>
          <div>
            <label>Frame peak</label>
            <div className="v">{fmtN(st ? st.peak : null)} nits</div>
          </div>
          <div>
            <label>Frame average</label>
            <div className="v">{fmtN(st ? st.avg : null)} nits</div>
          </div>
          <div className="vbv-hdr-max">
            <div>
              <label>MaxCLL</label>
              <div className="v">{fmtN(m ? m.cll : null)} nits</div>
            </div>
            <div>
              <label>MaxFALL</label>
              <div className="v">{fmtN(m ? m.fall : null)} nits</div>
            </div>
            <button
              type="button"
              className="st-icon-btn ghost"
              title="Reset MaxCLL / MaxFALL"
              aria-label="Reset MaxCLL / MaxFALL"
              onClick={() => {
                // On repart de la trame en cours
                if (st) max.current.set(key, { cll: st.peak, fall: st.avg });
                else max.current.delete(key);
                bump((x) => x + 1);
              }}
            >
              <RotateCcw size={15} />
            </button>
          </div>
        </div>
        <div className="vbv-bands">
          <table>
            <tbody>
              {BANDS.map((b, i) => (
                <tr key={b.label}>
                  <td>
                    <i style={{ background: b.col }} />
                  </td>
                  <td className="r">{b.label}</td>
                  <td className="n">{st ? `${st.bands[i].toFixed(1)} %` : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <Switch checked={view.fcolor && hdr} disabled={!hdr} onChange={(on) => setView({ ...view, fcolor: on })} label="F.Color" />
        </div>
      </div>
    </>
  );
}
