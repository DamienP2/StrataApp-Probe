// Canvas (R16) : la multivue. Des dispositions (onglets en haut à gauche), View ou Edit (en haut
// à droite). Chaque case est un instrument (Preview, Waveform, Vectorscope, Diamond, CIE, Audio)
// avec sa propre source : changer la source d'une case audio ne touche pas à la caméra. En Edit :
// changer l'instrument ou la source, dupliquer, retirer, ajouter, glisser une case sur une autre
// pour les échanger, tirer le coin pour redimensionner. Les dispositions sont gardées dans ce
// navigateur (préférence de l'opérateur) ; la flèche ronde rend celle d'origine.
import { useEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { Copy, Plus, RotateCcw, X } from 'lucide-react';
import { Dropdown, Segmented, Vu } from '@strata/ui';
import { meter, videoCut, videoTorn, type Service } from '../demo';
import { createScene } from '../scene';
import { T0, h32, onFrame, useNow } from '../sim';
import { CieCanvas } from './Cie';
import { DiamondCanvas } from './Diamond';
import { VectorCanvas } from './Vectorscope';
import { WaveformCanvas, type WfMode } from './Waveform';

type Kind = 'preview' | 'waveform' | 'vectorscope' | 'diamond' | 'cie' | 'audio';
const KINDS: [Kind, string][] = [
  ['preview', 'Preview'],
  ['waveform', 'Waveform'],
  ['vectorscope', 'Vectorscope'],
  ['diamond', 'Diamond'],
  ['cie', 'CIE'],
  ['audio', 'Audio'],
];
interface Tile {
  id: string;
  kind: Kind;
  svc: string;
  x: number;
  y: number;
  w: number;
  h: number;
  mode?: WfMode;
}
interface Layout {
  id: string;
  name: string;
  cols: number;
  rows: number;
  tiles: Tile[];
}

let seq = 0;
const T = (kind: Kind, svc: string, x: number, y: number, w: number, h: number, mode?: WfMode): Tile => ({ id: `t${++seq}`, kind, svc, x, y, w, h, mode });

function presets(): Layout[] {
  const cams = ['mcr', 'xs', 'gen'].flatMap((s, i) => {
    const x = i * 6;
    return [T('preview', s, x, 0, 4, 3), T('vectorscope', s, x + 4, 0, 2, 3), T('waveform', s, x, 3, 6, 5), T('cie', s, x, 8, 3, 4), T('diamond', s, x + 3, 8, 3, 4), T('audio', s, x, 12, 2, 3), T('waveform', s, x + 2, 12, 4, 3, 'rgb')];
  });
  return [
    { id: 'cams', name: '3 cameras', cols: 21, rows: 15, tiles: [...cams, T('audio', 'st4', 18, 0, 3, 9), T('audio', 'gen', 18, 9, 3, 6)] },
    { id: 'quad', name: '2 × 2', cols: 2, rows: 2, tiles: [T('preview', 'mcr', 0, 0, 1, 1), T('waveform', 'mcr', 1, 0, 1, 1), T('vectorscope', 'mcr', 0, 1, 1, 1), T('cie', 'mcr', 1, 1, 1, 1)] },
    { id: 'one3', name: '1 + 3', cols: 3, rows: 3, tiles: [T('preview', 'xs', 0, 0, 2, 2), T('vectorscope', 'xs', 2, 0, 1, 1), T('cie', 'xs', 2, 1, 1, 1), T('waveform', 'xs', 0, 2, 2, 1), T('diamond', 'xs', 2, 2, 1, 1)] },
  ];
}

const KEY = 'vb440.canvas';
function load(): { layouts: Layout[]; cur: string } {
  const p = presets();
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const s = JSON.parse(raw) as { layouts: Layout[]; cur: string };
      if (Array.isArray(s.layouts) && s.layouts.length === p.length) {
        for (const l of s.layouts) for (const t of l.tiles) seq = Math.max(seq, Number(t.id.slice(1)) || 0);
        return s;
      }
    }
  } catch {
    /* préférences indisponibles : dispositions d'origine */
  }
  return { layouts: p, cur: p[0].id };
}
function save(s: { layouts: Layout[]; cur: string }) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* rien */
  }
}

