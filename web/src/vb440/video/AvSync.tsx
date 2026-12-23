// AV Sync (R14) : la mire de synchronisation du générateur, animée sur l'horloge simulée —
// barres, arc gradué d'une image (20 ms à 50 Hz) de AUDIO EARLY (gauche) à AUDIO LATE (droite),
// obturateur rouge qui passe au zéro (en haut) à chaque seconde, éclair du carré central et code
// barre de l'image — puis les écarts mesurés : marqueurs (éclair / bip) par paire de canaux et
// ANC, en ms et en images, et écart des horodatages RTP, pour chaque service. + : audio en retard.
import { useRef } from 'react';
import { SERVICES, videoCut, type Path, type Service } from '../demo';
import { T0, cssColor, tcOf, useCanvas, useNow } from '../sim';
import { avRows, hasMarkers } from './demo-video';

const GEN = SERVICES.find((s) => s.id === 'gen')!;
const FPS = GEN.video?.fps ?? 50;

/** La mire (2560 × 1440 unités, comme R14) dans le rectangle (x, y, w, h). */
function drawMire(ctx: CanvasRenderingContext2D, x0: number, y0: number, w: number, now: number, cut: boolean) {
  const u = w / 2560;
  ctx.save();
  ctx.translate(x0, y0);
  ctx.scale(u, u);
  const R = (x: number, y: number, ww: number, hh: number, c: string) => {
    ctx.fillStyle = c;
    ctx.fillRect(x, y, ww, hh);
  };
  if (cut) {
    R(0, 0, 2560, 1440, '#000');
    ctx.restore();
    return;
  }
  // Barres 75 %
  const bars = ['#bfbfbf', '#bfbf00', '#00bfbf', '#00bf00', '#bf00bf', '#bf0000', '#0000bf'];
  R(0, 0, 320, 827, '#666');
  R(2240, 0, 320, 827, '#666');
  bars.forEach((c, i) => R(320 + (1920 / 7) * i, 0, 1920 / 7 + 1, 827, c));
  R(0, 827, 320, 122, '#00ffff');
  R(320, 827, 1920, 122, '#bfbfbf');
  R(2240, 827, 320, 122, '#0000ff');
  R(0, 949, 320, 122, '#ffff00');
  const g = ctx.createLinearGradient(320, 0, 2240, 0);
  g.addColorStop(0, '#000');
  g.addColorStop(1, '#fff');
  R(320, 949, 1920, 122, g as unknown as string);
  R(2240, 949, 320, 122, '#ff0000');
  R(0, 1071, 320, 369, '#262626');
  R(320, 1071, 416, 369, '#000');
  R(736, 1071, 544, 369, '#fff');
  R(1280, 1071, 960, 369, '#000');
  R(1696, 1071, 84, 369, '#050505');
  R(1880, 1071, 84, 369, '#0d0d0d');
  R(2240, 1071, 320, 369, '#262626');

  // L'arc : de 270° (en bas) à 0° (à droite) en passant par la gauche et le haut ; zéro en haut.
  const cx = 980;
  const cy = 727;
  const rIn = 238;
  const rBand = 405;
  const rOut = 477;
  const A = (deg: number) => (-deg * Math.PI) / 180;
  const ring = (r0: number, r1: number, a0: number, a1: number) => {
    ctx.beginPath();
    ctx.arc(cx, cy, r1, A(a0), A(a1), false);
    ctx.arc(cx, cy, r0, A(a1), A(a0), true);
    ctx.closePath();
  };
  ring(rIn, rOut, 270, 0);
  ctx.fillStyle = '#000';
  ctx.fill();
  // L'obturateur : son bord avant passe au zéro (90°) au début de chaque seconde, une image = 7,2°
  const ms = (now - T0) % 1000;
  const phase = ms < 500 ? ms / 1000 : ms / 1000 - 1;
  const lead = 90 - 360 * phase;
  const tail = 95;
  if (lead > -1 && lead - 0 < 271 + tail) {
    const a0 = Math.min(270, lead + tail);
    const a1 = Math.max(0, lead);
    if (a0 > a1) {
      const cg = ctx.createConicGradient(A(a0), cx, cy);
      const span = (a0 - a1) / 360;
      cg.addColorStop(0, 'rgba(225,0,24,0)');
      cg.addColorStop(span * 0.55, 'rgba(150,0,16,0.75)');
      cg.addColorStop(span, 'rgba(225,0,24,1)');
      cg.addColorStop(Math.min(1, span + 0.0001), 'rgba(225,0,24,0)');
      ring(rIn, rOut, a0, a1);
      ctx.fillStyle = cg;
      ctx.fill();
    }
  }
  // Graduation : une image par trait, plus longue toutes les 5 images
  ctx.strokeStyle = '#fff';
  for (let k = -37; k <= 12; k++) {
    const a = 90 - k * 7.2;
    if (a > 270 || a < 0) continue;
    const big = k % 5 === 0;
    ctx.lineWidth = big ? 6 : 3;
    const r0 = big ? rBand - 4 : rBand + 14;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(A(a)) * r0, cy + Math.sin(A(a)) * r0);
    ctx.lineTo(cx + Math.cos(A(a)) * (rOut - 10), cy + Math.sin(A(a)) * (rOut - 10));
    ctx.stroke();
  }
  // Textes le long de l'arc, lus dans le sens horaire, le haut des lettres vers l'extérieur (R14)
  const along = (text: string, mid: number, r: number) => {
    ctx.save();
    ctx.font = '700 60px Inter, system-ui, sans-serif';
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const adv = Array.from(text).map((ch) => ((ctx.measureText(ch).width + 7) / r) * (180 / Math.PI));
    let a = mid + adv.reduce((x, y) => x + y, 0) / 2;
    Array.from(text).forEach((ch, i) => {
      const c = a - adv[i] / 2;
      a -= adv[i];
      ctx.save();
      ctx.translate(cx + Math.cos(A(c)) * r, cy + Math.sin(A(c)) * r);
      ctx.rotate(A(c) + Math.PI / 2);
      ctx.fillText(ch, 0, 0);
      ctx.restore();
    });
    ctx.restore();
  };
  along('AUDIO LATE', 43, 322);
  along('AUDIO EARLY', 215, 322);
  // Code barre de l'image, sous l'extrémité droite
  const frame = Math.floor(((now - T0) * FPS) / 1000);
  R(cx + rIn - 16, cy, rOut - rIn + 16, 40, '#000');
  for (let b = 0; b < 16; b++) {
    const on = (frame >> (15 - b)) & 1;
    R(cx + rIn + b * 14, cy + 6, on ? 9 : 4, 30, '#fff');
  }
  // Le carré central : éclair d'une image au début de chaque seconde
  const flash = ms < 1000 / FPS;
  ctx.fillStyle = flash ? '#fff' : '#666';
  ctx.beginPath();
  ctx.roundRect(878, 590, 258, 282, 26);
  ctx.fill();
  // Textes, format, timecode
  const box = (x: number, y: number, text: string, size: number) => {
    ctx.font = `700 ${size}px Inter, system-ui, sans-serif`;
    const tw = ctx.measureText(text).width;
    R(x, y, tw + 36, size * 1.3, '#000');
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + 18, y + size * 0.67);
  };
  box(1280, 792, GEN.name, 72);
  box(1280, 898, 'AV Sync', 72);
  ctx.fillStyle = 'rgba(40,40,40,0.92)';
  ctx.beginPath();
  ctx.roundRect(130, 1143, 400, 228, 14);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = '700 46px Inter, system-ui, sans-serif';
  ctx.fillText(`1080p${FPS} SDR`, 155, 1203);
  ctx.fillText('Time sync ST', 155, 1305);
  ctx.font = '600 30px Inter, system-ui, sans-serif';
  ctx.fillText('YCbCr 4:2:2 10-bit', 155, 1242);
  ctx.fillText('48 kHz 24 bits', 155, 1343);
  box(970, 1280, `${tcOf(now, FPS)} CET`, 70);
  ctx.restore();
}

