// La vue instrument de Probe en LIVE (le backend) ou en REPLAY (un enregistrement de mesures) : la
// disposition de la maquette validée (service, chemin, onglets, moniteur à gauche, sous-onglets
// Network), branchée sur les mesures réelles. Une mesure périmée (backend coupé, Core muet) grise
// la vue et affiche son âge ; un instrument sans mesure reste vide (« – »), jamais en chiffres DEMO.
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { ChevronDown, MonitorOff } from 'lucide-react';
import { Empty, Segmented, SubTabs, openContextMenu, t } from '@strata/ui';
import { api } from '../../api';
import { LiveMonitor, type Sound } from '../../ProbeView';
import { usePoll } from '../../poll';
import { useLive } from '../../probe/live';
import { TransportTab } from '../../probe/health';
import { enc, nameOf, usePlayedLevels, useSound, type History, type Source, type State } from '../../probe/parts';
import { SUBS, TABS, type Sub, type Tab } from '../DemoInstrument';
import { capability, useCapabilities, type Runtime } from './capability';
import { LiveContext, type LiveCtx } from './context';
import { STALE_MS, ageOf, record, recordedSnaps, replayPos, replaySnap, snapAge, useLivePoll, useMode, usePlayer, useTick, type Snap } from './feed';
import { LiveCapture } from './LiveCapture';
import { LiveEvents } from './LiveEvents';
import { LiveFlows } from './LiveFlows';
import { LiveAnc, LiveAudio, LiveVideo } from './LiveMedia';
import { LivePacketFlow } from './LivePacketFlow';
import { LiveStatus } from './LiveStatus';
import { LiveTiming } from './LiveTiming';
import { Provenance } from './Provenance';
import { Unavailable } from './parts';
import '../shell.css';
import './live.css';

const q = new URLSearchParams(location.search);
const pickTab = (v: string | null): Tab => (TABS.some(([k]) => k === v) ? (v as Tab) : 'network');
const pickSub = (v: string | null): Sub => (SUBS.some(([k]) => k === v) ? (v as Sub) : 'flows');

