// L'audio de la source DEMO : un vrai signal PCM 48 kHz par canal, généré à la demande et
// déterministe (fonction de la graine, du service, du canal et de l'instant simulé), dont
// l'enveloppe est celle des vumètres du moniteur (même formule que chanPeak dans demo.ts). Les
// mesures (crêtes, RMS, corrélation, sonie BS.1770 / R128, crête vraie) sont calculées sur ces
// échantillons, bloc de 100 ms par bloc de 100 ms, sur l'horloge simulée commune.
import { cutAt, incidentsIn, type Service } from '../demo';
import { T0, h32, onFrame, sim, vnoise } from '../sim';
import { BLOCK, FS, Hist, analyse, kState, lufs, weightOf, type ChanBlock, type KState } from './bs1770';

// ---------- Canaux et groupes ----------

export interface Group {
  /** Le nom du groupe (sa disposition). */
  name: string;
  first: number;
  names: string[];
  /** Les paires voisines (indices dans le groupe) dont la corrélation est mesurée. */
  pairs: [number, number][];
}

const L71 = ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Lrs', 'Rrs'];
const L51 = ['L', 'R', 'C', 'LFE', 'Ls', 'Rs'];
const pairsOf = (names: string[]): [number, number][] => {
  const ix = (n: string) => names.indexOf(n);
  // Le tour de la pièce : L C R, côté droit, arrière, côté gauche ; puis L / R (largeur stéréo).
  const ring = names.length >= 8 ? ['L', 'C', 'R', 'Rs', 'Rrs', 'Lrs', 'Ls'] : names.length >= 6 ? ['L', 'C', 'R', 'Rs', 'Ls'] : ['L', 'R'];
  const out: [number, number][] = [];
  if (ring.length > 2) for (let i = 0; i < ring.length; i++) out.push([ix(ring[i]), ix(ring[(i + 1) % ring.length])]);
  out.push([ix('L'), ix('R')]);
  return out;
};

export function groupsOf(svc: Service): Group[] {
  const a = svc.audio;
  if (!a) return [];
  const mk = (first: number, names: string[], name: string): Group => ({ name, first, names, pairs: pairsOf(names) });
  if (a.ch >= 16) return [mk(0, L71, '7.1'), mk(8, L71, '7.1')];
  if (a.ch === 8) return [mk(0, L71, '7.1')];
  if (a.ch === 6) return [mk(0, L51, '5.1')];
  return [mk(0, ['L', 'R'], '2.0')];
}
export const chanNames = (svc: Service) => groupsOf(svc).flatMap((g) => g.names);

// ---------- Le signal ----------

const SIN = new Float32Array(4096);
for (let i = 0; i < 4096; i++) SIN[i] = Math.sin((2 * Math.PI * i) / 4096);

/** Les inversions de polarité (DEMO) : service, canal, instant ; une deuxième remet en phase. */
const flips: { svc: string; ch: number; at: number }[] = [];
const flipListeners = new Set<() => void>();
export function togglePolarity(svc: Service, ch: number, at: number) {
  flips.push({ svc: svc.id, ch, at });
  flipListeners.forEach((f) => f());
}
export const onPolarity = (f: () => void) => (flipListeners.add(f), () => void flipListeners.delete(f));
export function inverted(svc: Service, ch: number, t: number): boolean {
  let inv = false;
  for (const f of flips) if (f.svc === svc.id && f.ch === ch && f.at <= t) inv = !inv;
  return inv;
}

/** L'enveloppe (dBFS) : la formule de chanPeak (demo.ts), sans la coupure (traitée par bloc). */
function envDb(svc: Service, ch: number, t: number): number {
  const a = svc.audio!;
  const k = svc.key * 31 + ch;
  const lfe = a.ch >= 6 && ch === 3 ? -8 : 0;
  const slow = (vnoise(k, t / 2300, 1) - 0.5) * 14;
  const mid = (vnoise(k, t / 330, 2) - 0.5) * 9;
  const fast = (h32(k, Math.floor(t / 40), 3) - 0.5) * 5;
  return Math.min(-0.5, a.level + lfe + slow + mid + fast);
}

