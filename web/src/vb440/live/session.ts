// Le son d'une source réelle dans les instruments Audio de la maquette (vumètres, Room, sonie) :
// une session de mesure qui ne calcule rien elle-même et rend ce que Probe mesure (niveaux par
// canal, sonie momentanée, court terme et intégrée, LRA, crête vraie, phase). Ce que Probe ne
// donne pas reste NaN ou null : les vues affichent « – ».
import { api } from '../../api';
import { Hist } from '../audio/bs1770';
import { Session, blockAt } from '../audio/demo-audio';
import type { Loud } from '../../probe/parts';
import type { Service } from '../demo';

/** Ce que Probe mesure du son, à un instant. */
export interface LiveSound {
  levels: { peak: number; rms?: number }[];
  momentary: number | null;
  shortTerm: number | null;
  integrated: number | null;
  lra: number | null;
  /** dBTP. */
  truePeak: number | null;
  /** Corrélation L / R (−1 à +1). */
  phase: number | null;
  /** Les programmes multicanaux, dans l'ordre des groupes affichés (aucun : une seule mesure). */
  programmes: { loudness: Loud; phases: (number | null)[] }[];
}

/** Une valeur donnée telle quelle (pas d'histogramme : Probe intègre lui-même). */
class Given extends Hist {
  constructor(private read: () => number | null) {
    super();
  }
  integrated(): number | null {
    const v = this.read();
    return v === null ? NaN : v;
  }
  lra(): number | null {
    const v = this.read();
    return v === null ? null : v;
  }
}

export class LiveSession extends Session {
  private sound: () => LiveSound | null;
  private holds: { v: number; at: number }[] = [];

  constructor(svc: Service, now: number, sound: () => LiveSound | null) {
    super(svc, now);
    this.sound = sound;
    this.loud.forEach((L, gi) => {
      L.hi = new Given(() => this.of(gi)?.integrated ?? null);
      L.hs = new Given(() => this.of(gi)?.lra ?? null);
    });
  }

  /** La sonie d'un groupe : celle de son programme, sinon la mesure de la source. */
  private of(gi: number): Loud | null {
    const s = this.sound();
    return s?.programmes[gi]?.loudness ?? s;
  }

  /** Reset : aussi la sonie intégrée et la LRA que Probe mesure (comme l'ancienne sonde). */
  reset(gi: number, now: number) {
    super.reset(gi, now);
    const key = this.svc.id.replace(/^live:/, '');
    if (key) void api('POST', `/api/analyze/reset?source=${encodeURIComponent(key)}`).catch(() => undefined);
  }

  /** Range la sonie de Probe dans les blocs écoulés (les courbes et le radar la relisent). */
  pump(now: number) {
    const end = blockAt(now);
    if (end - this.next > 600) this.next = end - 600;
    const all = this.groups.map((_, gi) => this.of(gi));
    while (this.next <= end) {
      const b = this.next;
      this.groups.forEach((_, gi) => {
        const s = all[gi];
        const m = s?.momentary ?? NaN;
        const st = s?.shortTerm ?? NaN;
        this.mom[gi][b % this.mom[gi].length] = m;
        this.sht[gi][b % this.sht[gi].length] = st;
        const L = this.loud[gi];
        if (Number.isFinite(m)) {
          L.mMax = Math.max(L.mMax, m);
          L.mMin = Math.min(L.mMin, m);
        }
        if (Number.isFinite(st)) {
          L.sMax = Math.max(L.sMax, st);
          L.sMin = Math.min(L.sMin, st);
        }
        L.tp = s?.truePeak != null ? 10 ** (s.truePeak / 20) : 0;
      });
      this.next = b + 1;
    }
  }

  level(c: number, now: number): { peak: number; hold: number; rms: number } {
    const lv = this.sound()?.levels[c];
    const peak = lv && Number.isFinite(lv.peak) ? lv.peak : -Infinity;
    const h = this.holds[c];
    if (!h || peak >= h.v || now - h.at > 2000) this.holds[c] = { v: peak, at: now };
    const rms = lv?.rms != null && Number.isFinite(lv.rms) ? lv.rms : -Infinity;
    return { peak, hold: this.holds[c].v, rms };
  }

  correlation(gi: number, pair: number): number | null {
    const p = this.sound()?.programmes[gi];
    if (p) return p.phases[pair] ?? null;
    const g = this.groups[gi];
    const [i, j] = g.pairs[pair];
    // Sans programme, Probe mesure la phase de la première paire (L / R) seulement.
    return g.names[i] === 'L' && g.names[j] === 'R' ? (this.sound()?.phase ?? null) : null;
  }
}