const fmtMs = (v: number | null) => {
  if (v === null) return '–';
  const r = Math.round(v * 10) / 10;
  return `${r > 0 ? '+' : r < 0 ? '−' : ''}${Math.abs(r).toFixed(1)} ms`;
};
const fmtFr = (v: number | null, fps: number) => {
  if (v === null) return '–';
  const f = Math.round((v * fps) / 10) / 100;
  return `${f > 0 ? '+' : f < 0 ? '−' : ''}${Math.abs(f).toFixed(2)}`;
};

/** Les écarts d'une source réelle vus depuis l'ouverture (60 s) : avant, rien à tracer. */
class Seen {
  private of = '';
  private list: { t: number; v: number | null }[] = [];
  push(id: string, t: number, v: number | null) {
    if (id !== this.of) [this.of, this.list] = [id, []];
    const last = this.list.at(-1);
    if (last && t - last.t < 250) return;
    this.list.push({ t, v });
    while (this.list[0].t < t - 61_000) this.list.shift();
  }
  at(id: string, t: number): number | null {
    if (id !== this.of) return null;
    const x = this.list.find((e) => Math.abs(e.t - t) <= 300);
    return x ? x.v : null;
  }
}

export function AvSyncView({ svc, path }: { svc: Service; path: Path }) {
  const now = useNow(100);
  const svcRef = useRef(svc);
  svcRef.current = svc;
  const seen = useRef(new Seen());
  if (svc.live) seen.current.push(svc.id, now, svc.live.lipsync());
  const ref = useCanvas((ctx, W, H, t, el) => {
    ctx.fillStyle = cssColor(el, '--vb-media', '#000');
    ctx.fillRect(0, 0, W, H);
    const w = Math.min(W, (H * 16) / 9);
    const h = (w * 9) / 16;
    drawMire(ctx, (W - w) / 2, (H - h) / 2, w, t, videoCut(GEN, 'Auto', t));
  });
  // L'historique (60 s) du service affiché : marqueurs s'il y en a, sinon RTP
  const histRef = useCanvas((ctx, W, H, t, el) => {
    const s = svcRef.current;
    ctx.clearRect(0, 0, W, H);
    const line = cssColor(el, '--vb-line', '#262a3a');
    const t3 = cssColor(el, '--vb-text-3', '#8a90ad');
    const t1 = cssColor(el, '--vb-text', '#e6e8f2');
    const warn = cssColor(el, '--vb-warn', '#f5a524');
    const L = 8;
    const Rr = 92;
    const pw = W - L - Rr;
    const Y = (ms: number) => H / 2 - (ms / 60) * (H / 2 - 8);
    ctx.font = `400 10px Inter, system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (const v of [-40, 0, 40]) {
      ctx.strokeStyle = line;
      ctx.setLineDash(v ? [3, 3] : []);
      ctx.beginPath();
      ctx.moveTo(L, Math.round(Y(v)) + 0.5);
      ctx.lineTo(L + pw, Math.round(Y(v)) + 0.5);
      ctx.stroke();
      ctx.fillStyle = t3;
      ctx.fillText(`${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)} ms`, L + pw + 6, Y(v));
    }
    ctx.setLineDash([]);
    const rows0 = avRows(s, t, false);
    rows0.forEach((r, i) => {
      ctx.strokeStyle = !s.live && Math.abs((r.marker ?? r.rtp ?? 0) as number) >= 20 ? warn : t1;
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      let pen = false;
      for (let k = 0; k <= 120; k++) {
        const tt = t - (120 - k) * 500;
        const rr = s.live ? null : avRows(s, tt, videoCut(s, 'Auto', tt))[i];
        const v = rr ? (rr.marker ?? rr.rtp) : seen.current.at(s.id, tt);
        const x = L + (k / 120) * pw;
        if (v === null) {
          pen = false;
          continue;
        }
        const y = Y(Math.max(-60, Math.min(60, v)));
        if (!pen) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        pen = true;
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    });
  });
  // Une source réelle : elle seule (jamais les services DEMO).
  const list = svc.live ? [svc] : SERVICES.filter((s) => s.video && s.audio);
  return (
    <div className={`vbv-av${svc.live ? ' live' : ''}`}>
      {/* La mire est celle du générateur DEMO : jamais devant une source réelle. */}
      {!svc.live && (
        <div className="vbv-av-mire">
          <canvas ref={ref} className="vbv-cv" role="img" aria-label="AV sync test pattern" />
        </div>
      )}
      <div className="vbv-av-meas">
        <table>
          <thead>
            <tr>
              <th />
              <th>Markers</th>
              <th>Frames</th>
              <th>RTP</th>
            </tr>
          </thead>
          <tbody>
            {list.map((s) => {
              const cut = videoCut(s, s.id === svc.id ? path : 'Auto', now);
              return [
                <tr key={s.id} className={`svc${s.id === svc.id ? ' on' : ''}`}>
                  <td colSpan={4}>{s.name}</td>
                </tr>,
                ...avRows(s, now, cut).map((r) => {
                  const off = r.marker ?? r.rtp;
                  const beep = hasMarkers(s) && r.marker !== null && (((now - T0 - r.marker) % 1000) + 1000) % 1000 < 120;
                  return (
                    <tr key={`${s.id}-${r.name}`} className={!s.live && off !== null && Math.abs(off) >= 20 ? 'warn' : ''}>
                      <td className="g">
                        <i className={`beep${beep ? ' on' : ''}`} />
                        {r.name}
                      </td>
                      <td>{fmtMs(r.marker)}</td>
                      <td>{fmtFr(r.marker, s.video?.fps ?? 25)}</td>
                      <td>{fmtMs(r.rtp)}</td>
                    </tr>
                  );
                }),
              ];
            })}
          </tbody>
        </table>
        <canvas ref={histRef} className="vbv-av-hist" role="img" aria-label="AV offset history" />
      </div>
    </div>
  );
}