type Role = 'front' | 'centre' | 'lfe' | 'side' | 'rear';
const roleOf = (n: string): Role => (n === 'C' ? 'centre' : n === 'LFE' ? 'lfe' : n === 'L' || n === 'R' ? 'front' : n === 'Ls' || n === 'Rs' ? 'side' : 'rear');
const CHORDS = [
  [196, 247, 294],
  [220, 277, 330],
  [175, 220, 262],
  [165, 208, 247],
];
/** Le rapport crête sur 10 ms / enveloppe, ramené à 1 (relevé sur ce signal). */
const GAIN = 1.28;

/**
 * Le PCM d'un canal : `n` échantillons à partir de l'échantillon absolu `n0` (depuis T0). Une
 * musique commune aux canaux (accord), un dialogue au centre, une tonalité et un bruit propres à
 * chaque canal, un 50 Hz pour le LFE ; les côtés et l'arrière sont moins corrélés que l'avant.
 */
export function synth(svc: Service, ch: number, n0: number, n: number, out = new Float32Array(n)): Float32Array {
  const a = svc.audio;
  // Une source réelle : pas de son synthétisé (ses mesures viennent de Probe).
  if (!a || svc.live) return out.fill(0);
  const names = chanNames(svc);
  const role = roleOf(names[ch] ?? 'L');
  const chord = CHORDS[Math.abs(svc.key) % CHORDS.length];
  const t0 = T0 + n0 / 48;
  const t1 = T0 + (n0 + n) / 48;
  // La coupure du flux (le même instant que partout ailleurs).
  const f = svc.flows.find((x) => x.essence === 'audio');
  const cuts = f ? incidentsIn(f, t0, t1).filter((i) => i.kind === 'cut') : [];
  const sign = inverted(svc, ch, t0) ? -1 : 1;
  const own = 330 + ((Math.abs(svc.key) >> 3) % 7) * 23 + ch * 37;
  const w: Record<Role, [number, number, number, number]> = {
    // musique, dialogue, tonalité propre, bruit
    front: [0.62, 0.06, 0.2, 0.12],
    centre: [0.35, 0.5, 0.05, 0.1],
    lfe: [0, 0, 1, 0],
    side: [0.3, 0, 0.3, 0.4],
    rear: [0.4, 0, 0.3, 0.3],
  };
  const [wm, wd, wt, wn] = w[role];
  // Les arrières partagent leur tonalité (paire étroite) ; les côtés ont chacun la leur.
  const fOwn = role === 'lfe' ? 50 : role === 'rear' ? 262 + (Math.abs(svc.key) % 5) * 11 : own;
  const ph = (hz: number) => (((n0 % FS) * hz) % FS) / FS;
  const p = [ph(chord[0]), ph(chord[1]), ph(chord[2]), ph(fOwn), ph(140)];
  const inc = [chord[0] / FS, chord[1] / FS, chord[2] / FS, fOwn / FS, 140 / FS];
  let seed = (h32(svc.key, ch, Math.floor(n0 / 480)) * 4294967296) >>> 0 || 1;
  // L'enveloppe, interpolée par tranche de 1 ms.
  const seg = 48;
  let e0 = 10 ** (envDb(svc, ch, t0) / 20);
  for (let i = 0; i < n; i += seg) {
    const tt = T0 + (n0 + i + seg) / 48;
    const e1 = 10 ** (envDb(svc, ch, tt) / 20);
    const m = Math.min(seg, n - i);
    let cut = false;
    for (const c of cuts) if (tt - 1 >= c.at && tt - 1 < c.at + c.dur) cut = true;
    for (let j = 0; j < m; j++) {
      const k = i + j;
      const env = cut ? 0 : e0 + ((e1 - e0) * j) / seg;
      // Musique (accord), dialogue (harmoniques de 140 Hz, syllabes à 4 Hz), tonalité, bruit.
      const mus = (SIN[(p[0] * 4096) & 4095] + SIN[(p[1] * 4096) & 4095] + SIN[(p[2] * 4096) & 4095]) * 0.4;
      let dlg = 0;
      if (wd) {
        const q = p[4] * 4096;
        dlg = (SIN[q & 4095] + 0.5 * SIN[(q * 2) & 4095] + 0.33 * SIN[(q * 3) & 4095] + 0.25 * SIN[(q * 4) & 4095]) * 0.55;
        dlg *= 0.35 + 0.65 * Math.abs(SIN[((((n0 + k) % 12000) / 12000) * 4096) & 4095]);
      }
      const ton = SIN[(p[3] * 4096) & 4095];
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const nz = ((seed >>> 0) / 4294967296) * 2 - 1;
      out[k] = sign * env * GAIN * (wm * mus + wd * dlg + wt * ton + wn * nz);
      for (let c = 0; c < 5; c++) {
        p[c] += inc[c];
        if (p[c] >= 1) p[c] -= 1;
      }
    }
    e0 = e1;
  }
  return out;
}

