// La vue instrument sur la source DEMO (la maquette validée) : service, chemin, onglets Status /
// Network / Packet Flow / Video / Audio / Ancillary, moniteur, barre des services. Toutes les
// mesures viennent de la DEMO déterministe (demo.ts, horloge simulée) : jamais montrée sans
// l'étiquette DEMO (l'horloge de la barre du haut) dans Probe.
import { useSub } from './useSub';
import { useState, type MouseEvent } from 'react';
import { ChevronDown, Hourglass, Pause, Play, Zap } from 'lucide-react';
import { Empty, Segmented, SubTabs, openContextMenu } from '@strata/ui';
import { SERVICES, essenceTone, serviceOf, trigger, type Path, type Tone } from './demo';
import { FlowsView } from './Flows';
import { EventsView } from './Events';
import { CaptureView } from './Capture';
import { TimingView } from './Timing';
import { PacketFlowView } from './PacketFlow';
import { StatusView } from './Status';
import { VideoTab } from './video/VideoTab';
import { Monitor, defaultView, type View } from './Monitor';
import { sim, useNow } from './sim';
import { AudioTab } from './audio/AudioTab';
import { AncTab } from './anc/AncTab';
import { HistoryView } from './Signal';
import './shell.css';

export type Tab = 'status' | 'network' | 'packet' | 'video' | 'audio' | 'anc';
export type Sub = 'flows' | 'capture' | 'timing' | 'events' | 'history';
export const TABS: [Tab, string][] = [
  ['status', 'Status'],
  ['network', 'Network'],
  ['packet', 'Packet Flow'],
  ['video', 'Video'],
  ['audio', 'Audio'],
  ['anc', 'Ancillary'],
];
export const SUBS: [Sub, string][] = [
  ['flows', 'Flows'],
  ['capture', 'Capture'],
  ['timing', 'Timing'],
  ['events', 'Events'],
  ['history', 'History'],
];
export const SUB_IDS = SUBS.map(([id]) => id);

const q = new URLSearchParams(location.search);
export const pick = <T extends string>(v: string | null, all: T[], d: T): T => (v && (all as string[]).includes(v) ? (v as T) : d);
/** Le service DEMO de départ (?svc=). */
export const initialSvc = () => pick(q.get('svc'), SERVICES.map((s) => s.id), 'mcr');
const worst = (ts: Tone[]): Tone => (ts.includes('bad') ? 'bad' : ts.includes('warn') ? 'warn' : 'ok');

/** Les commandes de la DEMO : incidents (un incident change toutes les vues), pause. */
export function DemoControls({ svcId }: { svcId: string }) {
  const svc = serviceOf(svcId);
  const [paused, setPaused] = useState(sim.paused);
  const incidents = (e: MouseEvent) =>
    openContextMenu(e, [
      { note: svc.name },
      { label: 'Perte sur Secondary', onClick: () => trigger(svc, 'loss-secondary', sim.now()), disabled: !svc.redundant },
      { label: svc.redundant ? 'Perte sur les deux chemins' : 'Perte sur Primary', onClick: () => trigger(svc, 'loss-both', sim.now()) },
      { label: 'Coupure du signal (5 s)', onClick: () => trigger(svc, 'cut', sim.now()) },
      'sep',
      { label: 'Revenir au départ', onClick: () => sim.seek(Date.UTC(2026, 11, 17, 9, 15, 43, 800)) },
    ]);
  return (
    <>
      <button type="button" className="st-icon-btn ghost" title="Incidents" aria-label="Incidents" onClick={incidents}>
        <Zap size={16} />
      </button>
      <button
        type="button"
        className="st-icon-btn ghost"
        title={paused ? 'Reprendre' : 'Pause'}
        aria-label={paused ? 'Reprendre' : 'Pause'}
        onClick={() => {
          if (paused) sim.play();
          else sim.pause();
          setPaused(sim.paused);
        }}
      >
        {paused ? <Play size={16} /> : <Pause size={16} />}
      </button>
    </>
  );
}

export function DemoInstrument({ svcId: svcIdIn, onSvc }: { svcId?: string; onSvc?: (id: string) => void }) {
  const [svcIdOwn, setSvcIdOwn] = useState(initialSvc);
  const svcId = svcIdIn ?? svcIdOwn;
  const setSvcId = (id: string) => (onSvc ? onSvc(id) : setSvcIdOwn(id));
  const svc = serviceOf(svcId);
  const [tab, setTab] = useState<Tab>(pick(q.get('tab'), TABS.map((t) => t[0]), 'network'));
  const [sub, setSub] = useSub('network', SUB_IDS);
  const [paths, setPaths] = useState<Record<string, Path>>({});
  const [views, setViews] = useState<Record<string, View>>({});
  const [open, setOpen] = useState<Record<string, string[]>>(() => {
    const o = q.get('open');
    return { [svcId]: o === null ? ['mcr/video/Secondary'] : o === 'none' ? [] : o.split(',') };
  });
  const [full, setFull] = useState(q.has('full'));
  const now = useNow(500);
  const path = svc.redundant ? (paths[svc.id] ?? 'Auto') : 'Primary';
  const view = views[svc.id] ?? defaultView();
  const svcMenu = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, SERVICES.map((s) => ({ label: s.name, side: s.id === svc.id ? '✓' : undefined, onClick: () => setSvcId(s.id) })));
  };
  return (
    <div className={`vb${full ? ' is-full' : ''}`} data-provenance="DEMO">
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
                {sub === 'history' && <HistoryView key={svc.id} svc={svc} />}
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
              <small>2110</small>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
