// La coquille de Probe, commune à la maquette et à l'appli : celle des autres applis Strata. En
// haut la barre de Strata (Probe, au centre le titre de la vue — logo, nom et type de la source —,
// à droite les commandes, l'horloge du serveur, le thème, l'utilisateur) ; à gauche le rail des
// vues (sonde, mosaïque, réglages dans le Core) ; la vue dans le reste. L'horloge porte la
// provenance des mesures quand elles ne sont pas en direct (DEMO, REPLAY, périmées) ; un clic
// ouvre son menu (source des mesures, enregistrement, profil).
import type { ComponentType, MouseEvent, ReactNode } from 'react';
import { ArrowUpRight, Moon, Sun } from 'lucide-react';
import { ServerClock, TopBar } from '@strata/ui';

export function ThemeButton({ light, onToggle, title }: { light: boolean; onToggle: () => void; title?: string }) {
  const label = title ?? (light ? 'Thème sombre' : 'Thème clair');
  return (
    <button type="button" className="st-icon-btn ghost" title={label} aria-label={label} onClick={onToggle}>
      {light ? <Moon size={16} /> : <Sun size={16} />}
    </button>
  );
}

/** L'horloge de la barre du haut : le serveur (ou la provenance des mesures) et l'heure. */
export function ClockButton({ name, now, tz, title, stale, onMenu }: { name: string; now?: () => number; tz?: string; title?: string; stale?: string | null; onMenu?: (e: MouseEvent<HTMLElement>) => void }) {
  return (
    <button type="button" className="vb-prov-btn" data-stale={stale ? '1' : undefined} aria-haspopup={onMenu ? 'menu' : undefined} aria-label={name} title={stale ?? title} onClick={onMenu}>
      <ServerClock name={stale ? `${name} · ${stale}` : name} now={now} tz={tz} title={stale ?? title} />
    </button>
  );
}

/** Le titre au centre de la barre du haut : le logo de la source, son nom, son type. */
export function ShellTitle({ logo, name, badge, badgeFirst }: { logo?: string; name: ReactNode; badge?: string; badgeFirst?: boolean }) {
  const b = badge ? <span className="st-badge">{badge}</span> : null;
  return (
    <div className="vb-title">
      {logo && <img className="vb-title-logo" src={logo} alt="" />}
      {badgeFirst && b}
      {name}
      {!badgeFirst && b}
    </div>
  );
}

export interface RailItem {
  id: string;
  label: string;
  icon: ComponentType<{ size?: number }>;
  on?: boolean;
  onClick?: () => void;
}

/** Le rail des vues, à gauche ; en bas, ce qui sort de l'appli (réglages dans le Core). */
export function Rail({ items, out }: { items: RailItem[]; out?: RailItem | null }) {
  return (
    <aside className="vb-rail" aria-label="Views">
      {items.map(({ id, label, icon: Icon, on, onClick }) => (
        <button key={id} type="button" className={on ? 'on' : ''} aria-current={on || undefined} title={label} aria-label={label} onClick={onClick}>
          <Icon size={19} />
        </button>
      ))}
      <span className="vb-rail-fill" />
      {out && (
        <>
          <span className="vb-rail-sep" />
          <button type="button" className="vb-rail-out" title={out.label} aria-label={out.label} onClick={out.onClick}>
            <out.icon size={18} />
            <ArrowUpRight size={10} className="vb-out" />
          </button>
        </>
      )}
    </aside>
  );
}

export function InstrumentShell({ title, controls, theme, clock, user, rail, children }: { title?: ReactNode; controls: ReactNode; theme: ReactNode; clock: ReactNode; user?: ReactNode; rail?: ReactNode; children: ReactNode }) {
  return (
    <div className="vb-app">
      <TopBar
        module="Probe"
        end={
          <>
            {controls}
            {clock}
            {theme}
            {user}
          </>
        }
      >
        {title}
      </TopBar>
      <div className="vb-frame">
        {rail}
        <div className="vb-main">{children}</div>
      </div>
    </div>
  );
}
