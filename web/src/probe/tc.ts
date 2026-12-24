// Le timecode d'une source, lu quelques fois par seconde, avance image par image entre deux
// lectures : à la cadence de la source, ramené en douceur sur chaque lecture. Il se fige quand la
// source ne le change plus, et saute avec elle.
import { createElement, useEffect, useRef } from 'react';

const DROP = (n: number) => Math.round(n / 15);

/** Le n° d'image d'un timecode (null : illisible) ; `n` images par seconde. `;` : images sautées. */
export function tcFrames(tc: string, n: number): number | null {
  const m = /^(\d\d):(\d\d):(\d\d)([:;.])(\d\d)$/.exec(tc);
  if (!m) return null;
  const [h, mi, s, f] = [m[1], m[2], m[3], m[5]].map(Number);
  const min = h * 60 + mi;
  return (min * 60 + s) * n + f - (m[4] === ';' ? DROP(n) * (min - Math.floor(min / 10)) : 0);
}

export function tcText(frames: number, n: number, drop: boolean): string {
  const d = drop ? DROP(n) : 0;
  const day = 86400 * n - d * 1296;
  let f = ((Math.floor(frames) % day) + day) % day;
  if (d) {
    const ten = 600 * n - 9 * d;
    const one = 60 * n - d;
    const rest = f % ten;
    f += 9 * d * Math.floor(f / ten) + (rest >= 60 * n ? d * (1 + Math.floor((rest - 60 * n) / one)) : 0);
  }
  const p = (v: number) => String(v).padStart(2, '0');
  const s = Math.floor(f / n);
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}${drop ? ';' : ':'}${p(f % n)}`;
}

/** La cadence d'un format écrit (« 1080i50 », « 720p59.94 ») en images par seconde. */
export function fpsOf(format?: string | null): number {
  const m = /([ip])(\d+(?:\.\d+)?)/.exec(format ?? '');
  if (!m) return 25;
  return m[1] === 'i' && Number(m[2]) > 30 ? Number(m[2]) / 2 : Number(m[2]);
}

export class TcClock {
  private read: string | null = null;
  /** La lecture, en images, et l'instant où elle vaut. */
  private base = 0;
  private at = 0;
  private seen = 0;
  /** Le temps habituel entre deux lectures différentes. */
  private gap = 500;
  private shown = -Infinity;

  text(read: string | null, fps: number, now: number): string | null {
    // Au-delà de 30 images/s, le timecode compte par paires.
    const rate = fps > 30 ? fps / 2 : fps;
    const n = Math.round(rate);
    const frames = read === null ? null : tcFrames(read, n);
    if (read === null || frames === null) {
      this.read = null;
      return read;
    }
    const at = (t: number) => this.base + ((t - this.at) / 1000) * rate;
    if (read !== this.read) {
      const off = this.read === null ? Infinity : frames - at(now);
      // Loin de ce qu'on attendait, ou reprise après un arrêt : on s'y pose.
      if (Math.abs(off) > n || now - this.seen > this.hold()) {
        this.base = frames;
        this.shown = -Infinity;
      } else {
        this.base = at(now) + off * 0.15;
        this.gap += (now - this.seen - this.gap) * 0.2;
      }
      [this.read, this.at, this.seen] = [read, now, now];
    }
    if (now - this.seen > this.hold()) {
      this.shown = -Infinity;
      return read;
    }
    // Ramené en arrière d'une image : il attend, il ne recule pas.
    this.shown = Math.max(this.shown, Math.floor(at(now)));
    return tcText(this.shown, n, read.includes(';'));
  }

  private hold() {
    return Math.max(1500, this.gap * 2.5);
  }
}

/** Le timecode d'une source, réécrit à chaque image de l'écran sans nouveau rendu. */
export function RunningTc({ value, fps, className }: { value: string; fps: number; className?: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const last = useRef({ value, fps });
  last.current = { value, fps };
  useEffect(() => {
    const clock = new TcClock();
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const s = clock.text(last.current.value, last.current.fps, performance.now()) ?? '';
      if (ref.current && ref.current.textContent !== s) ref.current.textContent = s;
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, []);
  return createElement('span', { ref, className });
}
