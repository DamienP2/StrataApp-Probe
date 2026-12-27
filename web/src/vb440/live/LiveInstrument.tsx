// La vue instrument de Probe en LIVE (le backend) ou en REPLAY (un enregistrement de mesures) :
// exactement les composants de la maquette (DemoInstrument), sur un service qui porte les mesures
// réelles (model.ts). Seules les valeurs changent ; ce que la mesure ne donne pas reste « – » à
// sa place. Une mesure périmée (backend coupé, Core muet) grise la vue et l'horloge de la barre
// du haut donne son âge ; jamais de chiffres DEMO.
import { useSub } from '../useSub';
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { ChevronDown, RotateCcw } from 'lucide-react';
import { Segmented, SubTabs, openContextMenu, t } from '@strata/ui';
import { usePoll } from '../../poll';
import { Guard } from '../../Guard';
import { useLive } from '../../probe/live';
import { useSound } from '../../probe/sound';
import { useGrade } from '../../probe/grade';
import { TransportTab, gravityOf, toneOf, type Gravity } from '../../probe/health';
import { previewText } from './preview';
import { badgeOf, enc, isIdle, nameOf, sourceGroups, usePlayedLevels, type History, type Source, type SourceStates, type State } from '../../probe/parts';
import { SUBS, SUB_IDS, TABS, type Sub, type Tab } from '../DemoInstrument';
import { FlowsView } from '../Flows';
import { EventsView } from '../Events';
import { TimingView } from '../Timing';
import { PacketFlowView } from '../PacketFlow';
import { StatusView } from '../Status';
import { HistoryView, Legacy, SignalSections } from '../Signal';
import { VideoTab } from '../video/VideoTab';
import { AudioTab } from '../audio/AudioTab';
import { AncTab } from '../anc/AncTab';
import { Monitor, defaultView, type View } from '../Monitor';
import { setPtpFeed } from '../demo-net';
import { provideFrames } from '../video/frame';
import { useListen } from '../audio/listen';
import type { Path } from '../demo';
import { setZone, sim } from '../sim';
import { capability, useCapabilities, type Runtime } from './capability';
import { LiveContext, type LiveCtx } from './context';
import { STALE_MS, ageOf, record, recordedSnaps, replayPos, replaySnap, setStaleness, snapAge, useLivePoll, useMode, usePlayer, useTick, zero, type Snap } from './feed';
import { LiveCapture } from './LiveCapture';
import { logOf, useLog } from './log';
import { grabVideo } from './LiveMedia';
import { cloudWanted, livePtp, liveService, onCloudWanted } from './model';
import { usePackets } from './feeds/packets';
import { useEssences } from './feeds/essences';
import { useNeighbors } from './feeds/ptp';
import { loadServices, type WidgetService } from './feeds/widgets';
import { liveClock } from './parts';
import '../shell.css';
import './live.css';
import { can } from '../../rights';

const q = new URLSearchParams(location.search);
const pickTab = (v: string | null): Tab => (TABS.some(([k]) => k === v) ? (v as Tab) : 'network');

/** Une source sans flux IP (SDI, NDI, AES67 reçu par le Core, flux réseau, mire, appli) : ses
 *  vues réseau ST 2110 n'ont rien à mesurer. */
const ipSource = (s: Source) => s.kind === '2110';
const NOT_IP: Record<string, string> = { sdi: 'SDI input: no IP flow', ndi: 'NDI: no ST 2110 flow', stream: 'Network stream: see Network › Flows', pattern: 'Test pattern: no IP flow', mxl: 'App flow: no IP flow', audio: 'No ST 2110 flow' };

/** Le voyant de chaque onglet : l'état de la source, ou les alarmes en cours qui le concernent. */
const TAB_CODES: Partial<Record<Tab, string[]>> = {
  network: ['legLoss', 'lost', 'tsErrors', 'resent', 'flowDown', 'dataDown'],
  video: ['noPicture', 'missing'],
  audio: ['noSound'],
};
function tabTone(st: State | null, tab: Tab): Gravity {
  return tab === 'status' ? toneOf(st?.health) : gravityOf(st?.alarms?.filter((a) => TAB_CODES[tab]?.includes(a.code)));
}

