// L'écoute dans le navigateur (Web Audio), coupée par défaut, ouverte d'un geste : le même PCM
// que les mesures, sur l'horloge simulée, par tranches de 200 ms. Sans canal isolé : le groupe
// choisi réduit en stéréo (Lo/Ro ou Lt/Rt, LFE écarté) ; avec des canaux isolés (S) : eux seuls,
// un canal au centre, deux canaux à gauche et à droite. DIM : −20 dB.
import { useEffect, useState } from 'react';
import { can } from '../../rights';
import type { Service } from '../demo';
import { T0, sim } from '../sim';
import { chanNames, groupsOf, synth } from './demo-audio';

export type Downmix = 'LoRo' | 'LtRt';
export interface ListenState {
  on: boolean;
  dim: boolean;
  /** Le groupe écouté (et montré par Room et la sonie), par service. */
  group: Record<string, number>;
  /** Les canaux isolés, par service. */
  solo: Record<string, number[]>;
  downmix: Downmix;
}

let state: ListenState = { on: false, dim: false, group: {}, solo: {}, downmix: 'LoRo' };
const subs = new Set<() => void>();
export const listen = {
  get: () => state,
  set(p: Partial<ListenState>) {
    state = { ...state, ...p };
    if (!can('probe.listen')) state.on = false;
    subs.forEach((f) => f());
    engine.update();
  },
  sub(f: () => void) {
    subs.add(f);
    return () => void subs.delete(f);
  },
};
export function useListen(): ListenState {
  const [, set] = useState(0);
  useEffect(() => listen.sub(() => set((n) => n + 1)), []);
  return state;
}
export const groupOf = (svc: Service) => Math.min(state.group[svc.id] ?? 0, Math.max(0, groupsOf(svc).length - 1));
export const soloOf = (svc: Service) => state.solo[svc.id] ?? [];

const CHUNK = 9600;

/** Les gains (gauche, droite) de chaque canal du service pour l'écoute. */
export function mixOf(svc: Service, s: ListenState): [number, number][] {
  const names = chanNames(svc);
  const gains: [number, number][] = names.map(() => [0, 0]);
  const solo = s.solo[svc.id] ?? [];
  if (solo.length) {
    solo.forEach((c, i) => {
      if (solo.length === 1) gains[c] = [0.7, 0.7];
      else gains[c] = i % 2 === 0 ? [1, 0] : [0, 1];
    });
    return gains;
  }
  const g = groupsOf(svc)[groupOf(svc)];
  if (!g) return gains;
  const k = 0.7071;
  g.names.forEach((n, i) => {
    const c = g.first + i;
    const sur = n === 'Ls' || n === 'Lrs' ? -1 : n === 'Rs' || n === 'Rrs' ? 1 : 0;
    if (n === 'L') gains[c] = [1, 0];
    else if (n === 'R') gains[c] = [0, 1];
    else if (n === 'C') gains[c] = [k, k];
    else if (n === 'LFE') gains[c] = [0, 0];
    else if (s.downmix === 'LoRo') gains[c] = sur < 0 ? [k, 0] : [0, k];
    // Lt/Rt : les surround en opposition de phase entre gauche et droite (matriçage).
    else gains[c] = [-k * 0.5 * (sur < 0 ? 1.2 : 0.8), k * 0.5 * (sur < 0 ? 0.8 : 1.2)];
  });
  const norm = 1 / (1 + k + (g.names.length > 2 ? k : 0));
  return gains.map(([l, r]) => [l * norm, r * norm]);
}

const engine = {
  ctx: null as AudioContext | null,
  svc: null as Service | null,
  gain: null as GainNode | null,
  timer: 0,
  /** Le prochain échantillon simulé à jouer et l'instant (horloge Web Audio) où le jouer. */
  nextN: 0,
  nextAt: 0,
  sources: [] as AudioBufferSourceNode[],
  attach(svc: Service) {
    if (this.svc?.id !== svc.id) {
      this.svc = svc;
      this.restart();
    }
  },
  restart() {
    this.sources.forEach((s) => {
      try {
        s.stop();
      } catch {
        /* déjà arrêtée */
      }
    });
    this.sources = [];
    this.nextN = 0;
  },
  update() {
    if (!state.on) {
      clearInterval(this.timer);
      this.timer = 0;
      this.restart();
      if (this.ctx) void this.ctx.suspend();
      return;
    }
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: 48000 });
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
    }
    void this.ctx.resume();
    this.gain!.gain.value = state.dim ? 0.1 : 1;
    this.restart();
    if (!this.timer) this.timer = window.setInterval(() => this.feed(), 50);
    this.feed();
  },
  feed() {
    const ctx = this.ctx;
    const svc = this.svc;
    if (!ctx || !svc || !svc.audio || svc.live || sim.paused) {
      if (sim.paused) this.restart();
      return;
    }
    const simN = Math.floor((sim.now() - T0) * 48);
    if (!this.nextN || Math.abs(this.nextN - simN - (this.nextAt - ctx.currentTime) * 48000) > 4800) {
      this.restart();
      this.nextN = simN + 4800;
      this.nextAt = ctx.currentTime + 0.1;
    }
    const mix = mixOf(svc, state);
    while (this.nextAt < ctx.currentTime + 0.4) {
      const buf = ctx.createBuffer(2, CHUNK, 48000);
      const l = buf.getChannelData(0);
      const r = buf.getChannelData(1);
      const tmp = new Float32Array(CHUNK);
      mix.forEach(([gl, gr], c) => {
        if (!gl && !gr) return;
        synth(svc, c, this.nextN, CHUNK, tmp);
        for (let i = 0; i < CHUNK; i++) {
          l[i] += gl * tmp[i];
          r[i] += gr * tmp[i];
        }
      });
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.gain!);
      src.start(this.nextAt);
      src.onended = () => (this.sources = this.sources.filter((x) => x !== src));
      this.sources.push(src);
      this.nextAt += CHUNK / 48000;
      this.nextN += CHUNK;
    }
  },
};

/** Le service écouté suit le service affiché. */
export const listenTo = (svc: Service) => engine.attach(svc);
/** L'état du moteur (tests) : le contexte audio et le nombre de tranches en attente. */
export const listenDebug = () => ({ ctx: engine.ctx?.state ?? null, queued: engine.sources.length });
