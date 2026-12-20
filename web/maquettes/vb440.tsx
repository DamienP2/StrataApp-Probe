// Maquette : la vue instrument de Probe (parité R01–R24, voir docs/parite.md). Premier jalon : le
// socle (service, onglets Status / Network / Packet Flow / Video / Audio / Ancillary, sous-onglets
// Network), Network › Flows (R01), le moniteur (R07) et Events (R05), sur la source DEMO.
// Construite par docs/maquettes/build-vb440.mjs en un seul fichier : docs/maquettes/vb440.html.
// Adresse : ?svc=mcr|xs|gen|st4 &tab=… &sub=… &open=<id,id|none> &full &theme=light &at=<s> &paused &seed=<n>
import { StrictMode, useEffect, useState, type MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ChevronDown, Hourglass, Moon, Pause, Play, Sun, Zap } from 'lucide-react';
import '@strata/ui/styles.css';
import './vb440.css';
import { ContextMenuHost, Empty, Segmented, ServerClock, SubTabs, TopBar, installTooltips, openContextMenu, setTheme } from '@strata/ui';
import * as demo from './vb440/demo';
import { SERVICES, essenceTone, serviceOf, trigger, type Path, type Tone } from './vb440/demo';
import { FlowsView } from './vb440/Flows';
import { EventsView } from './vb440/Events';
import { CaptureView } from './vb440/Capture';
import { TimingView } from './vb440/Timing';
import { PacketFlowView } from './vb440/PacketFlow';
import { StatusView } from './vb440/Status';
import { VideoTab } from './vb440/video/VideoTab';
import { Monitor, defaultView, type View } from './vb440/Monitor';
import { sim, useNow } from './vb440/sim';
import { AudioTab } from './vb440/audio/AudioTab';
import { AncTab } from './vb440/anc/AncTab';

type Tab = 'status' | 'network' | 'packet' | 'video' | 'audio' | 'anc';
type Sub = 'flows' | 'capture' | 'timing' | 'events';
const TABS: [Tab, string][] = [
  ['status', 'Status'],
  ['network', 'Network'],
  ['packet', 'Packet Flow'],
  ['video', 'Video'],
  ['audio', 'Audio'],
  ['anc', 'Ancillary'],
];
const SUBS: [Sub, string][] = [
  ['flows', 'Flows'],
  ['capture', 'Capture'],
  ['timing', 'Timing'],
  ['events', 'Events'],
];

const q = new URLSearchParams(location.search);
const pick = <T extends string>(v: string | null, all: T[], d: T): T => (v && (all as string[]).includes(v) ? (v as T) : d);

const worst = (ts: Tone[]): Tone => (ts.includes('bad') ? 'bad' : ts.includes('warn') ? 'warn' : 'ok');

