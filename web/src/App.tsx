// La coquille de Probe : barre du haut (Strata Probe, la source, l'heure), rail des vues (sonde,
// mosaïque, générateur, historique, réglages) et barre des sources suivies.
import { useEffect, useState } from 'react';
import { ArrowUpRight, History as HistoryIcon, LayoutGrid, Monitor, Moon, RadioTower, Sun, Wrench } from 'lucide-react';
import { Dropdown, TopBar, UserMenu, setLang, setTheme, t, useLang, type ThemePref } from '@strata/ui';
import { api } from './api';
import { usePoll } from './poll';
import { ProbeView, type Me } from './ProbeView';
import { ServerClock } from './clock';
import { MosaicView, HistoryView, type Settings } from './Views';
import { TestPatternsPage } from './gen-parts';
import { sourceOptions, type Source } from './probe/parts';

export type View = 'probe' | 'mosaic' | 'gen' | 'history';

const RAIL: [View, typeof Monitor, string][] = [
  ['probe', Monitor, 'Probe'],
  ['mosaic', LayoutGrid, 'Mosaic'],
  ['gen', RadioTower, 'Test pattern generator'],
  ['history', HistoryIcon, 'History'],
];

function themeNow(): 'light' | 'dark' {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

export function App() {
  useLang();
  const me = usePoll<Me>('/api/me', 30000);
  const list = usePoll<{ sources: Source[]; mxl: boolean; watched: string[] }>('/api/sources', 5000);
  const settings = usePoll<Settings>('/api/settings', 10000);
  const [view, setView] = useState<View>(() => {
    const h = location.hash.slice(1);
    return (['probe', 'mosaic', 'gen', 'history'].includes(h) ? h : 'probe') as View;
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
  const [key, setKey] = useState<string>(() => localStorage.getItem('probe.source') ?? '');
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
  }, [view]);
  const sources = list?.sources ?? [];
  // La barre du bas : les sources suivies (réglages), sinon les huit premières.
  const pinned = (settings?.pinned?.length ? settings.pinned : sources.slice(0, 8).map((s) => s.key)).map((k) => sources.find((s) => s.key === k)).filter(Boolean) as Source[];
  const src = sources.find((s) => s.key === key) ?? pinned[0] ?? sources[0];
  const open = (k: string) => {
    setKey(k);
    try {
      localStorage.setItem('probe.source', k);
    } catch {
      /* rien */
    }
    setView('probe');
  };
  const pin = async (k: string) => {
    const cur = settings?.pinned?.length ? settings.pinned : pinned.map((s) => s.key);
    if (!cur.includes(k)) await api('PUT', '/api/settings', { ...(settings ?? { editors: [] }), pinned: [...cur, k] }).catch(() => {});
    open(k);
  };
  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    setThemeState(next);
  };
  const title =
    view === 'probe' && src ? (
      <>
        {src.label}
        <span className="st-badge">{src.kind === '2110' ? 'ST 2110' : src.kind.toUpperCase()}</span>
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
          {view === 'probe' && (src ? <ProbeView src={src} me={me} dimDb={settings?.dimDb ?? -20} /> : <p className="st-muted pb-pad">{t('No source on this server')}</p>)}
          {view === 'mosaic' && <MosaicView keys={pinned.map((s) => s.key)} current={src?.key ?? ''} onOpen={open} onSettings={toCore} />}
          {view === 'gen' && (
            <div className="pb-page">
              <TestPatternsPage />
            </div>
          )}
          {view === 'history' && src && <HistoryView src={src} sources={sources} onPick={setKey} />}
          {(view === 'probe' || view === 'mosaic') && (
            <nav className="pb-srcbar" aria-label={t('Watched sources')}>
              {pinned.map((s) => (
                <button key={s.key} type="button" className={`s ${view === 'probe' && s.key === src?.key ? 'on' : ''}`} onClick={() => open(s.key)}>
                  {s.label}
                  <small>{s.kind === '2110' ? '2110' : s.kind.toUpperCase()}</small>
                </button>
              ))}
              <Dropdown
                className="pb-add"
                value=""
                options={sourceOptions(sources, list?.watched ?? [])}
                onChange={(k) => void pin(k)}
                title={t('Add a source of the Core')}
                placeholder={t('+ Source')}
              />
            </nav>
          )}
        </main>
      </div>
    </div>
  );
}
