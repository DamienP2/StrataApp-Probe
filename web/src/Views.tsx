// L'autre vue de Probe : la mosaïque de toutes les sources (l'historique d'une source est un onglet
// de la sonde), rangée par glisser-déposer. Ses réglages (seuils d'alarme, écoute) sont dans Strata Core.
import { getPref, setPref } from './prefs';
import { useEffect, useRef, useState } from 'react';
import { LayoutGrid, Maximize2, Volume2 } from 'lucide-react';
import { Badge, Dot, Empty, Flag, Segmented, openContextMenu, t, type MenuEntry } from '@strata/ui';
import { usePoll } from './poll';
import { Receiving, SrcLogo, enc, fmt, isIdle, sgn, typeOf, usePlayedLevels, type Overview, type Source, type SourceStates } from './probe/parts';
import { causeText, durShort, ranked, toneOf } from './probe/health';
import { useLive } from './probe/live';
import { useSound } from './probe/sound';
import { RunningTc, fpsOf } from './probe/tc';
import { listen, useListen } from './vb440/audio/listen';
import { Meters } from './vb440/Monitor';
import { layoutOf } from './vb440/live/model';
import { can } from './rights';

export interface Settings {
  pinned: string[];
  /** Les sources surveillées en continu, dont les alarmes vont au Core. */
  alarms: string[];
  silenceS: number;
  frozenS: number;
  blackS: number;
  lipsyncMs: number;
  loudness: 'r128' | 'a85';
  coreAlerts: boolean;
  dimDb: number;
}


/** Les mosaïques : 2, 3 ou 4 colonnes, gardé dans ce navigateur. */
function useCols(): [string, (v: string) => void] {
  const [c, setC] = useState(() => {
    try {
      return getPref('cols') || '4';
    } catch {
      return '4';
    }
  });
  const set = (v: string) => {
    setC(v);
    try {
      setPref('cols', v);
    } catch {
      /* rien */
    }
  };
  return [c, set];
}

/** Au-delà, les vignettes n'ont plus d'image animée (seulement les mesures). */
const LIVE_TILES = 16;

/** Les tuiles à l'écran (`data-key`) : les seules analysées. */
function useOnScreen(shown: string): [(el: HTMLDivElement | null) => void, Set<string>] {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [seen, setSeen] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!box) return;
    const now = new Set<string>();
    const io = new IntersectionObserver(
      (l) => {
        for (const e of l) now[e.isIntersecting ? 'add' : 'delete']((e.target as HTMLElement).dataset.key!);
        setSeen(new Set(now));
      },
      { root: box },
    );
    box.querySelectorAll('[data-key]').forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [box, shown]);
  return [setBox, seen];
}