// ---------- Les mesures en continu ----------

export interface Block {
  b: number;
  ch: ChanBlock[];
  /** Somme des produits par paire (dans l'ordre de `pairs` de chaque groupe), puis Σx² par canal. */
  xy: Float64Array[];
}

export interface Loud {
  /** Le bloc de départ de l'intégration (Reset). */
  from: number;
  /** Les Reset passés (instants simulés). */
  marks: number[];
  hi: Hist;
  hs: Hist;
  mMax: number;
  mMin: number;
  sMax: number;
  sMin: number;
  tp: number;
}

const HISTORY = 54000; // 1 h 30 de blocs de 100 ms
const RECENT = 64;

export class Session {
  readonly svc: Service;
  readonly groups: Group[];
  readonly nch: number;
  /** Premier bloc mesuré, prochain bloc à mesurer. */
  first: number;
  next: number;
  private st: KState[];
  /** Énergie pondérée par bloc et par groupe (anneau d'une heure et demie). */
  readonly energy: Float64Array[];
  /** Sonie momentanée et court terme par bloc et par groupe (NaN : pas de mesure). */
  readonly mom: Float32Array[];
  readonly sht: Float32Array[];
  readonly recent: (Block | null)[] = new Array(RECENT).fill(null);
  readonly loud: Loud[];

  constructor(svc: Service, now: number) {
    this.svc = svc;
    this.groups = groupsOf(svc);
    this.nch = this.groups.reduce((n, g) => n + g.names.length, 0);
    const b = blockAt(now) - 600;
    this.first = b;
    this.next = b;
    this.st = Array.from({ length: this.nch }, kState);
    this.energy = this.groups.map(() => new Float64Array(HISTORY).fill(-1));
    this.mom = this.groups.map(() => new Float32Array(HISTORY).fill(NaN));
    this.sht = this.groups.map(() => new Float32Array(HISTORY).fill(NaN));
    this.loud = this.groups.map(() => ({ from: b + 4, marks: [], hi: new Hist(), hs: new Hist(), mMax: -Infinity, mMin: Infinity, sMax: -Infinity, sMin: Infinity, tp: 0 }));
    // Pré-roulage du filtre K et de la crête vraie sur 40 ms.
    const pre = new Float32Array(1920);
    for (let c = 0; c < this.nch; c++) analyse(synth(svc, c, b * BLOCK - 1920, 1920, pre), this.st[c]);
  }

