// Ancillary › Widgets (R24) : les instruments intégrables dans une page web. À gauche, l'aperçu de
// la page (vidéo avec timecode et zone de sécurité, niveaux audio, waveform calculée sur la même
// image) ; à droite, le code d'intégration, tenu à jour et copiable. Un widget par service.
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { Check, Copy, Plus, X } from 'lucide-react';
import { Switch, openContextMenu } from '@strata/ui';
import { SERVICES, serviceOf, type Service } from '../demo';
import { createScene } from '../scene';
import { T0, onFrame, tcOf, useCanvas } from '../sim';
import { sessionOf } from '../audio/demo-audio';

type Safe = 'off' | 'title' | 'action';
interface W {
  id: number;
  svc: string;
  video: boolean;
  timecode: boolean;
  safe: Safe;
  audio: boolean;
  scope: boolean;
}
let nextId = 1;
const mk = (svc: string): W => ({ id: nextId++, svc, video: true, timecode: true, safe: 'title', audio: true, scope: true });

const HOST = location.host || 'probe.local';
export function snippet(ws: W[], svcOf: (id: string) => Service = serviceOf, url = `http://${HOST}/probe/jsapi/jsapi.mjs`): string {
  const els: string[] = [];
  const blocks = ws.map((w) => {
    const s = svcOf(w.svc);
    const n = w.id;
    const parts: string[] = [`      serviceName: '${s.name}',`];
    const v = !!s.video;
    if (w.video && v) {
      els.push(`  <div id="video${n}" style="display: inline-block; width: 438px"></div>`);
      parts.push(`      video: {`, `        timecode: ${w.timecode},`, `        safeArea: '${w.safe === 'off' ? 'none' : w.safe}',`, `        element: document.getElementById('video${n}'),`, `      },`);
    }
    if (w.audio && s.audio) {
      els.unshift(`  <div id="audio${n}" style="float: right"></div>`);
      parts.push(`      audioMeter: {`, `        element: document.getElementById('audio${n}'),`, `      },`);
    }
    if (w.scope && v) {
      els.push(`  <div id="wave${n}" style="display: inline-block; width: 438px"></div>`);
      parts.push(`      scope: {`, `        element: document.getElementById('wave${n}'),`, `        type: 'waveform',`, `      },`);
    }
    return [`    new api.Widget({`, ...parts, `    });`].join('\n');
  });
  return [
    `<div style="width: 100%; height: 25%">`,
    ...els,
    `</div>`,
    ``,
    `<script type="module">`,
    `  import('${url}').then((api) => {`,
    blocks.join('\n\n'),
    `  });`,
    `</script>`,
  ].join('\n');
}

