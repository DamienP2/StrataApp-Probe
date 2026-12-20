// La coquille de Probe : celle des autres applis Strata (barre du haut avec le titre au centre,
// l'horloge du serveur, le thème, l'utilisateur ; rail des vues à gauche : sonde, mosaïque,
// réglages dans le Core), la vue instrument validée dans le reste, et en bas la barre des sources
// reliées à Probe (Core › Routage), chacune avec son type. L'horloge porte la provenance des
// mesures et son menu : source des mesures, enregistrement, profil.
import { getPref, setPref, setPrefUser } from './prefs';
import { useEffect, useState } from 'react';
import { AlertTriangle, Bell, BellOff, LayoutGrid, Monitor, Wrench } from 'lucide-react';
import { UserMenu, openContextMenu, setLang, setTheme, t, useLang, type MenuEntry, type ThemePref } from '@strata/ui';
import { api } from './api';
import { usePoll } from './poll';
import type { Me } from './ProbeView';
import { DemoControls, DemoInstrument, initialSvc } from './vb440/DemoInstrument';
import { serviceOf } from './vb440/demo';
import { InstrumentShell, Rail, ShellTitle, ThemeButton } from './vb440/Shell';
import { LiveInstrument } from './vb440/live/LiveInstrument';
import { LiveControls, ProvenanceClock } from './vb440/live/Provenance';
import { usePlayer, useMode } from './vb440/live/feed';
import { setLiveTimeZone } from './vb440/live/parts';
import { useServerTime } from './clock';
import { MosaicView, type Settings } from './Views';
import { badgeOf, enc, nameOf, senderOf, type Overview, type Source } from './probe/parts';
import { gravityOf } from './probe/health';

export type View = 'probe' | 'mosaic';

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

interface SourceList {
  sources: Source[];
  /** Le type des flux réseau (SRT, HLS, UDP, TS), par clé. */
  types?: Record<string, string>;
  mxl: boolean;
  watched: string[];
  pinned?: string[];
  quiet?: string[];
}