export function MosaicView({ sources, states, current, dimDb, onSelect, onOpen, onMove, menu }: { sources: Source[]; states: SourceStates; current: string; dimDb: number; onSelect: (k: string) => void; onOpen: (k: string) => void; onMove?: (k: string, target: string) => void; menu?: (s: Overview['sources'][number]['source']) => MenuEntry[] }) {
  const keys = sources.map((s) => s.key);
  const keyList = keys.join();
  // Une source inactive reste une tuile grise : la choisir la réveille.
  const [woken, setWoken] = useState<string[]>([]);
  const [box, seen] = useOnScreen(keyList);
  const asleep = (k: string) => isIdle(states[k]) && !woken.includes(k);
  const wanted = keys.filter((k) => (seen.has(k) || k === current) && !asleep(k));
  const over = usePoll<Overview>(keys.length ? `/api/analyze/overview?keys=${enc(wanted.join(','))}` : null, 800);
  // L'écoute : celle de la sonde (casque, DIM). Un clic fait entendre la vignette, un second la coupe.
  const ls = useListen();
  const volume = ls.dim ? 10 ** (dimDb / 20) : 1;
  const before = useRef(false);
  const [filter, setFilter] = useState<'all' | 'fault'>('all');
  const [cols, setCols] = useCols();
  const [dragged, setDragged] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  // Les défauts d'abord, puis les alertes (la plus longue d'abord), puis dans l'ordre des sources suivies.
  const rank = (x: Overview['sources'][number]) => ({ error: 0, warn: 1, ok: 2 })[toneOf(x.health)];
  const longest = (x: Overview['sources'][number]) => ranked(x.alarms)[0]?.s ?? 0;
  const all = sources.map((source): Tiled => ({ picture: false, levels: [], alarms: [], watched: false, ...over?.sources.find((x) => x.source.key === source.key), source })).sort((a, b) => rank(a) - rank(b) || longest(b) - longest(a) || keys.indexOf(a.source.key) - keys.indexOf(b.source.key));
  const faulty = all.filter((x) => toneOf(x.health) !== 'ok');
  const nErr = all.filter((x) => x.health === 'error').length;
  const nWarn = all.filter((x) => x.health === 'warn').length;
  const shown = filter === 'all' ? all : faulty;
  const lively = shown.filter((x) => wanted.includes(x.source.key)).slice(0, LIVE_TILES);
  return (
    <div className="pb-mosaic-page">
      <div className="pb-mbar">
        <span className="pb-mcount">
          {t('{n} sources', { n: all.length })}
          {nErr > 0 && (
            <span className="pb-gpill error">
              <i />
              {t(nErr === 1 ? '{n} fault' : '{n} faults', { n: nErr })}
            </span>
          )}
          {nWarn > 0 && (
            <span className="pb-gpill warn">
              <i />
              {t(nWarn === 1 ? '{n} alert' : '{n} alerts', { n: nWarn })}
            </span>
          )}
        </span>
        <span className="st-spacer" />
        <Segmented
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: t('All') },
            { value: 'fault', label: t('At fault') },
          ]}
        />
        <Segmented
          value={cols}
          onChange={setCols}
          options={['2', '3', '4'].map((c) => ({ value: c, label: t('{n} columns', { n: c }) }))}
        />
      </div>
      {keys.length === 0 ? (
        <Empty icon={LayoutGrid} text={t('No source')} />
      ) : shown.length === 0 ? (
        <Empty icon={LayoutGrid} text={t('No source at fault')} />
      ) : (
        <div ref={box} className="pb-mosaic" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
          {shown.map((x) => (
            <Tile
              key={x.source.key}
              x={x}
              state={states[x.source.key]}
              asleep={asleep(x.source.key)}
              live={lively.includes(x)}
              listening={x.source.key === current && !asleep(x.source.key)}
              heard={ls.on}
              volume={volume}
              onSelect={() => {
                before.current = ls.on;
                listen.set({ on: !(ls.on && x.source.key === current) });
                setWoken((l) => [...l.filter((k) => k !== x.source.key), x.source.key]);
                onSelect(x.source.key);
              }}
              onOpen={(twice) => {
                // Un double-clic garde l'écoute d'avant son premier clic.
                if (twice) listen.set({ on: before.current });
                onOpen(x.source.key);
              }}
              drag={
                onMove && {
                  draggable: true,
                  className: `${dragged === x.source.key ? ' drag' : ''}${target === x.source.key && dragged && dragged !== x.source.key ? ' over' : ''}`,
                  onDragStart: (e) => {
                    setDragged(x.source.key);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', x.source.key);
                  },
                  onDragOver: (e) => {
                    if (!dragged) return;
                    e.preventDefault();
                    setTarget(x.source.key);
                  },
                  onDrop: (e) => {
                    e.preventDefault();
                    if (dragged) onMove(dragged, x.source.key);
                    setDragged(null);
                    setTarget(null);
                  },
                  onDragEnd: () => {
                    setDragged(null);
                    setTarget(null);
                  },
                }
              }
              onMenu={menu && ((e) => openContextMenu(e, menu(x.source)))}
            />
          ))}
        </div>
      )}
    </div>
  );
}

interface TileDrag {
  draggable: boolean;
  className: string;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onDragEnd: () => void;
}

type Tiled = Overview['sources'][number];

