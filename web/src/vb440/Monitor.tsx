// Le moniteur (R07, R08, R12, R15) : le bandeau VIDEO / AUDIO / ANC. (50 / 25 / 25 %) avec les
// pastilles d'état et les menus HDR et Colourspace, l'image et la colonne des niveaux L / R
// (0 en haut, 60 en bas, crête tenue), les commandes posées sur l'image (T.Map, F.Color, LUT ou
// Zebra en SDR, CC et son menu, plein écran) et le timecode. Tailles en cqw : le moniteur garde
// ses proportions à toute largeur.
import { TcClock } from '../probe/tc';
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Check, Maximize2, Minimize2 } from 'lucide-react';
import { openContextMenu } from '@strata/ui';
import { GAMUT_LABEL, LUT_LABEL, TRANSFER_LABEL, essenceTone, meter, videoCut, videoTorn, type Gamut, type Path, type Service, type Transfer } from './demo';
import { createScene, type Look } from './scene';
import { ccDebugLines } from './video/demo-video';
import { ccOf, ccTime, useCcLive } from './cc-live';
import { ListenBar } from './audio/ListenBar';
import { T0, h32, onFrame, tcOf, useCanvas, useNow } from './sim';

export type Cc = 'off' | '608' | '708' | 'op47';
export interface View {
  /** null : Auto (la courbe annoncée par la source). */
  transfer: Transfer | null;
  gamut: Gamut | null;
  lut: boolean;
  tmap: boolean;
  fcolor: boolean;
  zebra: boolean;
  cc: Cc;
  ccDebug: boolean;
}
export const defaultView = (): View => ({ transfer: null, gamut: null, lut: true, tmap: true, fcolor: false, zebra: false, cc: '608', ccDebug: false });

export const CAPTIONS = [
  ['GOOD EVENING, AND WELCOME', 'TO THE LATE BULLETIN.'],
  ['OUR TOP STORY TONIGHT:', 'THE STORM REACHES THE COAST.'],
  ['CREWS HAVE BEEN WORKING', 'THROUGH THE NIGHT.'],
  ['>> WE ARE LIVE NOW', 'FROM THE HARBOUR.'],
  ['THE WIND IS EXPECTED', 'TO DROP BY MORNING.'],
  ['[ MUSIC ]'],
];

function Captions({ svc, mode, debug }: { svc: Service; mode: Cc; debug: boolean }) {
  const now = useNow(200);
  const k = Math.floor((now - T0) / 3500);
  const lines = svc.live ? (mode === 'off' ? [] : (svc.live.captions(now, mode) ?? [])) : CAPTIONS[k % CAPTIONS.length];
  const log = useCcLive(svc, debug ? (mode === 'off' ? '608' : mode) : null);
  if (mode === 'off' && !debug) return null;
  const shown = mode === '708' && !svc.live ? lines.map((l) => l.charAt(0) + l.slice(1).toLowerCase()) : lines;
  return (
    <>
      {mode !== 'off' && (
        <div className={`vb-cc ${mode}`}>
          {shown.map((l, i) => (
            <span key={i}>{l}</span>
          ))}
        </div>
      )}
      {debug && (!svc.live || log) && (
        <div className="vb-cc-debug" aria-hidden>
          <i className="grid" />
          <pre>{(log ? log.rows.slice(0, 4).map((r) => `${ccTime(r)}  ${r.bytes}  ${r.text}`) : ccDebugLines(svc, now)).join('\n')}</pre>
        </div>
      )}
    </>
  );
}

/** Les couleurs des vumètres Strata (toujours sombres, comme l'image). */
const VU = { scale: '#8d93a5', tick: '#4a5063', track: '#161925', green: '#1fcf6e', amber: '#ffb020', red: '#ff4458', hold: '#f4f6fb', ref: 'rgba(159,176,255,0.55)' };

