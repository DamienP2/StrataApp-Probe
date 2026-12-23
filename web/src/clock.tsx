// L'heure du serveur : l'écart avec l'horloge du navigateur, mesuré au serveur (aller-retour
// compté pour moitié), et son fuseau. L'horloge de la barre du haut l'affiche (le dessin est celui
// de la bibliothèque commune).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

export function useServerTime(): { now: () => number; tz: string | undefined } {
  const offset = useRef(0);
  const slew = useRef<{ at: number; used: number | null }>({ at: 0, used: null });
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
  // Un écart corrigé de quelques millisecondes se rattrape en douceur (2 %) : les courbes qui
  // défilent sur cette heure ne sautent pas.
  const now = useCallback(() => {
    const t = Date.now();
    const s = slew.current;
    const d = offset.current - (s.used ?? 0);
    const step = Math.max(0, t - s.at) * 0.02;
    s.used = s.used === null || Math.abs(d) > 2000 ? offset.current : s.used + Math.max(-step, Math.min(step, d));
    s.at = t;
    return t + s.used;
  }, []);
  return { now, tz };
}
