// L'écoute d'une source de son seul : le son brut de Probe (/api/analyze/sound.ws) joué par Web
// Audio dès qu'il arrive. Un lecteur vidéo garde une demi-seconde d'avance ; ici, juste de quoi
// absorber l'irrégularité du réseau, mesurée au fil de l'eau.
import { useEffect, useRef, useState } from 'react';
import type { LiveLevels, LiveState } from './live';

const RATE = 48000;
const [LEAST, MOST, STEP] = [0.04, 0.4, 0.02];

/** Quand jouer chaque bloc : à la suite du précédent, avec le moins d'avance possible. */
export class Jitter {
  /** L'avance gardée ; un trou l'augmente, 20 s sans trou la réduisent. */
  cushion = LEAST;
  /** La fin du dernier bloc prévu (horloge audio). */
  end = 0;
  private low = Infinity;
  private since = 0;
  private calm = 0;

  /** L'instant où jouer un bloc de `dur` s arrivé à `now` ; null : jeté (du retard à rendre). */
  plan(now: number, dur: number): number | null {
    if (this.end < now) {
      // Un trou (ou le départ) : on repart avec l'avance voulue.
      if (this.end) this.cushion = Math.min(MOST, this.cushion + STEP);
      this.end = now + this.cushion;
      this.low = Infinity;
      this.since = this.calm = now;
    }
    const ahead = this.end - now;
    this.low = Math.min(this.low, ahead);
    if (now - this.calm > 20) {
      this.cushion = Math.max(LEAST, this.cushion - STEP);
      this.calm = now;
    }
    if (now - this.since > 1) {
      // Même au plus bas depuis une seconde, plus d'avance qu'il n'en faut : un bloc de moins.
      const extra = this.low - this.cushion;
      if (extra > 0.03) {
        this.low -= dur;
        return null;
      }
      this.low = Infinity;
      this.since = now;
    }
    const at = this.end;
    this.end += dur;
    return at;
  }
}

/** Le son de `url` : muet, seuls ses niveaux arrivent. `player.current.currentTime` : ce qu'on
 * entend, en secondes sur l'index de la source (l'horloge des niveaux). */
export function useSound(url: string | null, sound: { muted: boolean; volume: number }) {
  const [state, setState] = useState<LiveState>('connecting');
  const [levels, setLevels] = useState<LiveLevels | null>(null);
  const want = useRef(sound);
  want.current = sound;
  const out = useRef<{ ctx: AudioContext; gain: GainNode } | null>(null);
  const jitter = useRef(new Jitter());
  /** Le dernier bloc : son index, et quand il joue (null : pas joué). */
  const last = useRef<{ index: number; at: number | null }>({ index: 0, at: null });
  const [player] = useState(() => ({
    current: {
      get currentTime() {
        const { index, at } = last.current;
        const c = out.current?.ctx;
        return index / RATE - (at === null || !c ? 0 : at - c.currentTime + (c.outputLatency || 0));
      },
    },
  }));

  // Le casque : le contexte audio s'ouvre au premier besoin, et attend un geste s'il le faut.
  useEffect(() => {
    if (sound.muted || !url) {
      void out.current?.ctx.suspend();
      return;
    }
    if (!out.current) {
      const ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
      const gain = ctx.createGain();
      gain.connect(ctx.destination);
      out.current = { ctx, gain };
    }
    const { ctx } = out.current;
    const wake = () => void ctx.resume();
    wake();
    addEventListener('pointerdown', wake, true);
    addEventListener('keydown', wake, true);
    return () => {
      removeEventListener('pointerdown', wake, true);
      removeEventListener('keydown', wake, true);
    };
  }, [sound.muted, url]);
  useEffect(() => {
    if (out.current) out.current.gain.gain.value = Math.min(1, Math.max(0, sound.volume)) ** 2;
  }, [sound.volume, sound.muted, url]);
  useEffect(
    () => () => {
      void out.current?.ctx.close();
      out.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!url) return;
    let dead = false;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let late: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    /** Coupé juste avant ce bloc (jeté, perdu) : il entre en 2 ms, sans claquement. */
    let cut = true;
    let seen = false;
    const nodes = new Set<AudioBufferSourceNode>();
    const quiet = () => {
      nodes.forEach((n) => n.stop());
      nodes.clear();
      jitter.current.end = 0;
      last.current.at = null;
      cut = true;
    };
    const block = (data: ArrayBuffer) => {
      const index = Number(new DataView(data).getBigUint64(0, true));
      const pcm = new Int16Array(data, 8);
      const n = pcm.length / 2;
      const missed = seen ? index - last.current.index - n : 0;
      seen = true;
      const o = out.current;
      if (!o || want.current.muted || o.ctx.state !== 'running') {
        if (last.current.at !== null) quiet();
        last.current = { index, at: null };
        return;
      }
      if (missed) cut = true;
      const at = jitter.current.plan(o.ctx.currentTime, n / RATE);
      if (at === null) {
        cut = true;
        last.current = { index, at: jitter.current.end - n / RATE };
        return;
      }
      const buf = o.ctx.createBuffer(2, n, RATE);
      for (let c = 0; c < 2; c++) {
        const d = buf.getChannelData(c);
        for (let i = 0; i < n; i++) d[i] = (pcm[i * 2 + c] / 32768) * (cut && i < 96 ? i / 96 : 1);
      }
      cut = false;
      const node = o.ctx.createBufferSource();
      node.buffer = buf;
      node.connect(o.gain);
      node.onended = () => nodes.delete(node);
      node.start(at);
      nodes.add(node);
      last.current = { index, at };
    };
    const run = () => {
      const to = new URL(url, location.href);
      to.protocol = to.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(to);
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (e: MessageEvent<string | ArrayBuffer>) => {
        if (dead) return;
        if (typeof e.data === 'string') {
          setLevels({ frames: (JSON.parse(e.data) as LiveLevels).frames, clock: [[0, 0]] });
          return;
        }
        tries = 0;
        clearTimeout(late);
        late = setTimeout(() => setState('waiting'), 3000);
        setState('playing');
        block(e.data);
      };
      ws.onclose = () => {
        if (dead) return;
        seen = false;
        late ??= setTimeout(() => setState('waiting'), 3000);
        retry = setTimeout(run, Math.min(1500, 100 * 2 ** tries++));
      };
    };
    setState('connecting');
    run();
    return () => {
      dead = true;
      clearTimeout(retry);
      clearTimeout(late);
      ws?.close();
      quiet();
      setLevels(null);
    };
  }, [url]);

  return { state, levels, player };
}