  /** Mesure les blocs dont le début est passé, dans la limite de `budget` ms. */
  pump(now: number, budget: number) {
    const end = blockAt(now);
    const t = performance.now();
    const buf = Array.from({ length: this.nch }, () => new Float32Array(BLOCK));
    while (this.next <= end && performance.now() - t < budget) {
      const b = this.next;
      for (let c = 0; c < this.nch; c++) synth(this.svc, c, b * BLOCK, BLOCK, buf[c]);
      const chs = buf.map((x, c) => analyse(x, this.st[c], this.loud[0].tp));
      const xy = this.groups.map((g) => {
        const r = new Float64Array(g.pairs.length);
        g.pairs.forEach(([i, j], k) => {
          const x = buf[g.first + i];
          const y = buf[g.first + j];
          let s = 0;
          for (let n = 0; n < BLOCK; n++) s += x[n] * y[n];
          r[k] = s;
        });
        return r;
      });
      this.recent[b % RECENT] = { b, ch: chs, xy };
      this.groups.forEach((g, gi) => {
        let e = 0;
        g.names.forEach((nm, i) => (e += weightOf(nm) * chs[g.first + i].zk));
        this.energy[gi][b % HISTORY] = e;
        const L = this.loud[gi];
        for (let i = 0; i < g.names.length; i++) L.tp = Math.max(L.tp, b >= L.from ? chs[g.first + i].tp : 0);
      });
      this.next = b + 1;
      this.groups.forEach((_, gi) => {
        this.mom[gi][b % HISTORY] = this.momentary(gi, b) ?? NaN;
        this.sht[gi][b % HISTORY] = this.shortTerm(gi, b) ?? NaN;
      });
      // Les mesures de sonie ne prennent que des blocs terminés : celui-ci le sera à b + 1.
      this.groups.forEach((_, gi) => this.integrate(gi, b));
    }
  }

  private integrate(gi: number, b: number) {
    const L = this.loud[gi];
    if (b < L.from) return;
    const m = this.mean(gi, b, 4);
    if (m !== null) {
      const l = lufs(m);
      L.hi.add(l, m);
      L.mMax = Math.max(L.mMax, l);
      L.mMin = Math.min(L.mMin, l);
    }
    if (b - L.from >= 29) {
      const s = this.mean(gi, b, 30);
      if (s !== null) {
        const l = lufs(s);
        L.hs.add(l, s);
        L.sMax = Math.max(L.sMax, l);
        L.sMin = Math.min(L.sMin, l);
      }
    }
  }

  /** L'énergie moyenne des `n` blocs finissant à `b` (null s'ils ne sont pas tous mesurés). */
  mean(gi: number, b: number, n: number): number | null {
    if (b - n + 1 < this.first || b >= this.next) return null;
    let s = 0;
    for (let k = 0; k < n; k++) s += this.energy[gi][(b - k) % HISTORY];
    return s / n;
  }
  momentary(gi: number, b: number) {
    const m = this.mean(gi, b, 4);
    return m === null ? null : lufs(m);
  }
  shortTerm(gi: number, b: number) {
    const m = this.mean(gi, b, 30);
    return m === null ? null : lufs(m);
  }
  /** La sonie d'un bloc passé (M ou S), NaN hors mesure. */
  series(gi: number, q: 'm' | 's', b: number): number {
    if (b < this.first || b >= this.next || b <= this.next - HISTORY) return NaN;
    return (q === 'm' ? this.mom : this.sht)[gi][b % HISTORY];
  }
  /** Le dernier bloc terminé à l'instant `now`. */
  done(now: number) {
    return Math.min(this.next, blockAt(now)) - 1;
  }

  reset(gi: number, now: number) {
    const b = this.done(now) + 1;
    const L = this.loud[gi];
    L.marks.push(T0 + b * 100);
    Object.assign(L, { from: b, mMax: -Infinity, mMin: Infinity, sMax: -Infinity, sMin: Infinity, tp: 0 });
    L.hi.clear();
    L.hs.clear();
  }

  /** Crête (ballistique : retombée de 20 dB/s, maintien 2 s) et RMS (300 ms) d'un canal. */
  level(c: number, now: number): { peak: number; hold: number; rms: number } {
    const sub = Math.floor((now - T0) / 10);
    let peak = -Infinity;
    let hold = -Infinity;
    for (let k = 0; k < 200; k++) {
      const s = sub - k;
      const blk = this.recent[Math.floor(s / 10) % RECENT];
      if (!blk || blk.b !== Math.floor(s / 10)) continue;
      const p = blk.ch[c].peaks[s % 10];
      if (!(p > 0)) continue;
      const db = 20 * Math.log10(p);
      if (k < 150) peak = Math.max(peak, db - 0.2 * k);
      hold = Math.max(hold, db);
    }
    let ms = 0;
    let n = 0;
    const b = this.done(now);
    for (let k = 0; k < 3; k++) {
      const blk = this.recent[(b - k) % RECENT];
      if (blk && blk.b === b - k) {
        ms += blk.ch[c].ms;
        n++;
      }
    }
    return { peak, hold, rms: n && ms > 0 ? 10 * Math.log10(ms / n) + 3.01 : -Infinity };
  }

