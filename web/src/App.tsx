// La coquille de Probe : barre du haut (Strata Probe, la source, l'heure), rail des vues (sonde,
// mosaïque, générateur, réglages) et barre des sources suivies.
import { getPref, setPref, setPrefUser } from './prefs';
import { useEffect, useState } from 'react';
import { ArrowUpRight, Bell, BellOff, LayoutGrid, Monitor, Moon, Plus, Sun, Trash2, Wrench } from 'lucide-react';
import { TopBar, UserMenu, openContextMenu, setLang, setTheme, t, useLang, type MenuEntry, type ThemePref } from '@strata/ui';
import { api } from './api';
import { usePoll } from './poll';
import type { Me } from './ProbeView';
import { DemoInstrument } from './vb440/DemoInstrument';
import { LiveInstrument, NoSource } from './vb440/live/LiveInstrument';
import { Provenance } from './vb440/live/Provenance';
import { usePlayer, useMode } from './vb440/live/feed';
import { setLiveTimeZone } from './vb440/live/parts';
import { ServerClock } from './clock';
import { MosaicView, type Settings } from './Views';
import { SrcLogo, enc, kindIcon, nameOf, senderOf, sourceGroups, typeOf, type Overview, type Source } from './probe/parts';
import { gravityOf } from './probe/health';

export type View = 'probe' | 'mosaic';

const RAIL: [View, typeof Monitor, string][] = [
  ['probe', Monitor, 'Probe'],
  ['mosaic', LayoutGrid, 'Mosaic'],
];

/** Ce qu'on montre à côté du nom d'une source : l'appli qui l'écrit (avant le nom du flux),
 *  l'émetteur ST 2110, son type. */
const badgeOf = (s: Source) => (s.way === 'app' ? typeOf(s) : (senderOf(s) ?? (s.kind === '2110' ? '2110' : s.kind === 'pattern' ? t('Test pattern') : s.kind.toUpperCase())));

