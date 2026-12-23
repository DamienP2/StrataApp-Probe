// Les sous-titres d'une source réelle : le service affiché et ce que Probe a décodé.
import { useEffect, useState } from 'react';
import type { CcLive, Service } from './demo';
import type { Cc } from './Monitor';
import { tcOf } from './sim';

/** L'heure d'une donnée : le timecode de la source, sinon son arrivée. */
export const ccTime = (r: { at: number; tc: string }) => r.tc || tcOf(r.at, 25).slice(0, 8);

/** Le service affiché : celui choisi ; sur une source réelle qui ne l'a pas, le premier présent. */
export function ccOf(svc: Service, cc: Cc): Cc {
  const has = svc.video?.cc ?? [];
  if (cc === 'off' || has.includes(cc)) return cc;
  return (svc.live && has[0]) || 'off';
}

/** Le journal d'un service, relu deux fois par seconde (null : rien à lire). */
export function useCcLive(svc: Service, mode: Exclude<Cc, 'off'> | null): CcLive | null {
  const [v, setV] = useState<{ of: string; log: CcLive | null } | null>(null);
  const of = svc.live?.ccLog && mode ? `${svc.id}|${mode}` : null;
  const read = svc.live?.ccLog;
  useEffect(() => {
    if (!of || !mode || !read) return;
    let on = true;
    let timer = 0;
    const go = async () => {
      const log = await read(mode);
      if (!on) return;
      setV({ of, log });
      timer = window.setTimeout(go, 500);
    };
    void go();
    return () => {
      on = false;
      clearTimeout(timer);
    };
    // `read` change à chaque rendu ; la source et le service suffisent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [of]);
  return v && v.of === of ? v.log : null;
}