  /** La corrélation (−1 à +1) d'une paire du groupe sur 400 ms ; null sans signal. */
  correlation(gi: number, pair: number, now: number): number | null {
    const g = this.groups[gi];
    const [i, j] = g.pairs[pair];
    const b = this.done(now);
    let xy = 0;
    let xx = 0;
    let yy = 0;
    for (let k = 0; k < 4; k++) {
      const blk = this.recent[(b - k) % RECENT];
      if (!blk || blk.b !== b - k) continue;
      xy += blk.xy[gi][pair];
      xx += blk.ch[g.first + i].ms * BLOCK;
      yy += blk.ch[g.first + j].ms * BLOCK;
    }
    if (xx < 1e-9 || yy < 1e-9) return null;
    return Math.max(-1, Math.min(1, xy / Math.sqrt(xx * yy)));
  }
}

export const blockAt = (t: number) => Math.floor((t - T0) / 100);
export const timeOfBlock = (b: number) => T0 + b * 100;

const sessions = new Map<string, Session>();
let pumping = false;
/** La session de mesure d'un service : créée au premier regard, elle mesure depuis une minute
 *  avant, puis suit l'horloge (un retour en arrière ou un saut la recrée). */
const makeSession = (svc: Service, now: number) => (svc.live ? svc.live.session(now) : new Session(svc, now));
const chans = (svc: Service) => groupsOf(svc).reduce((n, g) => n + g.names.length, 0);
export function sessionOf(svc: Service): Session {
  const now = sim.now();
  let s = sessions.get(svc.id);
  const b = blockAt(now);
  // Une source réelle dont le nombre de canaux change : une nouvelle session.
  if (!s || b < s.next - 20 || b > s.next + 3000 || (svc.live && s.nch !== chans(svc))) {
    s = makeSession(svc, now);
    sessions.set(svc.id, s);
  }
  if (!pumping) {
    pumping = true;
    onFrame((t) => {
      for (const x of sessions.values()) {
        const bb = blockAt(t);
        if (bb < x.next - 20 || bb > x.next + 3000) sessions.set(x.svc.id, makeSession(x.svc, t));
      }
      // En retard (à l'ouverture), on rattrape vite ; ensuite, quelques ms par image.
      for (const x of sessions.values()) x.pump(t, (blockAt(t) - x.next > 20 ? 40 : 8) / Math.max(1, sessions.size));
    });
  }
  return s;
}

// ---------- Dolby ED2, S-ADM (pmd) ----------

export interface Ed2Object {
  id: number;
  ch: number;
  category: string;
  x: number;
  y: number;
  z: number;
  gain: number;
}
export interface Ed2Presentation {
  id: number;
  description: string;
  bed: { id: number; chans: string; config: string; gain: number };
  objects: number[];
}
export interface Ed2Info {
  /** null : pas lu (LIVE : format Dolby non publié). */
  metadataId: number | null;
  fps: number;
  /** La position de chaque sous-flux par rapport au début de l'image (µs), sa ligne SDI. */
  pos: [number, number];
  config: string;
  objects: Ed2Object[];
  presentations: Ed2Presentation[];
}

/** Les services qui portent du Dolby ED2 (sur ST 2110-31) dans la DEMO. */
export function ed2Of(svc: Service): Ed2Info | null {
  if (svc.live) return svc.live.ed2?.() ?? null;
  if (svc.id !== 'mcr' && svc.id !== 'st4') return null;
  return {
    metadataId: svc.id === 'mcr' ? 33229 : 33307,
    fps: 25,
    pos: svc.id === 'mcr' ? [729.2, 2729.2] : [731.6, 735.1],
    config: '8x1',
    objects: [
      { id: 0, ch: 7, category: 'Generic', x: 0, y: 0, z: 1, gain: 0 },
      { id: 1, ch: 8, category: 'Generic', x: 1, y: 0, z: 1, gain: 0 },
      { id: 2, ch: 9, category: 'Generic', x: 0, y: 1, z: 1, gain: 0 },
      { id: 3, ch: 10, category: 'Generic', x: 1, y: 1, z: 1, gain: 0 },
    ],
    presentations: [
      { id: 0, description: '1st Presentation', bed: { id: 0, chans: 'Ch 1–6', config: '5.1 (L, R, C, LFE, Ls, Rs)', gain: 0 }, objects: [0, 1, 2, 3] },
      { id: 1, description: '2nd Presentation', bed: { id: 0, chans: 'Ch 1–6', config: '5.1 (L, R, C, LFE, Ls, Rs)', gain: 0 }, objects: [0, 1] },
    ],
  };
}

