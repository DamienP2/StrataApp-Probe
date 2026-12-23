// La source DEMO : une horloge simulée partagée par toutes les vues et un hasard à graine.
// Chaque valeur est une fonction pure de (graine, clé, instant) : deux graphes qui lisent la même
// mesure au même instant voient la même chose, et un retour en arrière redonne les mêmes tracés.
// Paramètres d'adresse : ?at=<secondes depuis le départ> &paused (horloge figée) &seed=<n>.
import { useEffect, useRef, useState } from 'react';

const q = new URLSearchParams(location.search);

/** 17 décembre 2026, 10:15:43,8 à Paris (UTC+1) : la fenêtre de R01. */
export const EPOCH = Date.UTC(2026, 11, 17, 9, 15, 43, 800);
/** L'origine des index (secondes, cases de 80 ms) : 40 jours avant, à la seconde ronde, pour rester
 *  en entiers 32 bits. */
export const T0 = Math.floor(EPOCH / 1000) * 1000 - 40 * 86400_000;
/** Paris en décembre : la DEMO reste en heure d'hiver. */
export const TZ_MS = 3600_000;
export const SEED = Number(q.get('seed') ?? 440) | 0;

let base = EPOCH + Number(q.get('at') ?? 0) * 1000;
let wall = performance.now();
let paused = q.has('paused');
/** LIVE, REPLAY : l'heure des mesures (le serveur, la position de lecture) remplace l'horloge simulée. */
let follow: (() => number) | null = null;
let buffered = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((f) => f());

export const sim = {
  now: () => (follow ? follow() : paused ? base : base + (performance.now() - wall)),
  /** Les vues suivent l'heure des mesures réelles (null : l'horloge simulée de la DEMO). */
  follow(f: (() => number) | null, late = false) {
    follow = f;
    buffered = !!f && late;
    notify();
  },
  /** Des mesures réelles : les courbes défilent en continu (la DEMO garde ses pas). */
  get smooth() {
    return follow !== null;
  },
  /** LIVE : les mesures arrivent après leur instant, les courbes gardent un petit retard constant. */
  get buffered() {
    return buffered;
  },
  get paused() {
    return paused;
  },
  pause() {
    if (paused) return;
    base = sim.now();
    paused = true;
    notify();
  },
  play() {
    if (!paused) return;
    wall = performance.now();
    paused = false;
    notify();
  },
  seek(ms: number) {
    base = ms;
    wall = performance.now();
    notify();
  },
  onChange(f: () => void) {
    listeners.add(f);
    return () => void listeners.delete(f);
  },
};

// ---------- Hasard à graine ----------

/** Un nombre de [0, 1) tiré de (a, b, c) et de la graine : même entrée, même sortie. */
export function h32(a: number, b = 0, c = 0): number {
  let h = Math.imul((a | 0) ^ SEED ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h ^ (b | 0), 0xc2b2ae35);
  h ^= h >>> 16;
  h = Math.imul(h ^ (c | 0), 0x27d4eb2d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x165667b1);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

/** Une clé entière pour un nom. */
export function keyOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h | 0;
}

/** Un bruit lisse (0 à 1) le long de x. */
export function vnoise(key: number, x: number, ch = 0): number {
  const i = Math.floor(x);
  const f = x - i;
  const s = f * f * (3 - 2 * f);
  return h32(key, i, ch) * (1 - s) + h32(key, i + 1, ch) * s;
}

// ---------- L'heure affichée ----------

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
export interface Clock {
  h: number;
  m: number;
  s: number;
  ms: number;
  date: string;
}
/** LIVE, REPLAY : l'heure dans le fuseau du serveur (null : Paris, l'heure de la DEMO). */
let zone: ((ms: number) => Clock) | null = null;
export const setZone = (z: ((ms: number) => Clock) | null) => void (zone = z);
/** Les heures, minutes, secondes à Paris d'un instant simulé (ou dans le fuseau du serveur). */
export function clock(ms: number): Clock {
  if (zone) return zone(ms);
  const d = new Date(ms + TZ_MS);
  return { h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds(), ms: d.getUTCMilliseconds(), date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` };
}
export const hhmm = (ms: number) => {
  const c = clock(ms);
  return `${pad(c.h)}:${pad(c.m)}`;
};
export const hhmmss = (ms: number) => {
  const c = clock(ms);
  return `${pad(c.h)}:${pad(c.m)}:${pad(c.s)}`;
};
/** Le timecode (ST 12) : au-delà de 30 images/s, les images comptent par paires (0 à 24 en 50p). */
export const tcOf = (ms: number, fps: number) => {
  const c = clock(ms);
  const rate = fps > 30 ? fps / 2 : fps;
  return `${pad(c.h)}:${pad(c.m)}:${pad(c.s)}:${pad(Math.floor((c.ms / 1000) * rate))}`;
};

// ---------- Le battement commun ----------

type Frame = (now: number) => void;
const frames = new Set<Frame>();
let raf = 0;
function loop() {
  raf = requestAnimationFrame(loop);
  const now = sim.now();
  frames.forEach((f) => f(now));
}
/** `f` à chaque image de l'écran, avec l'instant simulé (le même pour tous dans une image). */
export function onFrame(f: Frame) {
  frames.add(f);
  if (!raf) raf = requestAnimationFrame(loop);
  return () => {
    frames.delete(f);
    if (!frames.size) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };
}

/** L'instant simulé, relu toutes les `period` ms (et à chaque pause, reprise ou saut). */
export function useNow(period = 250): number {
  const [now, setNow] = useState(sim.now);
  useEffect(() => {
    const tick = () => setNow(sim.now());
    const id = setInterval(tick, period);
    const off = sim.onChange(tick);
    return () => {
      clearInterval(id);
      off();
    };
  }, [period]);
  return now;
}

/** Un canevas redessiné à chaque image, à la taille de son élément et à la densité de l'écran. */
export function useCanvas(draw: (ctx: CanvasRenderingContext2D, w: number, h: number, now: number, el: HTMLCanvasElement) => void) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const fn = useRef(draw);
  fn.current = draw;
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    let w = 0;
    let h = 0;
    const size = () => {
      const r = cv.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      w = r.width;
      h = r.height;
      const pw = Math.round(w * dpr);
      const ph = Math.round(h * dpr);
      if (cv.width !== pw || cv.height !== ph) {
        cv.width = pw;
        cv.height = ph;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const ro = new ResizeObserver(size);
    ro.observe(cv);
    size();
    // Hors écran : rien n'est dessiné (l'onglet caché, lui, n'a pas de battement du tout).
    let seen = true;
    const io = new IntersectionObserver((e) => (seen = e[e.length - 1].isIntersecting));
    io.observe(cv);
    const off = onFrame((now) => {
      if (seen && w > 0 && h > 0) fn.current(ctx, w, h, now, cv);
    });
    return () => {
      off();
      io.disconnect();
      ro.disconnect();
    };
  }, []);
  return ref;
}

/** Une variable CSS de l'élément (en px). */
export function cssPx(el: Element, name: string, fallback: number): number {
  const v = parseFloat(getComputedStyle(el).getPropertyValue(name));
  return Number.isFinite(v) ? v : fallback;
}
export function cssColor(el: Element, name: string, fallback: string): string {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}
