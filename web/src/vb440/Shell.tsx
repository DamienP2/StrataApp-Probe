// La coquille de la vue instrument, commune à la maquette et à Probe : la barre du haut de Strata
// (Probe, deux commandes, le thème, l'horloge) puis la vue. L'horloge porte la provenance des
// mesures (DEMO, LIVE, REPLAY) ; un clic ouvre son menu (source, enregistrement, profil, vues).
// La maquette est cette coquille sur la source DEMO : rien ne s'ajoute à côté dans Probe.
import type { MouseEvent, ReactNode } from 'react';
import { Moon, Sun } from 'lucide-react';
import { ServerClock, TopBar } from '@strata/ui';

export function ThemeButton({ light, onToggle, title }: { light: boolean; onToggle: () => void; title?: string }) {
  const label = title ?? (light ? 'Thème sombre' : 'Thème clair');
  return (
    <button type="button" className="st-icon-btn ghost" title={label} aria-label={label} onClick={onToggle}>
      {light ? <Moon size={16} /> : <Sun size={16} />}
    </button>
  );
}

/** L'horloge de la barre du haut : la provenance (son nom) et l'heure des mesures. */
export function ClockButton({ name, now, tz, title, stale, onMenu }: { name: string; now?: () => number; tz?: string; title?: string; stale?: string | null; onMenu?: (e: MouseEvent<HTMLElement>) => void }) {
  return (
    <button type="button" className="vb-prov-btn" data-stale={stale ? '1' : undefined} aria-haspopup={onMenu ? 'menu' : undefined} aria-label={name} title={stale ?? title} onClick={onMenu}>
      <ServerClock name={stale ? `${name} · ${stale}` : name} now={now} tz={tz} title={stale ?? title} />
    </button>
  );
}

export function InstrumentShell({ controls, theme, clock, children }: { controls: ReactNode; theme: ReactNode; clock: ReactNode; children: ReactNode }) {
  return (
    <div className="vb-app">
      <TopBar
        module="Probe"
        end={
          <>
            {controls}
            {theme}
            {clock}
          </>
        }
      />
      {children}
    </div>
  );
}
