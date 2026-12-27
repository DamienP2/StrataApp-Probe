// La coquille de Probe : celle des autres applis Strata (barre du haut avec le titre au centre,
// l'horloge du serveur, le thème, l'utilisateur ; rail des vues à gauche : sonde, mosaïque,
// générateur, réglages dans le Core), la vue instrument validée dans le reste, et en bas la barre de toutes les
// sources du Core, chacune avec son type (les inactives en gris : les ouvrir les réveille). L'horloge porte la provenance des
// mesures et son menu : source des mesures, enregistrement, profil.
import { getPref, setPref, setPrefUser } from './prefs';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Bell, BellOff, LayoutGrid, Monitor, Repeat, RotateCcw, Wrench } from 'lucide-react';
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
import { GeneratorView } from './Generator';
import { badgeOf, familiesOf, familyOf, isIdle, nameOf, senderOf, type Overview, type Source, type SourceStates } from './probe/parts';
import { toneOf } from './probe/health';
import { zero } from './vb440/live/feed';
import { can, setRights } from './rights';

export type View = 'probe' | 'mosaic' | 'generator';

function themeNow(): 'light' | 'dark' {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

/** Probe, une fois l'utilisateur connu (ce qu'il avait laissé est gardé à son nom). */
export function App() {
  const me = usePoll<Me>('/api/me', 30000);
  if (!me) return null;
  setPrefUser(me.user.name || me.user.id);
  setLiveTimeZone(me.timezone);
  setRights(me.user);
  return <Main me={me} />;
}

interface SourceList {
  sources: Source[];
  /** Le type des flux réseau (SRT, HLS, UDP, TS), par clé. */
  types?: Record<string, string>;
  /** L'état de chaque source au Core, par clé. */
  states?: SourceStates;
  mxl: boolean;
  watched: string[];
  pinned?: string[];
  /** Celles surveillées en continu, dont les alarmes vont au Core. */
  alarms?: string[];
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
    return (['probe', 'mosaic', 'generator'].includes(h) ? h : 'probe') as View;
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
  const states = list?.states ?? {};
  // La barre du bas et la mosaïque : toutes les sources du Core, dans l'ordre rangé à la main (les
  // autres à la suite, dans l'ordre du Core). Un changement (ordre, alarme au Core)
  // s'affiche aussitôt, puis se relit avec la liste.
  const canEdit = can('probe.pins');
  const [order, setOrder] = useState<string[] | null>(null);
  const [alarmsOver, setAlarmsOver] = useState<string[] | null>(null);
  useEffect(() => setOrder(null), [JSON.stringify(list?.pinned)]);
  useEffect(() => setAlarmsOver(null), [JSON.stringify(list?.alarms)]);
  const ranked = order ?? list?.pinned ?? [];
  const alarmed = alarmsOver ?? list?.alarms ?? [];
  const keys = [...ranked.filter((k) => sources.some((s) => s.key === k)), ...sources.map((s) => s.key).filter((k) => !ranked.includes(k))];
  const ordered = keys.map((k) => sources.find((s) => s.key === k)!);
  const saveOrder = (next: string[]) => {
    setOrder(next);
    void api('PUT', '/api/pins', { pinned: next }).catch(() => setOrder(null));
  };
  const setAlarm = (k: string, on: boolean) => {
    const next = [...alarmed.filter((x) => x !== k), ...(on ? [k] : [])];
    setAlarmsOver(next);
    void api('PUT', '/api/pins', { alarms: next }).catch(() => setAlarmsOver(null));
  };
  // Le menu d'une source : son type, son alarme au Core.
  const srcMenu = (s: Source): MenuEntry[] => {
    const on = alarmed.includes(s.key);
    return [{ note: `${s.label} · ${badgeOf(s, types)}` }, { label: t('Alarm to the Core'), icon: on ? <Bell size={14} /> : <BellOff size={14} />, side: on ? t('On') : t('Off'), disabled: !canEdit || settings?.coreAlerts === false, onClick: () => setAlarm(s.key, !on) }, { label: t('Reset'), icon: <RotateCcw size={14} />, disabled: !can('probe.reset'), onClick: () => zero(s.key) }];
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
  const src = recSrc ?? sources.find((s) => s.key === key) ?? ordered.find((s) => !isIdle(states[s.key])) ?? ordered[0];
  const demo = view === 'probe' && mode === 'demo';
  // Le voyant des sources déjà analysées, dans la barre du bas (aucune ne l'est pour ça).
  const ov = usePoll<Overview>(view === 'probe' && ordered.length ? '/api/analyze/overview' : null, 2000);
  const gravity = (k: string) => toneOf(ov?.sources.find((x) => x.source.key === k)?.health);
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
  // La barre du bas : les types en onglets (celui de la source ouverte a le liseré) ; un clic ouvre
  // au-dessus la liste de ses sources.
  const families = familiesOf(ordered);
  const current = src && !demo ? familyOf(src) : null;
  const [menu, setMenu] = useState<{ family: string; left: number; bottom: number } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLElement>(null);
  const family = menu && families.includes(menu.family) ? menu.family : null;
  useEffect(() => {
    if (!family) return;
    const l = listRef.current;
    (l?.querySelector<HTMLElement>('[aria-current]') ?? l?.querySelector<HTMLElement>('button'))?.focus();
    const out = (e: PointerEvent) => !barRef.current?.contains(e.target as Node) && setMenu(null);
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const all = [...(listRef.current?.querySelectorAll('button') ?? [])];
      const at = all.indexOf(document.activeElement as HTMLButtonElement);
      e.preventDefault();
      all[(at + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
    };
    const close = () => setMenu(null);
    addEventListener('pointerdown', out, true);
    addEventListener('keydown', key);
    addEventListener('resize', close);
    return () => {
      removeEventListener('pointerdown', out, true);
      removeEventListener('keydown', key);
      removeEventListener('resize', close);
    };
  }, [family]);
  /** Le pire voyant des sources d'un type : une panne se voit sans ouvrir la liste. */
  const worst = (f: string) => {
    const l = ordered.filter((s) => familyOf(s) === f && !isIdle(states[s.key])).map((s) => gravity(s.key));
    return l.includes('error') ? 'bad' : l.some((g) => g !== 'ok') ? 'warn' : null;
  };
  // Dans la liste : le voyant (gris : inactive), le logo, le nom ; glisser pour ranger, clic droit
  // pour le menu.
  const bar = (
    <div ref={barRef} className="vb-svcbar">
      <div className="vb-svctypes">
        {families.map((f) => {
          const w = worst(f);
          return (
            <button
              key={f}
              type="button"
              aria-haspopup="menu"
              aria-expanded={f === family}
              className={`${view === 'probe' && f === current ? 'on' : ''}${f === family ? ' open' : ''}`}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setMenu(f === family ? null : { family: f, left: r.left, bottom: innerHeight - r.top });
              }}
            >
              {w && <i className={`dot ${w}`} />}
              <span>{f}</span>
              <small>{ordered.filter((s) => familyOf(s) === f).length}</small>
            </button>
          );
        })}
      </div>
      {family && menu && (
      <nav ref={listRef} className="vb-svclist" aria-label={family} style={{ left: menu.left, bottom: menu.bottom }}>
      {ordered.filter((s) => familyOf(s) === family).map((s) => {
        const g = gravity(s.key);
        const idle = isIdle(states[s.key]);
        const badge = badgeOf(s, types);
        return (
          <button
            key={s.key}
            type="button"
            draggable={canEdit}
            data-source={s.key}
            data-type={badgeOf(s, types)}
            data-state={states[s.key]}
            className={`${idle ? 'idle ' : ''}${view === 'probe' && s.key === src?.key ? 'on' : ''}${dragged === s.key ? ' drag' : ''}${over === s.key && dragged && dragged !== s.key ? ' over' : ''}`}
            aria-current={(view === 'probe' && s.key === src?.key) || undefined}
            title={senderOf(s) ?? undefined}
            onClick={() => {
              open(s.key);
              setMenu(null);
            }}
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
            <i className={`dot ${idle ? 'none' : g === 'error' ? 'bad' : g !== 'ok' ? 'warn' : ''}`} />
            {s.logo && <img className="vb-logo" src={s.logo} alt="" />}
            <span>{nameOf(s)}</span>
            {badge !== family && <small>{badge}</small>}
          </button>
        );
      })}
      </nav>
      )}
    </div>
  );
  // Le titre au centre de la barre du haut : la source (logo, nom, type), ou la vue.
  const title =
    view === 'generator' ? (
      <ShellTitle name={t('Generator')} />
    ) : view === 'mosaic' ? (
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
        { id: 'generator', label: t('Generator'), icon: Repeat, on: view === 'generator', onClick: () => setView('generator') },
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
          <LiveInstrument key={mode} src={src ?? null} sources={ordered} types={types} states={states} dimDb={settings?.dimDb ?? -20} onSelect={open} bar={bar} now={server.now} />
        )
      ) : view === 'generator' ? (
        <GeneratorView sources={ordered} types={types} canRun={!!me.generator?.run} canPick={!!me.generator?.source} tz={me.timezone ?? undefined} />
      ) : (
        <div className="vb vb-mosaic-view">
          <div className="vb-body">
            <MosaicView
              sources={ordered}
              states={states}
              current={src?.key ?? ''}
              dimDb={settings?.dimDb ?? -20}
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

