// Les pièces communes des vues LIVE : formats (un tiret pour une mesure absente, jamais 0) et
// l'heure dans le fuseau du serveur.

export const DASH = '–';
const NB = '\u202f';
export const fmtCount = (n: number | null | undefined) => (n == null ? DASH : n.toLocaleString('en-US'));
export const fmtUs = (us: number | null | undefined, d = 1) => (us == null || !Number.isFinite(us) ? DASH : Math.abs(us) >= 1000 ? `${(us / 1000).toFixed(3)}${NB}ms` : `${us.toFixed(d)}${NB}µs`);

/** Le fuseau du serveur (celui de l'horloge de la barre du haut) ; sans lui, celui du navigateur. */
let zoned: Intl.DateTimeFormat | null = null;
let zonedDay: Intl.DateTimeFormat | null = null;
export function setLiveTimeZone(tz: string | null | undefined) {
  try {
    zoned = tz ? new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }) : null;
    zonedDay = tz ? new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }) : null;
  } catch {
    zoned = null;
    zonedDay = null;
  }
}
/** L'heure et la date d'un instant dans le fuseau du serveur (l'horloge des vues en LIVE). */
export function liveClock(t: number): { h: number; m: number; s: number; ms: number; date: string } {
  const c = localClock(t);
  const d = new Date(t);
  const date = zonedDay ? zonedDay.format(t) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { ...c, ms: ((t % 1000) + 1000) % 1000, date };
}
/** L'heure d'un instant (l'axe de temps et les heures des vues LIVE). */
export const localClock = (t: number) => {
  if (zoned) {
    const p = zoned.formatToParts(t);
    const g = (k: string) => Number(p.find((x) => x.type === k)?.value ?? 0);
    return { h: g('hour'), m: g('minute'), s: g('second') };
  }
  const d = new Date(t);
  return { h: d.getHours(), m: d.getMinutes(), s: d.getSeconds() };
};
export const hhmmssLocal = (t: number) => {
  const c = localClock(t);
  return [c.h, c.m, c.s].map((x) => String(x).padStart(2, '0')).join(':');
};
