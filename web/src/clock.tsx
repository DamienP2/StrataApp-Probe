// L'heure du serveur dans la barre du haut : son nom et son heure à l'image près (25 par seconde),
// dans son fuseau. L'écart avec l'horloge du navigateur est mesuré au serveur (aller-retour compté
// pour moitié), puis l'heure est redessinée à chaque image de l'écran (le texte posé en place,
// sans nouveau rendu de React).
import { useEffect, useRef } from 'react';
import { Clock } from 'lucide-react';
import { t } from '@strata/ui';
import { api } from './api';

const fmts = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string) {
  let f = fmts.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
      f = new Intl.DateTimeFormat('en-GB', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
    fmts.set(tz, f);
  }
  return f;
}

export function ServerClock({ name }: { name: string }) {
  const out = useRef<HTMLElement>(null);
  const offset = useRef(0);
  const tz = useRef<string>(Intl.DateTimeFormat().resolvedOptions().timeZone);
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
        if (me.timezone) tz.current = me.timezone;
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
  useEffect(() => {
    let raf = 0;
    let sec = -1;
    let hms = '';
    let last = '';
    const p = (n: number) => String(n).padStart(2, '0');
    const tick = () => {
      const ms = Date.now() + offset.current;
      const s = Math.floor(ms / 1000);
      if (s !== sec) {
        sec = s;
        hms = fmt(tz.current).format(new Date(s * 1000));
      }
      const text = `${hms}:${p(Math.floor((ms - s * 1000) / 40))}`;
      if (text !== last && out.current) out.current.textContent = last = text;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <span className="pb-ptp" title={t('Server time')}>
      <Clock size={13} /> {name || 'Strata'} <b ref={out} />
    </span>
  );
}