function themeNow(): 'light' | 'dark' {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

/** Probe, une fois l'utilisateur connu (ce qu'il avait laissé est gardé à son nom). */
export function App() {
  const me = usePoll<Me>('/api/me', 30000);
  if (!me) return null;
  setPrefUser(me.user.name || me.user.id);
  setLiveTimeZone(me.timezone);
  return <Main me={me} />;
}

function Main({ me }: { me: Me }) {
  useLang();
  const mode = useMode();
  const player = usePlayer();
  const list = usePoll<{ sources: Source[]; mxl: boolean; watched: string[]; pinned?: string[]; quiet?: string[] }>('/api/sources', 5000);
  const settings = usePoll<Settings>('/api/settings', 10000);
  const [view, setView] = useState<View>(() => {
    const h = location.hash.slice(1) || getPref('view') || '';
    return (['probe', 'mosaic'].includes(h) ? h : 'probe') as View;
  });
  // Les réglages de Probe sont dans le Core (Strata Core › Probe), pour les administrateurs.
  const toCore = me?.user.admin
    ? () => {
        try {
          location.href = new URL('reglages/applis/probe', new URL(me.cockpit || '/', location.href)).toString();
        } catch {
          location.href = '/reglages/applis/probe';
        }
      }
    : undefined;
  const [key, setKey] = useState<string>(() => getPref('source') ?? '');
  const [theme, setThemeState] = useState(themeNow());
  useEffect(() => {
    if (me) setLang((me.user.lang || 'fr') as 'fr' | 'en');
    if (me?.user.theme) {
      setTheme(me.user.theme as ThemePref);
      setThemeState(themeNow());
    }
  }, [me?.user.lang, me?.user.theme]);
  useEffect(() => {
    history.replaceState(null, '', `#${view}`);
    setPref('view', view);
  }, [view]);
  const sources = list?.sources ?? [];
  // La barre du bas et la mosaïque : les sources suivies, sinon les huit premières. Un changement
  // (ordre, retrait, ajout, alarme au Core) s'affiche aussitôt, puis se relit avec la liste.
  const canEdit = !!me.canEdit;
  const [order, setOrder] = useState<string[] | null>(null);
  const [quietOver, setQuietOver] = useState<string[] | null>(null);
  useEffect(() => setOrder(null), [JSON.stringify(list?.pinned)]);
  useEffect(() => setQuietOver(null), [JSON.stringify(list?.quiet)]);
  const followed = order ?? list?.pinned ?? [];
  const quiet = quietOver ?? list?.quiet ?? [];
  const keys = followed.length ? followed : sources.slice(0, 8).map((s) => s.key);
  const pinned = keys.map((k) => sources.find((s) => s.key === k)).filter(Boolean) as Source[];
  const savePins = (next: string[]) => {
    setOrder(next);
    void api('PUT', '/api/pins', { pinned: next }).catch(() => setOrder(null));
  };
  const setAlarm = (k: string, on: boolean) => {
    const next = on ? quiet.filter((x) => x !== k) : [...quiet.filter((x) => x !== k), k];
    setQuietOver(next);
    void api('PUT', '/api/pins', { quiet: next }).catch(() => setQuietOver(null));
  };
  // Le menu d'une source suivie : son alarme au Core, la retirer.
  const pinMenu = (s: Source): MenuEntry[] => {
    const entries: MenuEntry[] = [{ note: s.label }];
    if (followed.includes(s.key)) {
      const on = !quiet.includes(s.key);
      entries.push({ label: t('Alarm to the Core'), icon: on ? <Bell size={14} /> : <BellOff size={14} />, side: on ? t('On') : t('Off'), disabled: settings?.coreAlerts === false, onClick: () => setAlarm(s.key, !on) });
    }
    entries.push('sep', { label: t('Remove from the watched sources'), icon: <Trash2 size={14} />, danger: true, onClick: () => unpin(s.key) });
    return entries;
  };
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const moveTo = (k: string, target: string) => {
    if (k === target) return;
    const next = keys.filter((x) => x !== k);
    next.splice(next.indexOf(target) + (keys.indexOf(k) < keys.indexOf(target) ? 1 : 0), 0, k);
    savePins(next);
  };
  // En REPLAY : la source de l'enregistrement (même si le serveur ne l'a plus).
  const recSrc: Source | undefined = mode === 'replay' && player ? (sources.find((s) => s.key === player.rec.source) ?? { key: player.rec.source, label: player.rec.label, kind: '2110', way: 'in', audio: [] }) : undefined;
  const src = recSrc ?? sources.find((s) => s.key === key) ?? pinned[0] ?? sources[0];
  const demo = view === 'probe' && mode === 'demo';
  // Le voyant de chaque source suivie, dans la barre du bas.
  const ov = usePoll<Overview>(view === 'probe' && pinned.length ? `/api/analyze/overview?keys=${enc(pinned.map((s) => s.key).join(','))}` : null, 2000);
  const gravity = (k: string) => gravityOf(ov?.sources.find((x) => x.source.key === k)?.alarms);
  const open = (k: string) => {
    setKey(k);
    try {
      setPref('source', k);
    } catch {
      /* rien */
    }
    setView('probe');
  };
  const pin = (k: string) => {
    if (!keys.includes(k)) savePins([...keys, k]);
    open(k);
  };
  const unpin = (k: string) => savePins(keys.filter((x) => x !== k));
  // Le « + » : les sources du Core pas encore suivies, rangées par type.
  const addMenu = (): MenuEntry[] => {
    const entries: MenuEntry[] = [];
    for (const [group, items] of sourceGroups(sources.filter((s) => !keys.includes(s.key)))) {
      if (entries.length) entries.push('sep');
      entries.push({ note: group });
      for (const s of items) entries.push({ label: nameOf(s), icon: s.logo ? <SrcLogo s={s} size={14} /> : kindIcon(s), onClick: () => pin(s.key) });
    }
    return entries.length ? entries : [{ note: t('Every source is already watched') }];
  };
  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    setThemeState(next);
  };
  const title =
    demo ? (
      'DEMO'
    ) : view === 'probe' && src ? (
      <>
        <SrcLogo s={src} size={20} />
        {src.way === 'app' && <span className="st-badge">{badgeOf(src)}</span>}
        {nameOf(src)}
        {src.way !== 'app' && <span className="st-badge">{badgeOf(src)}</span>}
      </>
    ) : (
      t(RAIL.find(([v]) => v === view)?.[2] ?? 'Settings')
    );
  return (
    <div className="pb-app">
      <TopBar
        module="Probe"
        end={
          <>
            <ServerClock name={me?.server ?? ''} />
            <button type="button" className="st-icon-btn ghost" title={t('Theme')} onClick={toggleTheme}>
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            {me && <UserMenu name={me.user.display || me.user.name} role={me.user.admin ? t('Server administrator') : undefined} named onSignOut={() => (location.href = '/')} />}
          </>
        }
      >
        <div className="pb-title">{title}</div>
      </TopBar>
      <div className="pb-body">
        <aside className="pb-rail" aria-label={t('Views')}>
          {RAIL.map(([v, Icon, label]) => (
            <button key={v} type="button" className={view === v ? 'on' : ''} title={t(label)} aria-label={t(label)} onClick={() => setView(v)}>
              <Icon size={19} />
            </button>
          ))}
          <span className="st-spacer" />
          <span className="pb-rail-sep" />
          {toCore && (
            <button type="button" className="pb-rail-out" title={t('Settings (in Strata Core)')} aria-label={t('Settings (in Strata Core)')} onClick={toCore}>
              <Wrench size={18} />
              <ArrowUpRight size={10} className="pb-out" />
            </button>
          )}
        </aside>
        <main className="pb-main">
          {list && !list.mxl && <p className="core-warn pb-warn">{t('MXL is not available: the probe needs it.')}</p>}
          {view === 'probe' &&
            (demo ? (
              <DemoInstrument extra={(id) => <Provenance mode="demo" demoSvc={id} />} />
            ) : src ? (
              <LiveInstrument key={mode} src={src} sources={sources} dimDb={settings?.dimDb ?? -20} onSelect={open} />
            ) : (
              <NoSource />
            ))}
          {view === 'mosaic' && (
            <MosaicView
              keys={pinned.map((s) => s.key)}
              current={src?.key ?? ''}
              onSelect={(k) => {
                setKey(k);
                try {
                  setPref('source', k);
                } catch {
                  /* rien */
                }
              }}
              onOpen={open}
              onMove={canEdit ? moveTo : undefined}
              menu={canEdit ? pinMenu : undefined}
            />
          )}
          {(view === 'probe' || view === 'mosaic') && !demo && (
            <nav className="pb-srcbar" aria-label={t('Watched sources')}>
              {pinned.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  draggable={canEdit}
                  className={`s ${view === 'probe' && s.key === src?.key ? 'on' : ''}${dragged === s.key ? ' drag' : ''}${over === s.key && dragged && dragged !== s.key ? ' over' : ''}`}
                  onClick={() => open(s.key)}
                  onContextMenu={canEdit ? (e) => openContextMenu(e, pinMenu(s)) : undefined}
                  onDragStart={(e) => {
                    setDragged(s.key);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', s.key);
                  }}
                  onDragOver={(e) => {
                    if (!dragged) return;
                    e.preventDefault();
                    setOver(s.key);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragged) moveTo(dragged, s.key);
                    setDragged(null);
                    setOver(null);
                  }}
                  onDragEnd={() => {
                    setDragged(null);
                    setOver(null);
                  }}
                  title={canEdit ? t('Drag to reorder · right click: menu') : undefined}
                >
                  {gravity(s.key) !== 'ok' && <i className={`pb-gdot ${gravity(s.key)}`} />}
                  <SrcLogo s={s} size={16} />
                  {s.way === 'app' && <small>{badgeOf(s)}</small>}
                  {nameOf(s)}
                  {s.way !== 'app' && <small>{badgeOf(s)}</small>}
                </button>
              ))}
              {canEdit && (
                <button type="button" className="add" title={t('Add a source of the Core')} aria-label={t('Add a source of the Core')} onClick={(e) => openContextMenu(e, addMenu())}>
                  <Plus size={17} />
                </button>
              )}
            </nav>
          )}
        </main>
      </div>
    </div>
  );
}