function Tile({ x, state, asleep, live, listening, heard, volume, onSelect, onOpen, drag, onMenu }: { x: Tiled; state?: string; asleep: boolean; live: boolean; listening: boolean; heard: boolean; volume: number; onSelect: () => void; onOpen: (twice?: boolean) => void; drag?: TileDrag; onMenu?: (e: React.MouseEvent) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const hasVideo = !!x.source.video;
  const on = listening && heard;
  // Chaque vignette vivante reçoit son image et son son : choisir une vignette ne fait que
  // rendre le son à celle-ci et le couper aux autres, sans rouvrir aucun flux.
  const url = hasVideo && (live || listening) ? `/api/analyze/live.ws?source=${enc(x.source.key)}&w=480&levels=1` : null;
  const media = useLive(video, url, { muted: !on, volume });
  const sound = useSound(!hasVideo && listening && can('probe.listen') ? `/api/analyze/sound.ws?source=${enc(x.source.key)}` : null, { muted: !on, volume });
  const lv = hasVideo ? media : sound;
  // Les vumètres : le son que joue la vignette ; sans image en direct, la dernière mesure.
  const played = usePlayedLevels(hasVideo ? video : sound.player, lv.levels, lv.state === 'playing');
  const holds = useRef<{ v: number; at: number }[]>([]);
  const level = (ch: number, now: number) => {
    const v = played()?.[ch]?.peak ?? x.levels[ch] ?? -Infinity;
    const h = holds.current[ch];
    if (!h || v >= h.v || now - h.at > 2000 || now < h.at) holds.current[ch] = { v, at: now };
    return { level: v, hold: holds.current[ch].v };
  };
  const al = ranked(x.alarms);
  const g = toneOf(x.health);
  const bad = g === 'error';
  const warn = g === 'warn';
  const alarm = al[0];
  return (
    // Un clic : la vignette choisie (c'est elle qu'on entend) ; double-clic ou le bouton : la sonde.
    <div
      role="button"
      tabIndex={0}
      data-key={x.source.key}
      data-state={state}
      aria-pressed={on}
      className={`pb-tile ${g} ${isIdle(state) ? 'idle ' : ''}${listening ? 'on' : ''}${drag?.className ?? ''}`}
      draggable={drag?.draggable}
      onDragStart={drag?.onDragStart}
      onDragOver={drag?.onDragOver}
      onDrop={drag?.onDrop}
      onDragEnd={drag?.onDragEnd}
      onContextMenu={onMenu}
      onClick={(e) => e.detail < 2 && onSelect()}
      onDoubleClick={() => onOpen(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpen();
        else if (e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      title={t('Click: listen to it · double-click: open it in the probe')}
      aria-label={`${x.source.label}${alarm ? `, ${t('at fault')}` : ''}`}
    >
      <div className="img st-dark">
        <div className="pic">
          <video ref={video} playsInline className={hasVideo ? '' : 'pr-hidden'} />
          {!hasVideo && <span className="msg">{t('Sound only')}</span>}
          {asleep || state === 'off' ? <span className="msg">{t(state === 'off' ? 'Cut' : 'Standby')}</span> : x.settling || x.disconnected ? <Receiving off={x.disconnected} /> : hasVideo && lv.state !== 'playing' && <span className="msg">{live ? t('Connecting…') : t('Live picture off (too many tiles)')}</span>}
          {x.timecode && <RunningTc className="tc" value={x.timecode} fps={fpsOf(x.format)} />}
          {alarm && (
            <Flag className="flag" tone={bad ? 'live' : 'warn'}>
              {`${causeText(alarm)} · ${durShort(alarm.s)}`}
              {al.length > 1 && <em>+{al.length - 1}</em>}
            </Flag>
          )}
          {on && (
            <span className="ear" title={t('Listened')}>
              <Volume2 size={12} />
            </span>
          )}
          <button
            type="button"
            className="open"
            title={t('Open it in the probe')}
            aria-label={t('Open it in the probe')}
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
          >
            <Maximize2 size={13} />
          </button>
        </div>
        <Meters read={level} layout={x.levels.length ? layoutOf(x.levels.length) : undefined} />
      </div>
      <footer>
        {isIdle(state) || !x.health || x.health === 'idle' ? <i className="dot none" /> : <Dot tone={bad ? 'bad' : warn ? 'warn' : 'ok'} />}
        <SrcLogo s={x.source} size={16} />
        {/* Une source d'appli : « <appli> · <flux> », l'appli tient lieu de type. */}
        <b>{x.source.label}</b>
        <span className="m">
          {x.lipsync != null && (
            <span title={t('Lip sync')}>
              <b>{sgn(x.lipsync)}</b> ms
            </span>
          )}
          <span title={t('Integrated loudness')}>
            <b>{fmt(x.integrated)}</b> LUFS
          </span>
        </span>
        {x.source.way !== 'app' && <Badge>{typeOf(x.source)}</Badge>}
      </footer>
    </div>
  );
}


/** Les choix d'un réglage, avec sa valeur actuelle si elle n'y est pas. */
