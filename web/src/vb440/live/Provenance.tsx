// La provenance des mesures, toujours visible au bout des onglets : LIVE, DEMO ou REPLAY, et
// « Stale » avec l'âge quand une mesure LIVE n'est plus actuelle. Un clic : changer de source,
// enregistrer les mesures LIVE, ouvrir un enregistrement.
import { useRef, type MouseEvent } from 'react';
import { ChevronDown, Pause, Play } from 'lucide-react';
import { Badge, openContextMenu, toast, type MenuEntry } from '@strata/ui';
import { DemoControls } from '../DemoInstrument';
import { MODE_LABEL, openReplay, parseRecording, recorded, replayEnd, replayPlay, replayPos, replaySeek, replayStart, saveRecording, setMode, usePlayer, type Mode } from './feed';
import { hhmmssLocal } from './parts';
import { activeProfile, saveProfile } from './capability';
import { catalog, type CapabilityProfile } from '../../probe/caps';

export function Provenance({ mode, stale, age, source, label, demoSvc, error }: { mode: Mode; stale?: boolean; age?: number | null; source?: string; label?: string; demoSvc?: string; error?: string | null }) {
  const file = useRef<HTMLInputElement | null>(null);
  const menu = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, [
      { label: 'LIVE', side: mode === 'live' ? '✓' : undefined, onClick: () => setMode('live') },
      { label: 'DEMO', side: mode === 'demo' ? '✓' : undefined, onClick: () => setMode('demo') },
      { label: 'REPLAY…', side: mode === 'replay' ? '✓' : undefined, onClick: () => file.current?.click() },
      'sep',
      { label: 'Save recording', disabled: mode !== 'live' || !source || !recorded(source), onClick: () => source && saveRecording(source, label ?? source) },
      ...(mode === 'live' ? profileMenu() : []),
    ]);
  };
  const tone = mode === 'live' ? (stale ? 'warn' : undefined) : 'accent';
  return (
    <span className="vb-prov" data-mode={mode} data-stale={stale ? '1' : undefined}>
      {mode === 'demo' && demoSvc && <DemoControls svcId={demoSvc} />}
      {mode === 'replay' && <ReplayBar />}
      {stale && (
        <span className="vb-prov-age" title={error ?? undefined}>
          Stale {age == null ? '' : age >= 60_000 ? `${Math.floor(age / 60_000)} min` : `${Math.floor(age / 1000)} s`}
        </span>
      )}
      <button type="button" className="vb-prov-btn" aria-haspopup="menu" aria-label="Source" onClick={menu}>
        <Badge tone={tone}>{MODE_LABEL[mode]}</Badge>
        <ChevronDown size={13} />
      </button>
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
      <button type="button" className="st-icon-btn ghost" aria-label={p.playing ? 'Pause' : 'Play'} title={p.playing ? 'Pause' : 'Play'} onClick={() => replayPlay(!p.playing)}>
        {p.playing ? <Pause size={15} /> : <Play size={15} />}
      </button>
      <input type="range" aria-label="Position" min={replayStart()} max={replayEnd()} step={1000} value={pos} onChange={(e) => replaySeek(Number(e.target.value))} />
      <span className="num">{hhmmssLocal(pos)}</span>
    </span>
  );
}