function App() {
  const [svcId, setSvcId] = useState(pick(q.get('svc'), SERVICES.map((s) => s.id), 'mcr'));
  const svc = serviceOf(svcId);
  const [tab, setTab] = useState<Tab>(pick(q.get('tab'), TABS.map((t) => t[0]), 'network'));
  const [sub, setSub] = useState<Sub>(pick(q.get('sub'), SUBS.map((s) => s[0]), 'flows'));
  const [paths, setPaths] = useState<Record<string, Path>>({});
  const [views, setViews] = useState<Record<string, View>>({});
  const [open, setOpen] = useState<Record<string, string[]>>(() => {
    const o = q.get('open');
    return { [svcId]: o === null ? ['mcr/video/Secondary'] : o === 'none' ? [] : o.split(',') };
  });
  const [full, setFull] = useState(q.has('full'));
  const [paused, setPaused] = useState(sim.paused);
  const [light, setLight] = useState(q.get('theme') === 'light');
  useEffect(() => setTheme(light ? 'light' : 'dark'), [light]);
  useEffect(() => sim.onChange(() => setPaused(sim.paused)), []);
  const now = useNow(500);
  const path = svc.redundant ? (paths[svc.id] ?? 'Auto') : 'Primary';
  const view = views[svc.id] ?? defaultView();
  const incidents = (e: MouseEvent) =>
    openContextMenu(e, [
      { note: svc.name },
      { label: 'Perte sur Secondary', onClick: () => trigger(svc, 'loss-secondary', sim.now()), disabled: !svc.redundant },
      { label: svc.redundant ? 'Perte sur les deux chemins' : 'Perte sur Primary', onClick: () => trigger(svc, 'loss-both', sim.now()) },
      { label: 'Coupure du signal (5 s)', onClick: () => trigger(svc, 'cut', sim.now()) },
      'sep',
      { label: 'Revenir au départ', onClick: () => sim.seek(Date.UTC(2026, 11, 17, 9, 15, 43, 800)) },
    ]);
  const svcMenu = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, SERVICES.map((s) => ({ label: s.name, side: s.id === svc.id ? '✓' : undefined, onClick: () => setSvcId(s.id) })));
  };
  return (
    <div className="vb-app">
      <TopBar
        module="Probe"
        end={
          <>
            <button type="button" className="st-icon-btn ghost" title="Incidents" aria-label="Incidents" onClick={incidents}>
              <Zap size={16} />
            </button>
            <button type="button" className="st-icon-btn ghost" title={paused ? 'Reprendre' : 'Pause'} aria-label={paused ? 'Reprendre' : 'Pause'} onClick={() => (paused ? sim.play() : sim.pause())}>
              {paused ? <Play size={16} /> : <Pause size={16} />}
            </button>
            <button type="button" className="st-icon-btn ghost" title={light ? 'Thème sombre' : 'Thème clair'} aria-label={light ? 'Thème sombre' : 'Thème clair'} onClick={() => setLight(!light)}>
              {light ? <Moon size={16} /> : <Sun size={16} />}
            </button>
            <ServerClock name="DEMO" now={sim.now} tz="Europe/Paris" title="Heure simulée" />
          </>
        }
      />
      <div className={`vb${full ? ' is-full' : ''}`}>
        <div className="vb-top">
          <div className="vb-svc">
            <button type="button" className="vb-svc-name" aria-haspopup="menu" onClick={svcMenu}>
              {svc.name}
              <ChevronDown size={15} />
            </button>
            <Segmented<Path>
              className="vb-legs"
              value={path}
              onChange={(p) => setPaths({ ...paths, [svc.id]: p })}
              options={(['Auto', 'Primary', 'Secondary'] as Path[]).map((p) => ({ value: p, label: p, disabled: !svc.redundant && p !== 'Primary' }))}
            />
          </div>
          <nav className="vb-tabs" role="tablist">
            {TABS.map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </nav>
        </div>
        <div className="vb-body">
          <aside className="vb-left">
            <Monitor svc={svc} path={path} view={view} setView={(v) => setViews({ ...views, [svc.id]: v })} full={full} setFull={setFull} />
          </aside>
          <main className="vb-right">
            {tab === 'network' ? (
              <>
                <div className="vb-subhead">
                  <SubTabs<Sub> items={SUBS.map(([id, label]) => ({ id, label }))} value={sub} onChange={setSub} />
                </div>
                <div className="vb-scroll">
                  {sub === 'flows' && <FlowsView key={svc.id} svc={svc} open={open[svc.id] ?? []} setOpen={(o) => setOpen({ ...open, [svc.id]: o })} />}
                  {sub === 'events' && <EventsView svc={svc} />}
                  {sub === 'capture' && <CaptureView key={svc.id} svc={svc} />}
                  {sub === 'timing' && <TimingView key={svc.id} svc={svc} />}
                </div>
              </>
            ) : tab === 'packet' ? (
              <PacketFlowView key={svc.id} svc={svc} />
            ) : tab === 'status' ? (
              <div className="vb-scroll">
                <StatusView svc={svc} onEvents={() => (setTab('network'), setSub('events'))} />
              </div>
            ) : tab === 'video' ? (
              <VideoTab svc={svc} path={path} view={view} setView={(v) => setViews({ ...views, [svc.id]: v })} />
            ) : tab === 'audio' ? (
              <AudioTab svc={svc} />
            ) : tab === 'anc' ? (
              <AncTab svc={svc} />
            ) : (
              <div className="vb-scroll">
                <Empty icon={Hourglass} text="Non maquetté" />
              </div>
            )}
          </main>
        </div>
        <nav className="vb-svcbar" aria-label="Services">
          {SERVICES.map((s) => {
            const tone = worst((['video', 'audio', 'anc'] as const).map((e) => essenceTone(s, e, 'Auto', now)).filter((x) => x !== 'none'));
            return (
              <button key={s.id} type="button" className={s.id === svc.id ? 'on' : ''} aria-current={s.id === svc.id || undefined} onClick={() => setSvcId(s.id)}>
                {tone !== 'ok' && <i className={`dot ${tone}`} />}
                {s.name}
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
}

if (q.has('debug')) Object.assign(window, { vbDemo: { ...demo, sim } });
setTheme(q.get('theme') === 'light' ? 'light' : 'dark');
installTooltips();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <ContextMenuHost />
  </StrictMode>,
);
