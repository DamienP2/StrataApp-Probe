// L'heure du serveur : l'écart avec l'horloge du navigateur, mesuré au serveur (aller-retour
// compté pour moitié), et son fuseau. L'horloge de la barre du haut l'affiche (le dessin est celui
// de la bibliothèque commune).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

export function useServerTime(): { now: () => number; tz: string | undefined } {
  const offset = useRef(0);
  const [tz, setTz] = useState<string | undefined>(undefined);
  // L'écart avec le serveur et son fuseau : au départ, puis chaque minute.
  useEffect(() => {
    let alive = true;
    const measure = async () => {
      try {
        const t0 = Date.now();
        const me = await api<{ now?: number; timezone?: string | null }>('GET', '/api/me');
        const t1 = Date.now();
        if (!alive) return;
        if (me.now) offset.current = me.now - (t0 + t1) / 2;
        if (me.timezone) setTz(me.timezone);
      } catch {
        /* l'heure du navigateur en attendant */
      }
    };
    void measure();
    const id = setInterval(() => void measure(), 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);
  const now = useCallback(() => Date.now() + offset.current, []);
  return { now, tz };
}