/** L'image d'une source, en WebGL, avec la LUT et le tone mapping du flux (comme le moniteur). */
function Preview({ svc }: { svc: Service }) {
  const cv = useRef<HTMLCanvasElement | null>(null);
  const sref = useRef(svc);
  sref.current = svc;
  useEffect(() => {
    const el = cv.current;
    if (!el) return;
    let sc: ReturnType<typeof createScene> = null;
    try {
      sc = createScene(el);
    } catch (e) {
      console.warn(e);
    }
    if (!sc) return;
    const off = onFrame((t) => {
      const s = sref.current;
      const v = s.video;
      if (!v) return;
      const cut = videoCut(s, 'Auto', t);
      sc!.frame({ scene: cut ? 0 : v.scene, transfer: v.transfer, gamut: v.gamut, lut: true, tmap: true, fcolor: false, zebra: false, tear: videoTorn(s, 'Auto', t), tearY: 0.15 + 0.7 * h32(Math.floor(t / 1000), 77) }, ((t - T0) / 1000) % 3600);
    });
    return () => {
      off();
      sc?.dispose();
    };
  }, []);
  return <canvas ref={cv} className="vbv-pv" role="img" aria-label={`Preview ${svc.name}`} />;
}

function Audio({ svc }: { svc: Service }) {
  const now = useNow(50);
  const a = svc.audio;
  if (!a) return <div className="vbv-tile-none">–</div>;
  const levels = Array.from({ length: a.ch }, (_, i) => meter(svc, i, now).level);
  return <Vu levels={levels} size="full" names label={svc.name} className="vbv-vu" />;
}

function Body({ t, svc }: { t: Tile; svc: Service }) {
  const v = svc.video;
  if (t.kind === 'audio') return <Audio svc={svc} />;
  if (!v) return <div className="vbv-tile-none">–</div>;
  const g = v.gamut;
  if (t.kind === 'preview') return <Preview key={svc.id} svc={svc} />;
  if (t.kind === 'waveform') return <WaveformCanvas svc={svc} path="Auto" compact res={384} o={{ scale: 'ire', mode: t.mode ?? 'y', gamut: g, transfer: v.transfer, gain: 1.2, line: null }} />;
  if (t.kind === 'vectorscope') return <VectorCanvas svc={svc} path="Auto" compact res={384} o={{ gamut: g, graticule: true, zoom: 1, cx: 0, cy: 0, gain: 1.4 }} />;
  if (t.kind === 'diamond') return <DiamondCanvas svc={svc} path="Auto" compact res={384} o={{ graticule: true, gain: 1.4 }} />;
  return <CieCanvas svc={svc} path="Auto" compact res={384} o={{ gamut: g, transfer: v.transfer, graticule: true, gain: 1.4 }} />;
}

