// L'autre vue de Probe : la mosaïque des sources suivies (l'historique d'une source est un onglet
// de la sonde), rangée par glisser-déposer. Ses réglages (seuils d'alarme, écoute) sont dans Strata Core.
import { getPref, setPref } from './prefs';
import { useMemo, useRef, useState } from 'react';
import { LayoutGrid, Maximize2, Volume2 } from 'lucide-react';
import { Badge, Dot, Empty, Flag, Segmented, Vu, openContextMenu, t, type MenuEntry } from '@strata/ui';
import { usePoll } from './poll';
import { Receiving, SrcLogo, enc, fmt, sgn, typeOf, useSound, type Overview } from './probe/parts';
import { causeText, durShort, gravityOf, ranked } from './probe/health';
import { useLive } from './probe/live';

export interface Settings {
  editors: string[];
  pinned: string[];
  /** Les sources suivies dont les alarmes ne vont pas au Core. */
  quiet: string[];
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

export function MosaicView({ keys, current, onSelect, onOpen, onMove, menu }: { keys: string[]; current: string; onSelect: (k: string) => void; onOpen: (k: string) => void; onMove?: (k: string, target: string) => void; menu?: (s: Overview['sources'][number]['source']) => MenuEntry[] }) {
  const over = usePoll<Overview>(keys.length ? `/api/analyze/overview?keys=${enc(keys.join(','))}` : null, 800);
  const [sound] = useSound();
  const [filter, setFilter] = useState<'all' | 'fault'>('all');
  const [cols, setCols] = useCols();
  const [dragged, setDragged] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  // Les défauts d'abord, puis les alertes (la plus longue d'abord), puis dans l'ordre des sources suivies.
  const rank = (x: Overview['sources'][number]) => ({ error: 0, warn: 1, ok: 2 })[gravityOf(x.alarms)];
  const longest = (x: Overview['sources'][number]) => ranked(x.alarms)[0]?.s ?? 0;
  const all = [...(over?.sources ?? [])].sort((a, b) => rank(a) - rank(b) || longest(b) - longest(a) || keys.indexOf(a.source.key) - keys.indexOf(b.source.key));
  const faulty = all.filter((x) => x.alarms.some((a) => a.level !== 'info'));
  const nErr = all.filter((x) => gravityOf(x.alarms) === 'error').length;
  const nWarn = all.filter((x) => gravityOf(x.alarms) === 'warn').length;
  const shown = filter === 'all' ? all : faulty;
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
        <Empty icon={LayoutGrid} text={t('No watched source')} />
      ) : !over ? (
        <p className="st-loading">{t('Loading…')}</p>
      ) : shown.length === 0 ? (
        <Empty icon={LayoutGrid} text={t('No source at fault')} />
      ) : (
        <div className="pb-mosaic" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
          {shown.map((x, i) => (
            <Tile
              key={x.source.key}
              x={x}
              live={i < LIVE_TILES || x.source.key === current}
              listening={x.source.key === current}
              sound={sound}
              onSelect={() => onSelect(x.source.key)}
              onOpen={() => onOpen(x.source.key)}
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

function Tile({ x, live, listening, sound, onSelect, onOpen, drag, onMenu }: { x: Overview['sources'][number]; live: boolean; listening: boolean; sound: { muted: boolean; volume: number }; onSelect: () => void; onOpen: () => void; drag?: TileDrag; onMenu?: (e: React.MouseEvent) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const hasVideo = !!x.source.video;
  const quiet = useMemo(() => ({ muted: true, volume: 0 }), []);
  // Chaque vignette vivante reçoit son image et son son : choisir une vignette ne fait que
  // rendre le son à celle-ci et le couper aux autres, sans rouvrir aucun flux.
  const url = (hasVideo && live) || listening ? `/api/analyze/live.mp4?source=${enc(x.source.key)}&w=480` : null;
  const lv = useLive(video, url, listening ? sound : quiet);
  const al = ranked(x.alarms);
  const g = gravityOf(al);
  const bad = g === 'error';
  const warn = g === 'warn';
  const alarm = al[0];
  return (
    // Un clic : la vignette choisie (c'est elle qu'on entend) ; double-clic ou le bouton : la sonde.
    <div
      role="button"
      tabIndex={0}
      aria-pressed={listening}
      className={`pb-tile ${g} ${listening ? 'on' : ''}${drag?.className ?? ''}`}
      draggable={drag?.draggable}
      onDragStart={drag?.onDragStart}
      onDragOver={drag?.onDragOver}
      onDrop={drag?.onDrop}
      onDragEnd={drag?.onDragEnd}
      onContextMenu={onMenu}
      onClick={onSelect}
      onDoubleClick={onOpen}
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
          <video ref={video} playsInline muted={!listening} className={hasVideo ? '' : 'pr-hidden'} />
          {!hasVideo && <span className="msg">{t('Sound only')}</span>}
          {x.settling || x.disconnected ? <Receiving off={x.disconnected} /> : hasVideo && lv.state !== 'playing' && <span className="msg">{live ? t('Connecting…') : t('Live picture off (too many tiles)')}</span>}
          {x.timecode && <span className="tc">{x.timecode}</span>}
          {alarm && (
            <Flag className="flag" tone={bad ? 'live' : 'warn'}>
              {`${causeText(alarm)} · ${durShort(alarm.s)}`}
              {al.length > 1 && <em>+{al.length - 1}</em>}
            </Flag>
          )}
          {listening && (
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
        {x.levels.length > 0 && (
          <Vu className="vu" size="compact" overlay levels={x.levels.slice(0, 16)} />
        )}
      </div>
      <footer>
        <Dot tone={bad ? 'bad' : warn ? 'warn' : 'ok'} />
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