export function LiveInstrument({ src, sources, dimDb, onSelect }: { src: Source; sources: Source[]; dimDb: number; onSelect: (key: string) => void }) {
  const modeAll = useMode();
  const mode = modeAll === 'replay' ? 'replay' : 'live';
  const live = mode === 'live';
  const [tab, setTab] = useState<Tab>(pickTab(q.get('tab')));
  const [sub, setSub] = useState<Sub>(pickSub(q.get('sub')));
  const now = useTick(500);
  // Les mesures par flux et par chemin (1 s), l'analyse de Probe (image, son, données), la machine.
  const flows = useLivePoll<Snap>(live ? `/api/instrument/flows?source=${enc(src.key)}` : null, 1000, snapAge);
  const state = useLivePoll<State>(live ? `/api/analyze/state?source=${enc(src.key)}&loud=${enc(loudRef.current)}` : null, 250);
  const h5 = usePoll<History>(live ? `/api/analyze/history?source=${enc(src.key)}&range=300` : null, 2000);
  const runtime = usePoll<Runtime>(live ? '/api/instrument/runtime' : null, 10000);
  useCapabilities(live, runtime);
  useEffect(() => {
    if (flows.data) record(flows.data);
  }, [flows.data]);
  // REPLAY : la mesure de l'enregistrement à la position.
  const player = usePlayer();
  const ctx: LiveCtx = useMemo(() => {
    if (mode === 'replay' && player) {
      const pos = replayPos();
      const snap = replaySnap(player, pos);
      return { mode, src, snap, snaps: player.rec.snaps.filter((s) => (s.at as number) <= pos), end: pos, stale: false, age: null, runtime: null, st: null, h5: null };
    }
    const snap = flows.data;
    const a1 = ageOf(flows.fresh, now);
    const a2 = ageOf(state.fresh, now);
    // Une mesure du Core vieillie, ou un backend qui ne répond plus (même avant toute mesure).
    const age = Math.max(a1 ?? 0, a2 ?? 0);
    const down = !!flows.fresh.error && flows.fresh.receivedAt === null;
    const stale = down || (snap?.at != null && age > STALE_MS) || (state.fresh.receivedAt !== null && (a2 ?? 0) > STALE_MS);
    return { mode: 'live', src, snap: snap && snap.source === src.key ? snap : null, snaps: recordedSnaps(src.key), end: snap?.at ?? now, stale, age: down ? null : age, runtime, st: state.data, h5 };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, player, flows, state, now, runtime, h5, src]);
  // L'image et le son : la balise vidéo est partagée entre le moniteur et les scopes.
  const video = useRef<HTMLVideoElement>(null);
  const [sound, setSound] = useSound();
  const [dim, setDim] = useState(false);
  const liveMedia = useLive(video, live ? `/api/analyze/live.mp4?source=${enc(src.key)}&w=1280` : null, { muted: sound.muted, volume: dim ? sound.volume * 10 ** (dimDb / 20) : sound.volume });
  const played = usePlayedLevels(video, state.data, liveMedia.state === 'playing');
  const st = live ? state.data : null;
  const levels = st?.soundless ? [] : (played ?? st?.audio?.levels ?? []);
  const [solo, setSolo] = useState<number[]>([]);
  const [loud, setLoud] = useState('');
  loudRef.current = loud;
  useEffect(() => setSolo(st?.solo ?? []), [src.key, JSON.stringify(st?.solo)]);
  const toggleSolo = (c: number) => {
    const next = solo.includes(c) ? solo.filter((x) => x !== c) : [...solo, c].sort((a, b) => a - b);
    setSolo(next);
    void api('POST', `/api/analyze/solo?source=${enc(src.key)}&solo=${next.join(',')}`).catch(() => undefined);
  };
  const srcMenu = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, sources.length ? sources.map((s) => ({ label: nameOf(s), side: s.key === src.key ? '✓' : undefined, onClick: () => onSelect(s.key) })) : [{ note: t('No source on this server') }]);
  };
  const redundant = !!ctx.snap?.flows.some((f) => f.redundant);
  const body = (() => {
    if (tab === 'status') {
      return (
        <div className="vb-scroll">
          <LiveStatus onEvents={() => (setTab('network'), setSub('events'))} />
        </div>
      );
    }
    if (tab === 'network') {
      const cap = capability(sub === 'flows' ? 'network.flows' : sub === 'timing' ? 'network.timing.ptp' : `network.${sub}`, mode, runtime);
      return (
        <>
          <div className="vb-subhead">
            <SubTabs<Sub> items={SUBS.map(([id, label]) => ({ id, label }))} value={sub} onChange={setSub} />
          </div>
          <div className="vb-scroll">
            {sub === 'flows' && (src.kind === 'stream' && live ? <div className="pb-pane">{<TransportTab src={src} st={st} h5={h5} />}</div> : <LiveFlows />)}
            {sub === 'capture' && (live ? <LiveCapture /> : <Unavailable cap={cap} />)}
            {sub === 'timing' && <LiveTiming />}
            {sub === 'events' && (live ? <LiveEvents src={src} /> : <Unavailable cap={cap} />)}
          </div>
        </>
      );
    }
    if (tab === 'packet') return <LivePacketFlow />;
    if (!live) {
      return (
        <div className="vb-scroll">
          <Unavailable cap={capability(`${tab}.x`, mode)} />
        </div>
      );
    }
    if (tab === 'video') return <LiveVideo src={src} st={st} video={video} mode={mode} runtime={runtime} />;
    if (tab === 'audio') return <LiveAudio src={src} st={st} h5={h5} levels={levels} solo={solo} onSolo={toggleSolo} loud={loud} setLoud={setLoud} mode={mode} />;
    return <LiveAnc st={st} mode={mode} />;
  })();
  return (
    <LiveContext.Provider value={ctx}>
      <div className={`vb vb-live${ctx.stale ? ' is-stale' : ''}`} data-provenance={mode === 'live' ? 'LIVE' : 'REPLAY'} data-stale={ctx.stale ? '1' : undefined}>
        <div className="vb-top">
          <div className="vb-svc">
            <button type="button" className="vb-svc-name" aria-haspopup="menu" onClick={srcMenu}>
              {mode === 'replay' && player ? player.rec.label : nameOf(src)}
              <ChevronDown size={15} />
            </button>
            <Segmented<'Auto' | 'Primary' | 'Secondary'>
              className="vb-legs"
              value="Auto"
              onChange={() => undefined}
              options={(['Auto', 'Primary', 'Secondary'] as const).map((p) => ({ value: p, label: p, disabled: p !== 'Auto', title: p === 'Auto' ? undefined : redundant ? 'The Core gives the reconstructed (ST 2022-7) picture' : 'Single path' }))}
            />
          </div>
          <nav className="vb-tabs" role="tablist">
            {TABS.map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </nav>
          <div className="vb-extra">
            <Provenance mode={mode} stale={ctx.stale} age={ctx.age} source={src.key} label={src.label} error={flows.fresh.error ?? (flows.data?.core && !flows.data.core.ok ? flows.data.core.error : null)} />
          </div>
        </div>
        <div className="vb-body">
          <aside className="vb-left">
            {live ? (
              <LiveMonitor src={src} st={st} h5={h5} video={video} live={liveMedia} levels={levels} solo={solo} sound={sound as Sound} setSound={setSound} dim={dim} setDim={setDim} dimDb={dimDb} />
            ) : (
              <div className="vb-left-empty">
                <Empty icon={MonitorOff} text="No video" />
              </div>
            )}
          </aside>
          <main className="vb-right">{body}</main>
        </div>
      </div>
    </LiveContext.Provider>
  );
}

/** Les canaux de la sonie choisis (lus par la requête de l'état suivante). */
const loudRef = { current: '' };

/** Aucune source sur le serveur : la vue reste là (pour passer en DEMO ou relire un enregistrement). */
export function NoSource() {
  return (
    <div className="vb vb-live" data-provenance="LIVE">
      <div className="vb-top">
        <div className="vb-svc" />
        <nav className="vb-tabs" />
        <div className="vb-extra">
          <Provenance mode="live" />
        </div>
      </div>
      <div className="vb-body">
        <Empty icon={MonitorOff} text={t('No source on this server')} />
      </div>
    </div>
  );
}