export function CanvasView({ svc, services }: { svc: Service; services: Service[] }) {
  // LIVE : les dispositions sont gardées par Probe, au nom de l'utilisateur.
  const store = svc.live?.canvas ?? null;
  const [st, setSt] = useState(() => {
    if (!store) return load();
    const p = presets().map((l) => ({ ...l, tiles: l.tiles.map((t) => ({ ...t, svc: svc.id })) }));
    return { layouts: p, cur: p[0].id };
  });
  useEffect(() => {
    if (!store) return;
    let on = true;
    store
      .load()
      .then((v) => {
        const ls = v.layouts as Layout[] | null;
        if (!on || !ls?.length) return;
        for (const l of ls) for (const t of l.tiles) seq = Math.max(seq, Number(t.id.slice(1)) || 0);
        setSt({ layouts: ls, cur: ls.some((l) => l.id === v.active) ? (v.active as string) : ls[0].id });
      })
      .catch(() => undefined);
    return () => void (on = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [svc.id]);
  const keep = (n: { layouts: Layout[]; cur: string }) => (store ? void store.save(n.layouts, n.cur).catch(() => undefined) : save(n));
  const [edit, setEdit] = useState(false);
  const [drag, setDrag] = useState<string | null>(null);
  const grid = useRef<HTMLDivElement | null>(null);
  const lay = st.layouts.find((l) => l.id === st.cur) ?? st.layouts[0];
  const put = (l: Layout) => {
    const n = { ...st, layouts: st.layouts.map((x) => (x.id === l.id ? l : x)) };
    setSt(n);
    keep(n);
  };
  const setTile = (id: string, p: Partial<Tile>) => put({ ...lay, tiles: lay.tiles.map((t) => (t.id === id ? { ...t, ...p } : t)) });
  const svcOf = (id: string) => services.find((s) => s.id === id) ?? services[0];
  const free = (w: number, h: number): [number, number] | null => {
    for (let y = 0; y + h <= lay.rows; y++)
      for (let x = 0; x + w <= lay.cols; x++) if (!lay.tiles.some((t) => x < t.x + t.w && t.x < x + w && y < t.y + t.h && t.y < y + h)) return [x, y];
    return null;
  };
  const add = (base?: Tile) => {
    const w = base?.w ?? Math.max(1, Math.round(lay.cols / 4));
    const h = base?.h ?? Math.max(1, Math.round(lay.rows / 4));
    const at = free(w, h) ?? free(1, 1);
    const tile = at ? T(base?.kind ?? 'waveform', base?.svc ?? svc.id, at[0], at[1], at === free(w, h) ? w : 1, at === free(w, h) ? h : 1, base?.mode) : T(base?.kind ?? 'waveform', base?.svc ?? svc.id, 0, lay.rows, w, h, base?.mode);
    put({ ...lay, rows: Math.max(lay.rows, tile.y + tile.h), tiles: [...lay.tiles, tile] });
  };
  const swap = (a: string, b: string) => {
    const A = lay.tiles.find((t) => t.id === a);
    const B = lay.tiles.find((t) => t.id === b);
    if (!A || !B || a === b) return;
    put({ ...lay, tiles: lay.tiles.map((t) => (t.id === a ? { ...t, x: B.x, y: B.y, w: B.w, h: B.h } : t.id === b ? { ...t, x: A.x, y: A.y, w: A.w, h: A.h } : t)) });
  };
  const resize = (t: Tile, e: RPointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const g = grid.current;
    if (!g) return;
    const r = g.getBoundingClientRect();
    const cw = r.width / lay.cols;
    const ch = r.height / lay.rows;
    const move = (ev: PointerEvent) => {
      const w = Math.max(1, Math.min(lay.cols - t.x, Math.round((ev.clientX - r.left) / cw - t.x)));
      const h = Math.max(1, Math.min(lay.rows - t.y, Math.round((ev.clientY - r.top) / ch - t.y)));
      if (w !== cur.w || h !== cur.h) {
        cur = { w, h };
        setTile(t.id, cur);
      }
    };
    let cur = { w: t.w, h: t.h };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  return (
    <div className={`vbv-canvas${edit ? ' edit' : ''}`}>
      <div className="vbv-canvas-bar">
        <Segmented<string>
          className="vbv-seg"
          value={lay.id}
          onChange={(id) => {
            const n = { ...st, cur: id };
            setSt(n);
            keep(n);
          }}
          options={st.layouts.map((l) => ({ value: l.id, label: l.name }))}
        />
        <span className="sp" />
        {edit && (
          <>
            <button type="button" className="st-icon-btn ghost" title="Add" aria-label="Add" onClick={() => add()}>
              <Plus size={16} />
            </button>
            <button
              type="button"
              className="st-icon-btn ghost"
              title="Restore"
              aria-label="Restore"
              onClick={() => {
                const p = presets().find((x) => x.id === lay.id);
                if (p) put(p);
              }}
            >
              <RotateCcw size={15} />
            </button>
          </>
        )}
        <Segmented<'view' | 'edit'>
          className="vbv-seg"
          value={edit ? 'edit' : 'view'}
          onChange={(m) => setEdit(m === 'edit')}
          options={[
            { value: 'edit', label: 'Edit' },
            { value: 'view', label: 'View' },
          ]}
        />
      </div>
      <div ref={grid} className="vbv-grid" style={{ gridTemplateColumns: `repeat(${lay.cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${lay.rows}, minmax(0, 1fr))` }}>
        {lay.tiles.map((t) => {
          const s = svcOf(t.svc);
          return (
            <div
              key={t.id}
              className={`vbv-tile k-${t.kind}${drag === t.id ? ' drag' : ''}`}
              style={{ gridColumn: `${t.x + 1} / span ${t.w}`, gridRow: `${t.y + 1} / span ${t.h}` }}
              draggable={edit}
              onDragStart={(e) => {
                setDrag(t.id);
                e.dataTransfer.setData('text/plain', t.id);
              }}
              onDragEnd={() => setDrag(null)}
              onDragOver={(e) => edit && e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                swap(e.dataTransfer.getData('text/plain'), t.id);
                setDrag(null);
              }}
              data-tile={t.kind}
            >
              <div className="vbv-tile-in">
                <Body t={t} svc={s} />
              </div>
              {!edit && (t.kind === 'preview' || t.kind === 'audio') && <span className="vbv-tile-name">{s.name}</span>}
              {edit && (
                <div className="vbv-tile-tools">
                  <Dropdown<Kind> value={t.kind} onChange={(k) => setTile(t.id, { kind: k })} options={KINDS.map(([value, label]) => ({ value, label }))} title="Instrument" />
                  <Dropdown<string> value={t.svc} onChange={(v) => setTile(t.id, { svc: v })} options={services.map((x) => ({ value: x.id, label: x.name, disabled: t.kind === 'audio' ? !x.audio : !x.video }))} title="Source" />
                  <button type="button" className="st-icon-btn ghost" title="Duplicate" aria-label="Duplicate" onClick={() => add(t)}>
                    <Copy size={14} />
                  </button>
                  <button type="button" className="st-icon-btn ghost" title="Remove" aria-label="Remove" onClick={() => put({ ...lay, tiles: lay.tiles.filter((x) => x.id !== t.id) })}>
                    <X size={15} />
                  </button>
                </div>
              )}
              {edit && <span className="vbv-tile-size" title="Resize" onPointerDown={(e) => resize(t, e)} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}