/** La vidéo d'un widget et sa waveform, tirées de la même image (lue avant la LUT d'affichage). */
function VideoAndScope({ svc, w }: { svc: Service; w: W }) {
  const gl = useRef<HTMLCanvasElement | null>(null);
  const tc = useRef<HTMLSpanElement | null>(null);
  const wave = useRef<Float32Array>(new Float32Array(128 * 101));
  const v = svc.video!;
  useEffect(() => {
    const el = gl.current;
    if (!el) return;
    let sc: ReturnType<typeof createScene> = null;
    try {
      sc = createScene(el);
    } catch (e) {
      console.warn(e);
    }
    if (!sc) return;
    const off = document.createElement('canvas');
    off.width = 128;
    off.height = 72;
    const octx = off.getContext('2d', { willReadFrequently: true })!;
    let last = 0;
    const stop = onFrame((t) => {
      const look = { scene: v.scene, transfer: v.transfer, gamut: v.gamut, lut: true, tmap: true, fcolor: false, zebra: false, tear: 0, tearY: 0.5 } as const;
      const sec = ((t - T0) / 1000) % 3600;
      if (Math.abs(t - last) > 100) {
        last = t;
        sc!.frame({ ...look, lut: false }, sec);
        octx.drawImage(el, 0, 0, 128, 72);
        const px = octx.getImageData(0, 0, 128, 72).data;
        const h = wave.current;
        h.fill(0);
        for (let y = 0; y < 72; y++)
          for (let x = 0; x < 128; x++) {
            const i = (y * 128 + x) * 4;
            const luma = (0.2627 * px[i] + 0.678 * px[i + 1] + 0.0593 * px[i + 2]) / 255;
            h[x * 101 + Math.round(luma * 100)] += 1;
          }
      }
      sc!.frame(look, sec);
      if (tc.current) tc.current.textContent = tcOf(t, v.fps);
    });
    return () => {
      stop();
      sc?.dispose();
    };
  }, [v]);
  const scope = useCanvas((ctx, cw, ch) => {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, cw, ch);
    const l = 26;
    const top = 6;
    const bot = ch - 8;
    const y = (p: number) => bot - (p / 100) * (bot - top);
    ctx.font = '400 9px Inter, system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const step = bot - top > 180 ? 10 : 20;
    for (let p = 0; p <= 100; p += 10) {
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      if (p % step === 0) ctx.fillText(String(p), l - 6, y(p));
      ctx.fillStyle = 'rgba(255,255,255,0.12)';
      ctx.fillRect(l, Math.round(y(p)), cw - l - 4, 1);
    }
    const h = wave.current;
    const bw = (cw - l - 4) / 128;
    for (let x = 0; x < 128; x++)
      for (let p = 0; p <= 100; p++) {
        const n = h[x * 101 + p];
        if (!n) continue;
        ctx.fillStyle = `rgba(60,220,110,${Math.min(1, 0.15 + n / 8)})`;
        ctx.fillRect(l + x * bw, y(p) - 1, Math.max(1, bw), 2);
      }
  });
  const inset = w.safe === 'title' ? '10%' : '5%';
  return (
    <>
      <div className="wg-video" hidden={!w.video}>
        <canvas ref={gl} className="wg-gl" />
        {w.safe !== 'off' && <i className="wg-safe" style={{ inset }} />}
        {w.timecode && <span ref={tc} className="wg-tc" />}
      </div>
      {w.scope && <canvas ref={scope} className="wg-scope" role="img" aria-label={`Waveform ${svc.name}`} />}
    </>
  );
}

function AudioMeter({ svc }: { svc: Service }) {
  const ref = useCanvas((ctx, cw, ch, now) => {
    const s = sessionOf(svc);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, cw, ch);
    const y = (db: number) => 6 + (Math.min(60, Math.max(0, db)) / 60) * (ch - 12);
    ctx.font = '400 8px Inter, system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    for (let d = 0; d <= 60; d += 5) ctx.fillText(String(d), 13, y(d));
    for (let c = 0; c < 2; c++) {
      const x = 17 + c * 7;
      ctx.fillStyle = '#1b1f2b';
      ctx.fillRect(x, y(0), 5, y(60) - y(0));
      const m = s.level(c, now);
      if (m.peak > -60) {
        ctx.fillStyle = '#1fcf6e';
        ctx.fillRect(x, y(-m.peak), 5, y(60) - y(-m.peak));
      }
      if (m.hold > -60) {
        ctx.fillStyle = '#f4f6fb';
        ctx.fillRect(x, y(-m.hold) - 1, 5, 2);
      }
    }
  });
  return <canvas ref={ref} className="wg-audio" role="img" aria-label={`Audio levels ${svc.name}`} />;
}

