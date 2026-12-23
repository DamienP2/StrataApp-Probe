// Le défilement continu des courbes d'une source réelle : le tracé (calé sur l'horodatage des
// mesures) est dessiné hors écran quand il change, puis reposé à chaque image de l'écran à sa
// position exacte. Seule la position est interpolée, jamais une valeur.
import { sim } from './sim';

/** Les retards d'affichage (ms), constants : le temps qu'une mesure soit close, lue et reçue. Une
 *  courbe n'a donc pas de bord vide qui se remplit par paquets. */
export const LAG = {
  /** Mesures paquet par paquet : rangées de 100 ms, bougies de 80 ms. */
  packet: 500,
  /** Une valeur par seconde (pics d'IAT, pertes), montrée dès le début de sa seconde. */
  second: 1800,
  /** Une valeur par seconde tracée en ligne (une seconde d'avance pour sortir du bord). */
  line: 2800,
  /** Sonie : blocs de 100 ms. */
  loudness: 200,
};
/** L'instant du bord des graphes : l'heure des mesures moins le retard (aucun en DEMO, REPLAY). */
export const edge = (now: number, lag: number) => now - (sim.buffered ? lag : 0);

const dprOf = () => Math.min(window.devicePixelRatio || 1, 3);

/** Un calque hors écran, à la densité de l'écran, redessiné quand sa clé change. */
export class Layer {
  private cv = document.createElement('canvas');
  private key = '';
  private w = 0;
  private h = 0;
  paint(w: number, h: number, key: string, draw: (ctx: CanvasRenderingContext2D) => void) {
    const dpr = dprOf();
    const k = `${key}|${w}|${h}|${dpr}`;
    if (k === this.key) return;
    this.key = k;
    this.w = Math.ceil(w * dpr);
    this.h = Math.ceil(h * dpr);
    if (this.cv.width !== this.w || this.cv.height !== this.h) {
      this.cv.width = this.w;
      this.cv.height = this.h;
    }
    const ctx = this.cv.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    draw(ctx);
  }
  /** Pose le calque, son coin haut gauche en (x, y), coupé au rectangle donné. */
  put(ctx: CanvasRenderingContext2D, x: number, y: number, clip: [number, number, number, number]) {
    if (!this.w || !this.h) return;
    const dpr = dprOf();
    ctx.save();
    ctx.beginPath();
    ctx.rect(...clip);
    ctx.clip();
    ctx.drawImage(this.cv, x, y, this.w / dpr, this.h / dpr);
    ctx.restore();
  }
}

/** Vrai si le bord a avancé d'au moins un quart de pixel de l'écran depuis le dernier dessin (ou si
 *  `key` a changé) : inutile de redessiner deux fois la même image. */
export class Pace {
  private last = '';
  due(edgeMs: number, pxPerMs: number, key: string): boolean {
    const k = `${Math.floor(edgeMs * pxPerMs * dprOf() * 4)}|${key}`;
    if (k === this.last) return false;
    this.last = k;
    return true;
  }
}

/** Une échelle verticale stable : elle s'agrandit aussitôt qu'une valeur sort, et ne se resserre
 *  qu'après 10 s où une échelle nettement plus petite aurait suffi. */
export class StableScale {
  private cur: { lo: number; hi: number; st: number } | null = null;
  private since = 0;
  private key = '';
  fit(now: number, key: string, want: { lo: number; hi: number; st: number }): { lo: number; hi: number; st: number } {
    const c = this.cur;
    if (!c || key !== this.key || want.lo < c.lo - 1e-9 || want.hi > c.hi + 1e-9) {
      this.key = key;
      this.since = now;
      return (this.cur = want);
    }
    if (want.hi - want.lo > (c.hi - c.lo) * 0.6 || now < this.since) this.since = now;
    else if (now - this.since > 10_000) {
      this.since = now;
      return (this.cur = want);
    }
    return c;
  }
}