/** Les vumètres L / R d'une source : son niveau et sa crête tenue, lus à chaque image. */
export function Meters({ read, layout }: { read: (ch: number, now: number) => { level: number; hold: number }; layout?: string }) {
  const ref = useCanvas((ctx, w, h, now) => {
    const u = w / 8.2;
    ctx.clearRect(0, 0, w, h);
    const y = (db: number) => 5.55 * u + db * 0.7125 * u;
    const barTop = 3.5 * u;
    const barBot = y(60) + 0.15 * u;
    const bx = [4.08 * u, 5.6 * u];
    const bw = 1.3 * u;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillStyle = VU.scale;
    ctx.font = `600 ${1.15 * u}px Inter, system-ui, sans-serif`;
    ['L', 'R'].forEach((l, i) => ctx.fillText(l, bx[i] + bw / 2, 2.4 * u));
    ctx.font = `400 ${1.75 * u}px Inter, system-ui, sans-serif`;
    ctx.textAlign = 'right';
    for (const d of [0, 6, 12, 20, 30, 40, 50, 60]) {
      ctx.fillStyle = VU.scale;
      ctx.fillText(String(d), 2.62 * u, y(d) + 0.1 * u);
      ctx.fillStyle = VU.tick;
      ctx.fillRect(3.02 * u, y(d) - 0.08 * u, 0.55 * u, 0.16 * u);
    }
    ctx.fillStyle = VU.tick;
    for (const d of [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 16, 25, 35, 45, 55]) ctx.fillRect(3.12 * u, y(d) - 0.07 * u, 0.36 * u, 0.14 * u);
    const seg = (x: number, a: number, b: number, c: string) => {
      if (b <= a) return;
      ctx.fillStyle = c;
      ctx.fillRect(x, a, bw, b - a);
    };
    for (let i = 0; i < 2; i++) {
      const x = bx[i];
      seg(x, barTop, barBot, VU.track);
      const m = read(i, now);
      if (Number.isFinite(m.level) && m.level > -60) {
        const top = y(Math.max(0, -m.level));
        seg(x, Math.max(top, y(9)), barBot, VU.green);
        seg(x, Math.max(top, y(1)), y(9), VU.amber);
        seg(x, top, y(1), VU.red);
      }
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      for (let d = 2; d < 60; d += 2) ctx.fillRect(x, y(d) - 0.06 * u, bw, 0.12 * u);
      ctx.fillStyle = VU.ref;
      ctx.fillRect(x, y(18) - 0.06 * u, bw, 0.12 * u);
      if (Number.isFinite(m.hold) && m.hold > -60) {
        ctx.fillStyle = VU.hold;
        ctx.fillRect(x, y(-m.hold) - 0.1 * u, bw, 0.2 * u);
      }
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = VU.scale;
    ctx.font = `400 ${1.6 * u}px Inter, system-ui, sans-serif`;
    ctx.fillText(layout ?? '–', (bx[0] + bx[1] + bw) / 2, 50.35 * u);
  });
  return <canvas ref={ref} className="vb-vu" role="img" aria-label="Audio levels" />;
}

function Tool({ name, state, on, disabled, onClick, title }: { name: string; state: string; on: boolean; disabled?: boolean; onClick: () => void; title: string }) {
  return (
    <button type="button" className={`vb-tool${on ? ' on' : ''}`} disabled={disabled} aria-pressed={on} title={title} onClick={onClick}>
      <b>{name}</b>
      <small>{state}</small>
    </button>
  );
}

/** Le timecode (ATC de l'ANC), réécrit à chaque image sans nouveau rendu. */
function Tc({ svc, path, fps }: { svc: Service; path: Path; fps: number }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const p = useRef({ svc, path });
  p.current = { svc, path };
  // Une source réelle : son timecode, avancé à sa cadence entre deux lectures.
  const clock = useRef(new TcClock());
  useEffect(
    () =>
      onFrame((t) => {
        const sv = p.current.svc;
        const s = videoCut(sv, p.current.path, t) ? '--:--:--:--' : sv.live ? (clock.current.text(sv.live.timecode(t), fps, performance.now()) ?? '--:--:--:--') : tcOf(t, fps);
        if (ref.current && ref.current.textContent !== s) ref.current.textContent = s;
      }),
    [fps],
  );
  return <span ref={ref} />;
}

const CC_LABEL: Record<Cc, string> = { off: 'Off', '608': 'CEA-608', '708': 'CEA-708', op47: 'Teletext' };

/** `picture` : l'image d'une source réelle (LIVE) à la place de la scène DEMO, `noSignal` : elle
 *  n'arrive pas ; `zebraOff` : le zébra n'est pas disponible (la raison). */
export function Monitor({ svc, path, view, setView, full, setFull, picture, noSignal, noSignalText, zebraOff }: { svc: Service; path: Path; view: View; setView: (v: View) => void; full: boolean; setFull: (v: boolean) => void; picture?: ReactNode; noSignal?: boolean; noSignalText?: string; zebraOff?: string }) {
  const now = useNow(250);
  const v = svc.video;
  const transfer = view.transfer ?? v?.transfer ?? 'sdr';
  const gamut = view.gamut ?? v?.gamut ?? '709';
  const hdr = transfer !== 'sdr';
  const cv = useRef<HTMLCanvasElement | null>(null);
  const look = useRef<Look>({ scene: 0, transfer, gamut, lut: true, tmap: true, fcolor: false, zebra: false, tear: 0, tearY: 0.5 });
  look.current = { ...look.current, scene: v ? v.scene : 0, transfer, gamut, lut: view.lut, tmap: view.tmap, fcolor: view.fcolor, zebra: view.zebra };
  const svcRef = useRef(svc);
  svcRef.current = svc;
  const pathRef = useRef(path);
  pathRef.current = path;
  useEffect(() => {
    const el = cv.current;
    if (!el || picture) return;
    let sc: ReturnType<typeof createScene> = null;
    try {
      sc = createScene(el);
    } catch (e) {
      console.warn(e);
    }
    if (!sc) return;
    const off = onFrame((t) => {
      const s = svcRef.current;
      const cut = videoCut(s, pathRef.current, t);
      const tear = videoTorn(s, pathRef.current, t);
      sc!.frame({ ...look.current, scene: cut ? 0 : look.current.scene, tear, tearY: 0.15 + 0.7 * h32(Math.floor(t / 1000), 77) }, ((t - T0) / 1000) % 3600);
    });
    return () => {
      off();
      sc?.dispose();
    };
  }, []);
  const [ccMenu, setCcMenu] = useState(false);
  useEffect(() => {
    if (!ccMenu && !full) return;
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (ccMenu) setCcMenu(false);
      else setFull(false);
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [ccMenu, full, setFull]);
  const set = (p: Partial<View>) => setView({ ...view, ...p });
  const tone = (e: 'video' | 'audio' | 'anc') => essenceTone(svc, e, path, now);
  const menu = (e: MouseEvent, items: { label: string; on: boolean; pick: () => void }[]) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget, preventDefault: () => e.preventDefault(), stopPropagation: () => e.stopPropagation() }, items.map((i) => ({ label: i.label, side: i.on ? '✓' : undefined, onClick: i.pick })));
  };
  const fmt = v ? v.label ?? `IP ${v.codec ? `${v.codec} ` : ''}${v.w === 3840 ? '2160' : v.h}${v.scan}${v.fps}` : '–';
  const ccAvail = (c: Cc) => c === 'off' || !!v?.cc.includes(c);
  const cut = v ? videoCut(svc, path, now) || !!noSignal : false;
  return (
    <section className={`vb-mon${full ? ' full' : ''}`} aria-label="Monitor">
      <div className="vb-mon-in">
        <header className="vb-mon-head">
          <div className="g">
            <b>VIDEO</b>
            <div className="val">
              <i className={`dot ${tone('video')}`} />
              <span>{fmt}</span>
              {v && (
                <>
                  <button type="button" className="box" title="Transfer" onClick={(e) => menu(e, [{ label: 'Auto', on: view.transfer === null, pick: () => set({ transfer: null }) }, ...(['sdr', 'hlg', 'pq', 'slog3'] as Transfer[]).map((x) => ({ label: TRANSFER_LABEL[x], on: view.transfer === x, pick: () => set({ transfer: x }) }))])}>
                    {TRANSFER_LABEL[transfer]}
                  </button>
                  <button type="button" className="box" title="Colourspace" onClick={(e) => menu(e, (['601', '709', '2020'] as Gamut[]).map((x) => ({ label: GAMUT_LABEL[x], on: gamut === x, pick: () => set({ gamut: x }) })))}>
                    {GAMUT_LABEL[gamut]}
                  </button>
                </>
              )}
            </div>
          </div>
          <div className="g">
            <b>AUDIO</b>
            <div className="val">
              <i className={`dot ${tone('audio')}`} />
              <span>{svc.audio ? (svc.audio.label ?? `IP ${svc.audio.ch}ch ${svc.audio.rate / 1000}kHz`) : svc.noAudio ? 'No audio essence' : '–'}</span>
            </div>
          </div>
          <div className="g">
            <b>ANC.</b>
            <div className="val">
              <i className={`dot ${tone('anc')}`} />
              <span>{svc.anc ? (svc.ancLabel ?? 'IP') : '–'}</span>
            </div>
          </div>
        </header>
        <div className="vb-mon-body">
          <div className="vb-pic">
            {picture ?? <canvas ref={cv} className="vb-pic-c" />}
            {v && cut && <div className="vb-nosig">{noSignalText ?? 'No signal'}</div>}
            {v && !cut && <Captions svc={svc} mode={ccOf(svc, view.cc)} debug={view.ccDebug} />}
            <div className="vb-tools">
              {v && hdr && (
                <>
                  <Tool name="T.Map" state={view.tmap ? 'ON' : 'OFF'} on={view.tmap} disabled={!view.lut} title="Tonal map" onClick={() => set({ tmap: !view.tmap })} />
                  <Tool name="F.Color" state={view.fcolor ? 'ON' : 'OFF'} on={view.fcolor} title="False colour" onClick={() => set({ fcolor: !view.fcolor })} />
                  <Tool name="LUT" state={view.lut ? LUT_LABEL[transfer] : 'OFF'} on={view.lut} title="Lookup table" onClick={() => set({ lut: !view.lut })} />
                </>
              )}
              {v && !hdr && <Tool name="Zebra" state={view.zebra && !zebraOff ? 'ON' : 'OFF'} on={view.zebra && !zebraOff} disabled={!!zebraOff} title={zebraOff ?? 'Zebra'} onClick={() => set({ zebra: !view.zebra })} />}
              {v && (
                <div className="vb-ccwrap">
                  <button type="button" className={`vb-tool cc${view.cc !== 'off' ? ' on' : ''}`} aria-pressed={view.cc !== 'off'} aria-haspopup="menu" aria-expanded={ccMenu} aria-label="Closed Captioning" title="Closed Captioning" onClick={() => setCcMenu(!ccMenu)}>
                    <b className="ccbox">CC</b>
                  </button>
                  {ccMenu && (
                    <div className="st-menu vb-ccmenu" role="menu">
                      <button type="button" role="menuitemcheckbox" aria-checked={view.ccDebug} className="st-menu-item" onClick={() => set({ ccDebug: !view.ccDebug })}>
                        Debug
                        {view.ccDebug && <Check size={14} className="st-menu-side" />}
                      </button>
                      <div className="st-menu-sep" />
                      {(['708', '608', 'op47', 'off'] as Cc[]).map((c) => (
                        <button
                          key={c}
                          type="button"
                          role="menuitemradio"
                          aria-checked={ccOf(svc, view.cc) === c}
                          disabled={!ccAvail(c)}
                          className="st-menu-item"
                          onClick={() => {
                            set({ cc: c });
                            setCcMenu(false);
                          }}
                        >
                          {CC_LABEL[c]}
                          {ccOf(svc, view.cc) === c && <Check size={14} className="st-menu-side" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <button type="button" className="vb-tool full" aria-pressed={full} title={full ? 'Restore' : 'Full screen'} onClick={() => setFull(!full)}>
                {full ? <Minimize2 strokeWidth={2.6} /> : <Maximize2 strokeWidth={2.6} />}
              </button>
            </div>
          </div>
          <Meters read={(i, at) => meter(svc, i, at)} layout={svc.audio?.layout} />
        </div>
        {v && (
          <div className="vb-tc">
            <Tc svc={svc} path={path} fps={v.fps} />
          </div>
        )}
        {svc.audio && <ListenBar svc={svc} />}
      </div>
    </section>
  );
}
