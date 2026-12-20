// La provenance des mesures, dans l'horloge de la barre du haut (comme la maquette) : son nom dit
// LIVE, DEMO ou REPLAY, et « Stale » avec l'âge quand une mesure LIVE n'est plus actuelle. Un
// clic : changer de source, enregistrer les mesures LIVE, ouvrir un enregistrement, le profil de
// capacités, puis ce que l'appli ajoute (vues, réglages, compte).
import { useRef, type MouseEvent } from 'react';
import { Pause, Play, Zap } from 'lucide-react';
import { openContextMenu, toast, type MenuEntry } from '@strata/ui';
import { sim } from '../sim';
import { ClockButton } from '../Shell';
import { MODE_LABEL, openReplay, parseRecording, recorded, replayEnd, replayPlay, replayPos, replaySeek, replayStart, saveRecording, setMode, staleText, usePlayer, useStaleness, type Mode } from './feed';
import { hhmmssLocal } from './parts';
import { activeProfile, saveProfile } from './capability';
import { catalog, type CapabilityProfile } from '../../probe/caps';

export function ProvenanceClock({ mode, source, label, now, tz, more }: { mode: Mode; source?: string; label?: string; now?: () => number; tz?: string; more?: () => MenuEntry[] }) {
  const file = useRef<HTMLInputElement | null>(null);
  const s = useStaleness();
  const stale = mode === 'live' && s.stale;
  const menu = (e: MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const extra = more?.() ?? [];
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, [
      { label: 'LIVE', side: mode === 'live' ? '✓' : undefined, onClick: () => setMode('live') },
      { label: 'DEMO', side: mode === 'demo' ? '✓' : undefined, onClick: () => setMode('demo') },
      { label: 'REPLAY…', side: mode === 'replay' ? '✓' : undefined, onClick: () => file.current?.click() },
      'sep',
      { label: 'Save recording', disabled: mode !== 'live' || !source || !recorded(source), onClick: () => source && saveRecording(source, label ?? source) },
      ...(mode === 'live' ? profileMenu() : []),
      ...(extra.length ? ['sep' as const, ...extra] : []),
    ]);
  };
  const clock = mode === 'demo' ? { now: sim.now, tz: 'Europe/Paris', title: 'Heure simulée' } : mode === 'replay' ? { now: replayPos, tz, title: 'Recording' } : { now, tz, title: s.error ?? 'Server time' };
  return (
    <span className="vb-prov" data-mode={mode} data-stale={stale ? '1' : undefined}>
      <ClockButton name={MODE_LABEL[mode]} now={clock.now} tz={clock.tz} title={clock.title} stale={stale ? staleText(s.age) : null} onMenu={menu} />
      <input
        ref={file}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          void f.text().then((t) => {
            try {
              openReplay(parseRecording(t));
            } catch (err) {
              toast(err instanceof Error ? err.message : String(err), 'error');
            }
          });
        }}
      />
    </span>
  );
}

/** Les deux commandes de la barre du haut hors DEMO, à la place des incidents et de la pause :
 *  en REPLAY, lecture / pause et la position ; en LIVE, désactivées (le motif au survol). */
export function LiveControls({ mode }: { mode: Exclude<Mode, 'demo'> }) {
  const p = usePlayer();
  const replay = mode === 'replay' && !!p;
  return (
    <>
      {replay && <ReplayBar />}
      <button type="button" className="st-icon-btn ghost" disabled title="Incidents: DEMO only" aria-label="Incidents">
        <Zap size={16} />
      </button>
      <button type="button" className="st-icon-btn ghost" disabled={!replay} title={replay ? (p.playing ? 'Pause' : 'Play') : 'LIVE: always running'} aria-label={replay && p.playing ? 'Pause' : 'Play'} onClick={() => replay && replayPlay(!p.playing)}>
        {replay && p.playing ? <Pause size={16} /> : <Play size={16} />}
      </button>
    </>
  );
}

/** Le profil de capacités actif : le document de référence et les options (administrateurs). */
function profileMenu(): MenuEntry[] {
  const p = activeProfile();
  const save = (n: CapabilityProfile) => void saveProfile(n).catch((e) => toast(e instanceof Error ? e.message : String(e), 'error'));
  return [
    'sep',
    { note: 'Profile' },
    ...catalog.profiles.map((d) => ({ label: d.document === 'TECH_SPECS' ? `Datasheet ${d.date}` : d.label, side: p.document === d.id ? '✓' : undefined, onClick: () => save({ ...p, document: d.id }) })),
    'sep' as const,
    ...catalog.options
      .filter((o) => !o.base)
      .map((o) => ({ label: o.id, side: p.options.includes(o.id) ? '✓' : undefined, onClick: () => save({ ...p, options: p.options.includes(o.id) ? p.options.filter((x) => x !== o.id) : [...p.options, o.id] }) })),
  ];
}

function ReplayBar() {
  const p = usePlayer();
  if (!p) return null;
  const pos = replayPos();
  return (
    <span className="vb-replay">
      <input type="range" aria-label="Position" min={replayStart()} max={replayEnd()} step={1000} value={pos} onChange={(e) => replaySeek(Number(e.target.value))} />
      <span className="num">{hhmmssLocal(pos)}</span>
    </span>
  );
}
