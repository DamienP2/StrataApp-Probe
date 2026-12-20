// Les commandes communes des instruments vidéo, Strata : la barre du bas, l'œil du graticule,
// l'intensité de la trace, le choix Rec. 601 / 709 / 2020.
import type { ReactNode } from 'react';
import { Eye, EyeOff, Sun } from 'lucide-react';
import { Segmented } from '@strata/ui';
import type { Gamut } from '../demo';

/** Le bas d'un instrument : les choix au centre (R09, R10), l'intensité à droite. */
export function Bar({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <div className="vbv-bar">
      <div className="vbv-bar-c">{children}</div>
      {end && <div className="vbv-bar-e">{end}</div>}
    </div>
  );
}
/** L'œil : montrer ou masquer le graticule. */
export function EyeBtn({ on, set }: { on: boolean; set: (v: boolean) => void }) {
  return (
    <div className="st-segmented vbv-eye">
      <button type="button" className={on ? 'on' : ''} aria-pressed={on} title={on ? 'Hide graticule' : 'Show graticule'} aria-label="Graticule" onClick={() => set(!on)}>
        {on ? <Eye size={16} /> : <EyeOff size={16} />}
      </button>
    </div>
  );
}
/** L'intensité de la trace (¼ à 4, échelle logarithmique). */
export function Gain({ v, set }: { v: number; set: (v: number) => void }) {
  return (
    <label className="vbv-gain" title="Intensity">
      <Sun size={14} />
      <input type="range" min={-2} max={2} step={0.1} value={Math.log2(v)} aria-label="Intensity" onChange={(e) => set(Math.round(2 ** Number(e.target.value) * 100) / 100)} />
    </label>
  );
}
export function GamutSeg({ v, set }: { v: Gamut; set: (g: Gamut) => void }) {
  return (
    <Segmented<Gamut>
      className="vbv-seg"
      value={v}
      onChange={set}
      options={[
        { value: '601', label: 'Rec. 601' },
        { value: '709', label: 'Rec. 709' },
        { value: '2020', label: 'Rec. 2020' },
      ]}
    />
  );
}
