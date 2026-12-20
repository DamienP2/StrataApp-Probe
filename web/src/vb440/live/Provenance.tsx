// La provenance des mesures, dans l'horloge de la barre du haut (celle des autres applis Strata) :
// en direct, le nom du serveur ; sinon DEMO ou REPLAY ; « Stale » avec l'âge quand une mesure
// LIVE n'est plus actuelle. Un clic : changer de source, enregistrer les mesures LIVE, ouvrir un
// enregistrement, le profil de capacités.
import { useRef, type MouseEvent } from 'react';
import { Pause, Play } from 'lucide-react';
import { openContextMenu, toast, type MenuEntry } from '@strata/ui';
import { sim } from '../sim';
import { ClockButton } from '../Shell';
import { MODE_LABEL, openReplay, parseRecording, recorded, replayEnd, replayPlay, replayPos, replaySeek, replayStart, saveRecording, setMode, staleText, usePlayer, useStaleness, type Mode } from './feed';
import { hhmmssLocal } from './parts';
import { activeProfile, saveProfile } from './capability';
import { catalog, type CapabilityProfile } from '../../probe/caps';

export function ProvenanceClock({ mode, server, source, label, now, tz, more }: { mode: Mode; server?: string; source?: string; label?: string; now?: () => number; tz?: string; more?: () => MenuEntry[] }) {
  const file = useRef<HTMLInputElement | null>(null);
  const s = useStaleness();
  const stale = mode === 'live' && s.stale;
  const menu = (e: MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const extra = more?.() ?? [];
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, [
      { label: 'LIVE', side: mode === 'live' ? '✓' : undefined, onClick: () => setMode('live') },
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
      <ClockButton name={mode === 'live' ? server || MODE_LABEL.live : MODE_LABEL[mode]} now={clock.now} tz={clock.tz} title={clock.title} stale={stale ? staleText(s.age) : null} onMenu={menu} />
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

/** En REPLAY, dans la barre du haut : la position, lecture / pause. Rien en LIVE (la barre des
 *  autres applis). */
export function LiveControls({ mode }: { mode: Exclude<Mode, 'demo'> }) {
  const p = usePlayer();
  if (mode !== 'replay' || !p) return null;
  return (
    <>
      <ReplayBar />
      <button type="button" className="st-icon-btn ghost" title={p.playing ? 'Pause' : 'Play'} aria-label={p.playing ? 'Pause' : 'Play'} onClick={() => replayPlay(!p.playing)}>
        {p.playing ? <Pause size={16} /> : <Play size={16} />}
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