export function WidgetsView({ svc }: { svc: Service }) {
  // Une source réelle : elle seule (jamais les services DEMO).
  const list = svc.live ? [svc] : SERVICES;
  const svcOf = (id: string) => list.find((s) => s.id === id) ?? (svc.live ? svc : serviceOf(id));
  const [ws, setWs] = useState<W[]>(() => [mk(svc.id)]);
  const [copied, setCopied] = useState<'ok' | 'err' | null>(null);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  const code = snippet(ws, svcOf, svc.live?.widgets?.moduleUrl);
  const set = (id: number, p: Partial<W>) => setWs(ws.map((w) => (w.id === id ? { ...w, ...p } : w)));
  const pickSvc = (e: MouseEvent, w: W) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, list.map((s) => ({ label: s.name, side: s.id === w.svc ? '✓' : undefined, onClick: () => set(w.id, { svc: s.id }) })));
  };
  const safeMenu = (e: MouseEvent, w: W) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, (['title', 'action', 'off'] as Safe[]).map((s) => ({ label: s === 'off' ? 'None' : s === 'title' ? 'Title safe' : 'Action safe', side: s === w.safe ? '✓' : undefined, onClick: () => set(w.id, { safe: s }) })));
  };
  return (
    <div className="wg">
      <div className="wg-cfg">
        {ws.map((w) => {
          const s = svcOf(w.svc);
          return (
            <div key={w.id} className="wg-row">
              <button type="button" className="st-btn small" aria-haspopup="menu" onClick={(e) => pickSvc(e, w)}>
                {s.name}
              </button>
              <Switch checked={w.video && !!s.video} disabled={!s.video} onChange={(v) => set(w.id, { video: v })} label="Video" />
              <Switch checked={w.timecode} disabled={!s.video || !w.video} onChange={(v) => set(w.id, { timecode: v })} label="Timecode" />
              <button type="button" className="st-btn small ghost" aria-haspopup="menu" disabled={!s.video || !w.video} onClick={(e) => safeMenu(e, w)}>
                {w.safe === 'off' ? 'Safe area: none' : w.safe === 'title' ? 'Title safe' : 'Action safe'}
              </button>
              <Switch checked={w.audio && !!s.audio} disabled={!s.audio} onChange={(v) => set(w.id, { audio: v })} label="Audio meter" />
              <Switch checked={w.scope && !!s.video} disabled={!s.video} onChange={(v) => set(w.id, { scope: v })} label="Waveform" />
              <span className="wg-fill" />
              <button type="button" className="st-icon-btn ghost" title="Remove" aria-label={`Remove ${s.name}`} disabled={ws.length < 2} onClick={() => setWs(ws.filter((x) => x.id !== w.id))}>
                <X size={15} />
              </button>
            </div>
          );
        })}
        <button type="button" className="st-btn small ghost wg-add" disabled={ws.length >= 4} onClick={() => setWs([...ws, mk(list.find((s) => s.video && !ws.some((w) => w.svc === s.id))?.id ?? svc.id)])}>
          <Plus size={14} />
          Widget
        </button>
      </div>
      <div className="wg-main">
        <div className="wg-page" aria-label="Preview">
          <div className="wg-audios">{ws.map((w) => (w.audio && svcOf(w.svc).audio ? <AudioMeter key={w.id} svc={svcOf(w.svc)} /> : null))}</div>
          <div className="wg-tiles">
            {ws.map((w) => {
              const s = svcOf(w.svc);
              return s.video && (w.video || w.scope) ? (
                <div key={`${w.id}/${s.id}`} className="wg-tile">
                  <VideoAndScope svc={s} w={w} />
                </div>
              ) : null;
            })}
          </div>
        </div>
        <div className="wg-code">
          <button
            type="button"
            className="st-btn small wg-copy"
            onClick={() =>
              navigator.clipboard
                .writeText(code)
                .then(() => setCopied('ok'))
                .catch(() => setCopied('err'))
            }
          >
            {copied === 'ok' ? <Check size={14} /> : <Copy size={14} />}
            {copied === 'ok' ? 'Copied' : copied === 'err' ? 'Copy failed' : 'Copy'}
          </button>
          <pre aria-label="Embed code">{code}</pre>
        </div>
      </div>
    </div>
  );
}