export interface AdmObject {
  id: string;
  ch: number;
  name: string;
  language: string;
  kind: string;
  dialogue: string;
  x: number;
  y: number;
  z: number;
  gain: number;
}
export interface AdmPresentation {
  id: string;
  name: string;
  language: string;
  objects: string[];
}
export interface AdmInfo {
  flowId: string;
  sizeKb: number;
  bed: { id: string; chans: string; name: string; language: string; kind: string; dialogue: string; config: string; gain: number };
  objects: AdmObject[];
  presentations: AdmPresentation[];
}

export function admOf(svc: Service): AdmInfo | null {
  if (svc.live) return svc.live.adm?.() ?? null;
  if (svc.id !== 'mcr' && svc.id !== 'xs') return null;
  const objs: AdmObject[] = [
    { id: 'ACO_1005', ch: 7, name: 'Object 1', language: 'Norwegian', kind: 'Dialogue', dialogue: 'Dialogue', x: 1, y: 1, z: 0, gain: 0 },
    { id: 'ACO_1006', ch: 8, name: 'Object 2', language: 'Swedish', kind: 'Dialogue', dialogue: 'Dialogue', x: 0, y: 0, z: 0, gain: 0 },
    { id: 'ACO_1007', ch: 9, name: 'Object 3', language: 'Danish', kind: 'Dialogue', dialogue: 'Dialogue', x: 0.5, y: 0.5, z: 0, gain: 0 },
    { id: 'ACO_1008', ch: 10, name: 'Object 4', language: 'Icelandic', kind: 'Dialogue', dialogue: 'Dialogue', x: -0.5, y: 1, z: 0, gain: 0 },
  ];
  return {
    flowId: svc.id === 'mcr' ? 'e286be65-0175-44ca-85dd-f65f086918d3' : '5b1c0f2e-93a4-4d6b-a1f0-2c7e88d41a09',
    sizeKb: 13,
    bed: { id: 'ACO_1004', chans: 'Ch 1–6', name: 'Main bed', language: 'Icelandic', kind: 'Mixed', dialogue: 'Mixed', config: '5.1', gain: 0 },
    objects: objs,
    presentations: objs.map((o, i) => ({ id: `APR_${1001 + i}`, name: `Presentation ${i + 1}`, language: o.language, objects: [o.id] })),
  };
}

/** Les éléments pmd (Professional Metadata) d'un service, comptés par type. */
export function pmdItems(a: AdmInfo & { items?: { tag: string; name: string; count: number }[] }): { tag: string; name: string; count: number }[] {
  if (a.items) return a.items;
  return [
    { tag: 'AS', name: 'Audio signals', count: 6 + a.objects.length },
    { tag: 'ABD', name: 'Audio bed description', count: 1 },
    { tag: 'AOD', name: 'Audio object description', count: a.objects.length },
    { tag: 'APD', name: 'Audio presentation description', count: a.presentations.length },
    { tag: 'APN', name: 'Audio presentation names', count: a.presentations.length },
    { tag: 'AEN', name: 'Audio element names', count: 1 + a.objects.length },
    { tag: 'PLD', name: 'Presentation loudness', count: a.presentations.length },
    { tag: 'IAT', name: 'Identity and timing', count: 1 },
    { tag: 'XYZ', name: 'Object position updates', count: a.objects.length },
  ];
}

export const cutNow = (svc: Service, t: number) => {
  const f = svc.flows.find((x) => x.essence === 'audio');
  return !!f && cutAt(f, t);
};
