// Ce que la coquille LIVE / REPLAY donne à ses vues : la mesure courante et son historique, la
// fraîcheur, ce que la machine permet, l'état de l'analyse de Probe (LIVE seulement).
import { createContext, useContext } from 'react';
import type { History, Source, State } from '../../probe/parts';
import type { Runtime } from './capability';
import type { Mode, Snap } from './feed';

export interface LiveCtx {
  mode: Exclude<Mode, 'demo'>;
  src: Source;
  snap: Snap | null;
  /** Les mesures gardées, les plus anciennes d'abord (jusqu'à `end`). */
  snaps: Snap[];
  /** La fin des courbes (horloge des mesures) : la dernière mesure en LIVE, la position en REPLAY. */
  end: number;
  /** La mesure n'est plus actuelle (backend coupé, Core muet) ; son âge (ms). */
  stale: boolean;
  age: number | null;
  runtime: Runtime | null;
  /** L'analyse de Probe (image, son, données, alarmes) ; null en REPLAY. */
  st: State | null;
  h5: History | null;
}

export const LiveContext = createContext<LiveCtx | null>(null);
export function useLiveCtx(): LiveCtx {
  const c = useContext(LiveContext);
  if (!c) throw new Error('no LIVE context');
  return c;
}