/** Aucune source sur le serveur : la vue garde sa disposition, sans valeur. */
const NONE: Source = { key: '', label: '–', kind: '2110', way: 'in', audio: [] };

/** L'image d'une source réelle dans le moniteur : la balise vidéo, et le rendu des outils d'image
 *  (LUT, tone mapping, fausses couleurs) au-dessus quand ils agissent. */
function LivePicture({ video, view, playing, has }: { video: React.RefObject<HTMLVideoElement | null>; view: View; playing: boolean; has: boolean }) {
  const graded = useRef<HTMLCanvasElement>(null);
  const on = useGrade(video, graded, { transfer: view.transfer ?? 'sdr', gamut: view.gamut ?? '709', toneMap: view.tmap, lut: view.lut, falseColor: view.fcolor }, has && playing);
  return (
    <>
      <video ref={video} playsInline className={`vb-pic-c vb-live-video${has ? '' : ' pr-hidden'}`} />
      {has && <canvas ref={graded} className={`vb-pic-c vb-live-graded${on ? '' : ' off'}`} aria-hidden="true" />}
    </>
  );
}

export function LiveInstrument({ src: srcIn, sources, types, states, dimDb, onSelect, bar, now: serverNow }: { src: Source | null; sources: Source[]; types?: Record<string, string>; states?: SourceStates; dimDb: number; onSelect: (key: string) => void; bar?: ReactNode; now: () => number }) {
  const src = srcIn ?? NONE;
  const modeAll = useMode();
  const mode = modeAll === 'replay' ? 'replay' : 'live';
  const live = mode === 'live' && !!srcIn;
  const [tab, setTab] = useState<Tab>(pickTab(q.get('tab')));
  const [sub, setSub] = useSub('network', SUB_IDS);
  const tick = useTick(500);
  // Les mesures par flux et par chemin (une par seconde, lues dès qu'elles sont faites), l'analyse de Probe (image, son, données), la machine.
  const flows = useLivePoll<Snap>(live ? `/api/instrument/flows?source=${enc(src.key)}` : null, 500, snapAge);
  const state = useLivePoll<State>(live ? `/api/analyze/state?source=${enc(src.key)}` : null, 250);
  const h5 = usePoll<History>(live ? `/api/analyze/history?source=${enc(src.key)}&range=300` : null, 2000);
  const runtime = usePoll<Runtime>(live ? '/api/instrument/runtime' : null, 10000);
  const logH = useLog(live ? src : null);
  // L'analyseur passif de Probe : l'arrivée de chaque paquet (le nuage du flux que Packet Flow
  // montre), ce qu'il lit dans les essences, les horloges PTP voisines, les services des widgets.
  const [cloud, setCloud] = useState(cloudWanted);
  useEffect(() => onCloudWanted(() => setCloud(cloudWanted())), []);
  const packets = usePackets(live ? src.key : null, tab === 'packet' ? cloud : null);
  const essences = useEssences(live ? src.key : null);
  const neighbors = useNeighbors(live && tab === 'network' && sub === 'timing');
  const [widgetSvcs, setWidgetSvcs] = useState<WidgetService[] | null>(null);
  useEffect(() => {
    if (live && tab === 'anc') void loadServices().then(setWidgetSvcs, () => setWidgetSvcs(null));
  }, [live, tab]);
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
    const a1 = ageOf(flows.fresh, tick);
    const a2 = ageOf(state.fresh, tick);
    // Une mesure du Core vieillie, ou un backend qui ne répond plus (même avant toute mesure).
    const age = Math.max(a1 ?? 0, a2 ?? 0);
    const down = !!flows.fresh.error && flows.fresh.receivedAt === null;
    const stale = down || (snap?.at != null && age > STALE_MS) || (state.fresh.receivedAt !== null && (a2 ?? 0) > STALE_MS);
    return { mode: 'live', src, snap: snap && snap.source === src.key ? snap : null, snaps: recordedSnaps(src.key), end: snap?.at ?? tick, stale, age: down ? null : age, runtime, st: state.data, h5 };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, player, flows, state, tick, runtime, h5, src]);
  const coreError = flows.fresh.error ?? (flows.data?.core && !flows.data.core.ok ? flows.data.core.error : null) ?? null;
  useEffect(() => setStaleness({ stale: ctx.stale, age: ctx.age, error: coreError }), [ctx.stale, ctx.age, coreError]);
  // Les vues suivent l'heure des mesures, dans le fuseau du serveur ; le PTP mesuré.
  useEffect(() => {
    sim.follow(mode === 'replay' ? replayPos : serverNow, mode !== 'replay');
    setZone(liveClock);
    return () => {
      sim.follow(null);
      setZone(null);
      setPtpFeed(null);
      setStaleness({ stale: false, age: null, error: null });
    };
  }, [mode, serverNow]);
  const nb = live ? neighbors.data : null;
  useEffect(() => setPtpFeed(livePtp(ctx.snap, ctx.snaps, nb)), [ctx.snap, ctx.snaps, nb]);
  // L'image et le son : la balise vidéo est partagée entre le moniteur et les scopes ; l'écoute
  // (casque, DIM) est celle de la barre d'écoute de la maquette.
  const video = useRef<HTMLVideoElement>(null);
  const ls = useListen();
  // L'image d'un seul chemin (2022-7) : reconstruite par Probe des paquets de ce chemin.
  const [paths, setPaths] = useState<Path>('Auto');
  const oneOk = capability('network.flows.iat', mode, runtime).status === 'available';
  const one = live && oneOk && flows.data?.source === src.key && flows.data.flows.some((f) => f.redundant) && paths !== 'Auto' ? (paths === 'Primary' ? '~1' : '~2') : '';
  const heard = { muted: !ls.on, volume: ls.dim ? 10 ** (dimDb / 20) : 1 };
  // Une source de son seul s'écoute brute, sans l'attente du lecteur vidéo.
  const picture = !!src.video || !src.audio.length;
  const liveSound = useSound(live && !picture && can('probe.listen') ? `/api/analyze/sound.ws?source=${enc(src.key)}` : null, heard);
  const videoMedia = useLive(video, live && picture ? `/api/analyze/live.ws?source=${enc(src.key + one)}&w=1280` : null, heard);
  const liveMedia = picture ? videoMedia : liveSound;
  const playing = liveMedia.state === 'playing';
  const played = usePlayedLevels(picture ? video : liveSound.player, picture ? state.data : liveSound.levels, playing);
  const st = live ? state.data : null;
  const levels = useMemo(() => (st?.soundless ? [] : (st?.audio?.levels ?? [])), [st]);
  const log = useMemo(() => (live ? logOf(logH, src) : []), [live, logH, src]);
  const pk = live && packets.data?.source === src.key ? packets.data : null;
  const ess = live && essences.data?.source === src.key ? essences.data : null;
  const svc = useMemo(
    () => liveService({ src, snap: ctx.snap, snaps: ctx.snaps, st, log, levels, played: st?.soundless ? undefined : played, now: ctx.end, pk, ess, widgets: widgetSvcs, off: states?.[src.key] === 'off', type: srcIn ? badgeOf(src, types) : undefined }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [src, ctx.snap, ctx.snaps, st, log, levels, ctx.end, pk, ess, widgetSvcs, states?.[src.key] === 'off', srcIn && badgeOf(src, types)],
  );
  useEffect(() => provideFrames(svc.id, (w) => grabVideo(video.current, w)), [svc.id]);
  const path: Path = svc.redundant ? paths : 'Primary';
  const [view, setView] = useState<View>(defaultView);
  const [full, setFull] = useState(false);
  // Les lignes ouvertes de Network › Flows : au départ, comme la maquette, le Secondary de la
  // vidéo (?open=<id,id>|none).
  const [openSet, setOpen] = useState<string[] | null>(() => (q.get('open') === null ? null : q.get('open') === 'none' ? [] : q.get('open')!.split(',')));
  const firstVideo = svc.flows.filter((f) => f.essence === 'video');
  const open = openSet ?? (firstVideo.find((f) => f.role === 'Secondary') ?? firstVideo[0] ? [(firstVideo.find((f) => f.role === 'Secondary') ?? firstVideo[0]).id] : []);
  const coreState = states?.[src.key];
  const srcMenu = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, sources.length ? sourceGroups(sources).flatMap(([type, l]) => [{ note: type }, ...l.map((s) => ({ label: `${nameOf(s)} · ${badgeOf(s, types)}`, icon: <i className={`pb-idle ${isIdle(states?.[s.key]) ? 'on' : ''}`} />, side: s.key === src.key ? '✓' : undefined, onClick: () => onSelect(s.key) }))]) : [{ note: t('No source') }]);
  };
  const scopes = capability('video.scopes', mode, runtime);
  const capCap = capability('network.capture', mode, runtime);
  const body = (() => {
    if (tab === 'status') {
      return (
        <div className="vb-scroll">
          <StatusView svc={svc} onEvents={() => (setTab('network'), setSub('events'))} extra={srcIn ? <SignalSections svc={svc} /> : undefined} />
        </div>
      );
    }
    if (tab === 'network') {
      return (
        <>
          <div className="vb-subhead">
            <SubTabs<Sub> items={SUBS.map(([id, label]) => ({ id, label }))} value={sub} onChange={setSub} />
          </div>
          <div className="vb-scroll">
            {sub === 'flows' &&
              (live && !ipSource(src) ? (
                <Legacy>
                  <TransportTab src={src} st={st} h5={h5} />
                </Legacy>
              ) : (
                <FlowsView key={svc.id} svc={svc} open={open} setOpen={setOpen} />
              ))}
            {sub === 'capture' && <LiveCapture svc={svc} cap={capCap} />}
            {sub === 'timing' && <TimingView key={svc.id} svc={svc} />}
            {sub === 'events' && <EventsView svc={svc} />}
            {sub === 'history' && <HistoryView key={svc.id} svc={svc} />}
          </div>
        </>
      );
    }
    if (tab === 'packet') return <PacketFlowView key={svc.id} svc={svc} off={srcIn && !ipSource(src) ? (NOT_IP[src.kind] ?? 'No IP flow') : undefined} />;
    if (tab === 'video') return <VideoTab svc={svc} path={path} view={view} setView={setView} off={scopes.status === 'available' ? undefined : (scopes.reason ?? 'Unavailable')} />;
    if (tab === 'audio') return <AudioTab svc={svc} />;
    return <AncTab svc={svc} />;
  })();
  return (
    <LiveContext.Provider value={ctx}>
      <div className={`vb vb-live${ctx.stale ? ' is-stale' : ''}${full ? ' is-full' : ''}`} data-provenance={mode === 'live' ? 'LIVE' : 'REPLAY'} data-stale={ctx.stale ? '1' : undefined}>
        <div className="vb-top">
          <div className="vb-svc">
            <button type="button" className="vb-svc-name" aria-haspopup="menu" onClick={srcMenu}>
              {mode === 'replay' && player ? player.rec.label : srcIn ? nameOf(src) : t('No source')}
              <ChevronDown size={15} />
            </button>
            <span>
              <Segmented<Path>
                className="vb-legs"
                value={path}
                onChange={setPaths}
                options={(['Auto', 'Primary', 'Secondary'] as Path[]).map((p) => ({ value: p, label: p, disabled: !svc.redundant && p !== 'Primary' }))}
              />
            </span>
            {live && can('probe.reset') && (
              <button type="button" className="vb-zero" title={t('Reset')} aria-label={t('Reset')} onClick={() => zero(src.key)}>
                <RotateCcw size={14} />
              </button>
            )}
          </div>
          <nav className="vb-tabs" role="tablist">
            {TABS.map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
                {label}
                {live && tabTone(st, id) !== 'ok' && <i className={`dot ${tabTone(st, id) === 'error' ? 'bad' : 'warn'}`} />}
              </button>
            ))}
          </nav>
        </div>
        <div className="vb-body">
          <aside className="vb-left">
            <Monitor
              svc={svc}
              path={path}
              view={view}
              setView={setView}
              full={full}
              setFull={setFull}
              picture={<LivePicture video={video} view={view} playing={playing} has={!!svc.video} />}
              noSignal={!playing || !!st?.settling || !!st?.disconnected}
              noSignalText={t(live && src.key ? previewText({ st, core: coreState, idle: isIdle(coreState) && src.way !== 'app', preview: liveMedia.state }) : 'No signal')}
              zebraOff="Zebra: not on the LIVE preview"
            />
          </aside>
          <main className="vb-right">
            <Guard key={`${svc.id}/${tab}`}>{body}</Guard>
          </main>
        </div>
        {bar}
      </div>
    </LiveContext.Provider>
  );
}