function Main({ me }: { me: Me }) {
  useLang();
  const asked = useMode();
  // La source DEMO n'est ouverte qu'aux tests (drapeau du serveur) ; sinon LIVE.
  const mode = asked === 'demo' && !me.demo ? 'live' : asked;
  const player = usePlayer();
  const server = useServerTime();
  const [demoSvc, setDemoSvc] = useState(initialSvc);
  const list = usePoll<SourceList>('/api/sources', 5000);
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
  const types = list?.types ?? {};
  // La barre du bas et la mosaïque : toutes les sources reliées à Probe, dans l'ordre rangé à la
  // main (les autres à la suite, dans l'ordre des entrées). Un changement (ordre, alarme au Core)
  // s'affiche aussitôt, puis se relit avec la liste.
  const canEdit = !!me.canEdit;
  const [order, setOrder] = useState<string[] | null>(null);
  const [quietOver, setQuietOver] = useState<string[] | null>(null);
  useEffect(() => setOrder(null), [JSON.stringify(list?.pinned)]);
  useEffect(() => setQuietOver(null), [JSON.stringify(list?.quiet)]);
  const ranked = order ?? list?.pinned ?? [];
  const quiet = quietOver ?? list?.quiet ?? [];
  const keys = [...ranked.filter((k) => sources.some((s) => s.key === k)), ...sources.map((s) => s.key).filter((k) => !ranked.includes(k))];
  const linked = keys.map((k) => sources.find((s) => s.key === k)!);
  const saveOrder = (next: string[]) => {
    setOrder(next);
    void api('PUT', '/api/pins', { pinned: next }).catch(() => setOrder(null));
  };
  const setAlarm = (k: string, on: boolean) => {
    const next = on ? quiet.filter((x) => x !== k) : [...quiet.filter((x) => x !== k), k];
    setQuietOver(next);
    void api('PUT', '/api/pins', { quiet: next }).catch(() => setQuietOver(null));
  };
  // Le menu d'une source : son type, son alarme au Core.
  const srcMenu = (s: Source): MenuEntry[] => {
    const on = !quiet.includes(s.key);
    return [{ note: `${s.label} · ${badgeOf(s, types)}` }, { label: t('Alarm to the Core'), icon: on ? <Bell size={14} /> : <BellOff size={14} />, side: on ? t('On') : t('Off'), disabled: settings?.coreAlerts === false, onClick: () => setAlarm(s.key, !on) }];
  };
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const moveTo = (k: string, target: string) => {
    if (k === target) return;
    const next = keys.filter((x) => x !== k);
    next.splice(next.indexOf(target) + (keys.indexOf(k) < keys.indexOf(target) ? 1 : 0), 0, k);
    saveOrder(next);
  };
  // En REPLAY : la source de l'enregistrement (même si le serveur ne l'a plus).
  const recSrc: Source | undefined = mode === 'replay' && player ? (sources.find((s) => s.key === player.rec.source) ?? { key: player.rec.source, label: player.rec.label, kind: '2110', way: 'in', audio: [] }) : undefined;
  const src = recSrc ?? sources.find((s) => s.key === key) ?? linked[0];
  const demo = view === 'probe' && mode === 'demo';
  // Le voyant de chaque source, dans la barre du bas.
  const ov = usePoll<Overview>(view === 'probe' && linked.length ? `/api/analyze/overview?keys=${enc(keys.join(','))}` : null, 2000);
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
  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    setThemeState(next);
  };
  // La barre des sources reliées, en bas (celle des services de la maquette) : le logo, le nom,
  // le type, un voyant si la source est en défaut ; glisser pour ranger, clic droit pour le menu.
  const bar = (
    <nav className="vb-svcbar" aria-label={t('Sources')}>
      {linked.map((s) => {
        const g = gravity(s.key);
        const badge = <small>{badgeOf(s, types)}</small>;
        return (
          <button
            key={s.key}
            type="button"
            draggable={canEdit}
            data-source={s.key}
            data-type={badgeOf(s, types)}
            className={`${view === 'probe' && s.key === src?.key ? 'on' : ''}${dragged === s.key ? ' drag' : ''}${over === s.key && dragged && dragged !== s.key ? ' over' : ''}`}
            aria-current={(view === 'probe' && s.key === src?.key) || undefined}
            title={senderOf(s) ?? undefined}
            onClick={() => open(s.key)}
            onContextMenu={(e) => openContextMenu(e, srcMenu(s))}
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
          >
            {g !== 'ok' && <i className={`dot ${g === 'error' ? 'bad' : 'warn'}`} />}
            {s.logo && <img className="vb-logo" src={s.logo} alt="" />}
            {s.way === 'app' && badge}
            {nameOf(s)}
            {s.way !== 'app' && badge}
          </button>
        );
      })}
    </nav>
  );
  // Le titre au centre de la barre du haut : la source (logo, nom, type), ou la vue.
  const title =
    view === 'mosaic' ? (
      <ShellTitle name={t('Mosaic')} />
    ) : demo ? (
      <ShellTitle name={serviceOf(demoSvc).name} badge="2110" />
    ) : src ? (
      <ShellTitle logo={src.logo} name={nameOf(src)} badge={badgeOf(src, types)} badgeFirst={src.way === 'app'} />
    ) : null;
  const rail = (
    <Rail
      items={[
        { id: 'probe', label: t('Probe'), icon: Monitor, on: view === 'probe', onClick: () => setView('probe') },
        { id: 'mosaic', label: t('Mosaic'), icon: LayoutGrid, on: view === 'mosaic', onClick: () => setView('mosaic') },
      ]}
      out={toCore ? { id: 'settings', label: t('Settings (in Strata Core)'), icon: Wrench, onClick: toCore } : null}
    />
  );
  const clock = <ProvenanceClock mode={mode} server={me.server} source={src?.key} label={src?.label} now={server.now} tz={server.tz} />;
  const controls =
    mode === 'demo' ? (
      <DemoControls svcId={demoSvc} />
    ) : (
      <>
        {list && !list.mxl && (
          <span className="vb-warn" title={t('MXL is not available: the probe needs it.')} aria-label={t('MXL is not available: the probe needs it.')}>
            <AlertTriangle size={16} />
          </span>
        )}
        <LiveControls mode={mode} />
      </>
    );
  const user = <UserMenu name={me.user.display || me.user.name} role={me.user.admin ? t('Server administrator') : undefined} named onSignOut={() => (location.href = me.cockpit ? `${me.cockpit}?logout=1` : '/')} />;
  return (
    <InstrumentShell title={title} controls={controls} theme={<ThemeButton light={theme === 'light'} onToggle={toggleTheme} title={t('Theme')} />} clock={clock} user={user} rail={rail}>
      {view === 'probe' ? (
        demo ? (
          <DemoInstrument svcId={demoSvc} onSvc={setDemoSvc} />
        ) : (
          <LiveInstrument key={mode} src={src ?? null} sources={linked} types={types} dimDb={settings?.dimDb ?? -20} onSelect={open} bar={bar} now={server.now} />
        )
      ) : (
        <div className="vb vb-mosaic-view">
          <div className="vb-body">
            <MosaicView
              keys={keys}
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
              menu={srcMenu}
            />
          </div>
          {bar}
        </div>
      )}
    </InstrumentShell>
  );
}

