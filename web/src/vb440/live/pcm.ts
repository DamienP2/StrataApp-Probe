// Le son mesuré d'une source réelle, tel quel (float32, 48 kHz) : /api/analyze/audio.ws, ouvert
// tant qu'une vue le lit, refermé ensuite. Les paquets arrivent 25 fois par seconde ; la lecture
// avance avec l'horloge de la page, un peu derrière, pour un tracé fluide à chaque image.
const SIZE = 1 << 16;
/** La réserve gardée derrière la dernière arrivée (échantillons) : la gigue du réseau. */
const BEHIND = 48 * 90;
const IDLE = 2000;

export class PcmRing {
  private a = new Float32Array(SIZE);
  private b = new Float32Array(SIZE);
  end = 0;
  private head = 0;
  private at = 0;
  private fed = -Infinity;

  /** Des échantillons entrelacés (gauche, droite). */
  push(x: Float32Array, now: number) {
    for (let i = 0; i + 1 < x.length; i += 2) {
      const k = this.end++ % SIZE;
      this.a[k] = x[i];
      this.b[k] = x[i + 1];
    }
    this.fed = now;
  }

  /** Les `n` échantillons joués à l'instant `now` ; null : rien reçu depuis une seconde. */
  read(n: number, now: number): [Float32Array, Float32Array] | null {
    if (now - this.fed > 1000 || this.end < n) return null;
    this.head += (now - this.at) * 48;
    this.at = now;
    // Trop loin, ou en avance sur ce qui est reçu : recalé.
    if (this.head > this.end || this.head < this.end - 4 * BEHIND) this.head = Math.max(n, this.end - BEHIND);
    const h = Math.max(n, Math.floor(this.head));
    const l = new Float32Array(n);
    const r = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const k = (h - n + i) % SIZE;
      l[i] = this.a[k];
      r[i] = this.b[k];
    }
    return [l, r];
  }
}

interface Feed {
  ring: PcmRing;
  ws: WebSocket | null;
  used: number;
  retry: number;
}
const feeds = new Map<string, Feed>();
let sweep = 0;

function open(key: string, url: string, f: Feed) {
  const ws = new WebSocket(url);
  f.ws = ws;
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e: MessageEvent<ArrayBuffer>) => f.ring.push(new Float32Array(e.data), performance.now());
  ws.onclose = () => {
    f.ws = null;
    f.retry = performance.now() + 1000;
    if (feeds.get(key) !== f) return;
    f.ring = new PcmRing();
  };
}

/** Les `n` derniers échantillons de deux canaux (0 = le premier) d'une source. */
export function livePcm(source: string, a: number, b: number, n: number): [Float32Array, Float32Array] | null {
  const now = performance.now();
  const key = `${source}|${a}|${b}`;
  let f = feeds.get(key);
  if (!f) feeds.set(key, (f = { ring: new PcmRing(), ws: null, used: now, retry: 0 }));
  f.used = now;
  if (!f.ws && now >= f.retry) {
    const u = new URL(`/api/analyze/audio.ws?source=${encodeURIComponent(source)}&loud=${a + 1},${b + 1}`, location.href);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    open(key, u.href, f);
  }
  sweep ||= window.setInterval(() => {
    for (const [k, x] of feeds)
      if (performance.now() - x.used > IDLE) {
        feeds.delete(k);
        x.ws?.close();
      }
    if (!feeds.size) {
      clearInterval(sweep);
      sweep = 0;
    }
  }, 1000);
  return f.ring.read(n, now);
}
