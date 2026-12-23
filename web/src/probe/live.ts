// La sonde en temps réel : le MP4 fragmenté du Core (/api/analyze/live.mp4) joué dans une balise
// vidéo par MediaSource, comme LiveCut. Le son part tout seul : les navigateurs le refusent tant
// qu'on n'a rien touché à la page, la vidéo démarre alors muette et le son revient au premier
// clic ou à la première touche. La lecture ne saute jamais tant que le flux continue : un retard
// qui s'est installé (le réseau) se résorbe en lisant à peine plus vite (0,5 % au plus, hauteur
// du son gardée : inaudible) ; un trou dans ce qui est reçu est enjambé. Un saut seulement sur une
// vraie rupture (plus de 6 s de retard). Le serveur ne prend jamais d'avance sur le temps réel.
import { useEffect, useRef, useState, type RefObject } from 'react';

export type LiveState = 'connecting' | 'playing' | 'waiting';

const TARGET = 0.5;
/** Ce qu'il faut d'avance pour démarrer (ou repartir) : de quoi absorber la gigue. */
const START = 0.3;
/** Une coupure plus courte ne se dit pas : la dernière image reste, le flux repart. */
const GRACE = 3000;
/** Rien de neuf dans le tampon depuis ce temps : le flux est mort, on le rouvre. */
const DEAD = 4000;

/** La dernière image jouée, gardée à l'écran pendant que le flux repart. */
function keepPicture(v: HTMLVideoElement) {
  if (!v.videoWidth || v.readyState < 2) return;
  const c = document.createElement('canvas');
  [c.width, c.height] = [v.videoWidth, v.videoHeight];
  c.getContext('2d')?.drawImage(v, 0, 0);
  v.poster = c.toDataURL('image/jpeg', 0.9);
}

export function useLive(video: RefObject<HTMLVideoElement | null>, url: string | null, sound: { muted: boolean; volume: number }): { state: LiveState; lag: number | null; blocked: boolean } {
  const [state, setState] = useState<LiveState>('connecting');
  const [lag, setLag] = useState<number | null>(null);
  const [blocked, setBlocked] = useState(false);
  const want = useRef(sound);
  want.current = sound;

  // Le volume et le muet, appliqués aussitôt.
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.volume = Math.min(1, Math.max(0, sound.volume)) ** 2;
    if (!blocked) v.muted = sound.muted;
  }, [video, sound.muted, sound.volume, blocked]);

  // Le son refusé : il revient au premier geste.
  useEffect(() => {
    if (!blocked) return;
    const wake = () => {
      const v = video.current;
      if (!v) return;
      v.muted = want.current.muted;
      v.play().then(() => setBlocked(false), () => {});
    };
    addEventListener('pointerdown', wake, true);
    addEventListener('keydown', wake, true);
    return () => {
      removeEventListener('pointerdown', wake, true);
      removeEventListener('keydown', wake, true);
    };
  }, [blocked, video]);

  useEffect(() => {
    const v = video.current;
    if (!v || !url) return;
    let dead = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let ctl: AbortController | null = null;
    let objectUrl = '';
    let late: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    let had = false;
    const start = () => {
      v.muted = want.current.muted;
      v.play().then(
        () => setBlocked(false),
        () => {
          // Pas encore de geste sur la page : muette d'abord.
          v.muted = true;
          setBlocked(!want.current.muted);
          v.play().catch(() => {});
        },
      );
    };
    const again = () => {
      if (dead) return;
      late ??= setTimeout(() => setState('waiting'), had ? GRACE : 0);
      // Aussitôt d'abord, puis de moins en moins vite.
      retry = setTimeout(() => void run(), Math.min(1500, 100 * 2 ** tries++));
    };
    const run = async () => {
      if (!had) setState('connecting');
      ctl = new AbortController();
      let res: Response;
      try {
        res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: ctl.signal });
      } catch {
        return again();
      }
      if (dead) return;
      const codecs = res.headers.get('x-codecs') ?? '';
      if (!res.ok || !res.body || !codecs) return again();
      const kind = codecs.includes('avc1') ? 'video' : 'audio';
      const mime = `${kind}/mp4; codecs="${codecs}"`;
      const MS: typeof MediaSource | undefined = (window as unknown as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource ?? window.MediaSource;
      if (!MS || !MS.isTypeSupported(mime)) return again();
      const ms = new MS();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = URL.createObjectURL(ms);
      keepPicture(v);
      v.disableRemotePlayback = true;
      v.preservesPitch = true;
      v.src = objectUrl;
      await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
      if (dead) return;
      const sb = ms.addSourceBuffer(mime);
      const queue: Uint8Array[] = [];
      let fed = performance.now();
      // Le plus petit retard sur les 4 dernières secondes : c'est lui qui dit si la latence a
      // vraiment grossi (le retard instantané monte et descend avec les paquets).
      let lowest = Infinity;
      let since = performance.now();
      const pump = () => {
        if (sb.updating || !queue.length) return;
        try {
          sb.appendBuffer(queue.shift() as BufferSource);
        } catch {
          // Le lecteur ne prend plus rien (image illisible, mémoire pleine) : un nouveau.
          queue.length = 0;
          ctl?.abort();
        }
      };
      sb.addEventListener('updateend', () => {
        // La source a changé entre-temps : ce tampon n'est plus celui de la page.
        if (ms.readyState !== 'open') return;
        const b = sb.buffered;
        if (b.length) {
          const s0 = b.start(0);
          const end = b.end(b.length - 1);
          if (v.currentTime - s0 > 20) {
            sb.remove(s0, v.currentTime - 5);
            return;
          }
          // Arrêtée dans un trou de ce qui est reçu : à la suite, au début de la plage d'après.
          const t = v.currentTime;
          let inside = false;
          let after = -1;
          for (let i = 0; i < b.length; i++) {
            if (t >= b.start(i) && t < b.end(i) - 0.05) inside = true;
            else if (after < 0 && b.start(i) > t) after = b.start(i);
          }
          if (!inside && after >= 0 && after - t < 2) v.currentTime = after + 0.01;
          const l = end - v.currentTime;
          lowest = Math.min(lowest, l);
          const now = performance.now();
          if (l > 6) {
            // Une vraie rupture : on repart près du direct.
            v.currentTime = Math.max(s0, end - TARGET);
            lowest = Infinity;
            since = now;
            v.playbackRate = 1;
          } else if (now - since > 4000) {
            // Le retard le plus bas sur 4 s dit s'il s'est installé : lu un peu plus vite tant
            // qu'il dépasse la cible, à vitesse normale sinon.
            const extra = lowest - TARGET;
            v.playbackRate = extra > 0.25 ? 1 + Math.min(0.005, 0.002 + extra * 0.002) : 1;
            lowest = Infinity;
            since = now;
          }
          setLag(Math.round(l * 1000) / 1000);
          if (v.paused && l > START) start();
          fed = performance.now();
          clearTimeout(late);
          late = undefined;
          tries = 0;
          had = true;
          setState('playing');
        }
        pump();
      });
      const reader = res.body.getReader();
      const watch = setInterval(() => performance.now() - fed > DEAD && ctl?.abort(), 1000);
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch {
          break;
        }
        if (chunk.done || dead) break;
        queue.push(chunk.value);
        pump();
      }
      clearInterval(watch);
      again();
    };
    void run();
    return () => {
      dead = true;
      clearTimeout(retry);
      clearTimeout(late);
      ctl?.abort();
      v.removeAttribute('src');
      v.removeAttribute('poster');
      v.load();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setLag(null);
    };
  }, [video, url]);

  return { state, lag, blocked };
}
