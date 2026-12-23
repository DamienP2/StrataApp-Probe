// La trame mesurée par les instruments vidéo : la même scène que le moniteur (scene.ts), au même
// instant et sur le même chemin (coupure, déchirure), rendue hors écran en mode « raw » : le signal
// source R'G'B' (0 à 1), avant la LUT, le tone mapping, les fausses couleurs ou les zébras. Les
// réglages d'affichage du moniteur ne faussent donc jamais les mesures. Lecture en flottants
// (WebGL2 + EXT_color_buffer_float), sinon en 8 bits.
import { FRAG, VERT } from '../scene';
import { videoCut, videoTorn, type Gamut, type Path, type Service, type Transfer } from '../demo';
import { T0, h32 } from '../sim';

export interface Frame {
  w: number;
  h: number;
  /** R'G'B'A, ligne 0 en haut. */
  px: Float32Array;
  cut: boolean;
  /** Précision de la lecture (bits). */
  bits: number;
}

/** Une trame toutes les 80 ms : assez pour les instruments, et la même pour tous. */
export const GRAB_MS = 80;
/** Une source réelle : à la cadence des images. */
const LIVE_MS = 40;

type GL = WebGL2RenderingContext | WebGLRenderingContext;
let ctx: { gl: GL; cv: HTMLCanvasElement; float: boolean; U: Record<string, WebGLUniformLocation | null>; fbo: Map<string, WebGLFramebuffer> } | null | undefined;

function setup() {
  if (ctx !== undefined) return ctx;
  ctx = null;
  const cv = document.createElement('canvas');
  const opts = { antialias: false, preserveDrawingBuffer: false, premultipliedAlpha: false };
  const gl2 = cv.getContext('webgl2', opts) as WebGL2RenderingContext | null;
  const gl: GL | null = gl2 ?? (cv.getContext('webgl', opts) as WebGLRenderingContext | null);
  if (!gl) return ctx;
  const float = !!gl2 && !!gl2.getExtension('EXT_color_buffer_float');
  const sh = (kind: number, src: string) => {
    const s = gl.createShader(kind)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
    return s;
  };
  const prog = gl.createProgram()!;
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link');
  gl.useProgram(prog);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const U: Record<string, WebGLUniformLocation | null> = {};
  for (const n of ['res', 't', 'scene', 'transfer', 'wide', 'lut', 'tmap', 'fcolor', 'zebra', 'tear', 'tearY', 'raw']) U[n] = gl.getUniformLocation(prog, n);
  ctx = { gl, cv, float, U, fbo: new Map() };
  return ctx;
}

function target(c: NonNullable<typeof ctx>, w: number, h: number) {
  const { gl } = c;
  if (!c.float) {
    if (c.cv.width !== w || c.cv.height !== h) {
      c.cv.width = w;
      c.cv.height = h;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return;
  }
  const k = `${w}x${h}`;
  let fb = c.fbo.get(k);
  if (!fb) {
    const g = gl as WebGL2RenderingContext;
    const tex = g.createTexture();
    g.bindTexture(g.TEXTURE_2D, tex);
    g.texStorage2D(g.TEXTURE_2D, 1, g.RGBA32F, w, h);
    fb = g.createFramebuffer()!;
    g.bindFramebuffer(g.FRAMEBUFFER, fb);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, tex, 0);
    c.fbo.set(k, fb);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
}

const cache = new Map<string, Frame | null>();

/** Les trames d'une source LIVE (l'image de la balise vidéo du moniteur), par id de service. */
type Provider = (w: number) => Frame | null;
const providers = new Map<string, Provider>();
/** Branche une source LIVE : ses instruments lisent `provide` au lieu de la scène DEMO. */
export function provideFrames(id: string, provide: Provider): () => void {
  providers.set(id, provide);
  return () => {
    if (providers.get(id) === provide) providers.delete(id);
  };
}

/** La trame source du service à l'instant t (largeur `w`, 16:9), ou null sans vidéo. */
export function grab(svc: Service, path: Path, t: number, w = 768): Frame | null {
  const live = providers.get(svc.id);
  if (live) {
    const at = Math.floor(t / LIVE_MS) * LIVE_MS;
    const key = `${svc.id}|live|${w}|${at}`;
    if (cache.has(key)) return cache.get(key)!;
    const f = live(w);
    if (cache.size > 24) cache.delete(cache.keys().next().value!);
    cache.set(key, f);
    return f;
  }
  const v = svc.video;
  if (!v) return null;
  const at = Math.floor(t / GRAB_MS) * GRAB_MS;
  const key = `${svc.id}|${path}|${w}|${at}`;
  if (cache.has(key)) return cache.get(key)!;
  let c: ReturnType<typeof setup> = null;
  try {
    c = setup();
  } catch (e) {
    console.warn(e);
  }
  if (!c) return null;
  const h = Math.round((w * 9) / 16);
  const { gl, U } = c;
  const cut = videoCut(svc, path, at);
  target(c, w, h);
  gl.viewport(0, 0, w, h);
  gl.uniform2f(U.res, w, h);
  gl.uniform1f(U.t, ((at - T0) / 1000) % 3600);
  gl.uniform1i(U.scene, cut ? 0 : v.scene);
  gl.uniform1i(U.transfer, 0);
  gl.uniform1i(U.wide, 0);
  gl.uniform1i(U.lut, 0);
  gl.uniform1i(U.tmap, 0);
  gl.uniform1i(U.fcolor, 0);
  gl.uniform1i(U.zebra, 0);
  gl.uniform1f(U.tear, videoTorn(svc, path, at));
  gl.uniform1f(U.tearY, 0.15 + 0.7 * h32(Math.floor(at / 1000), 77));
  gl.uniform1i(U.raw, 1);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  const px = new Float32Array(w * h * 4);
  if (c.float) {
    const raw = new Float32Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, raw);
    for (let y = 0; y < h; y++) px.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  } else {
    const raw = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    for (let y = 0; y < h; y++) {
      const s = (h - 1 - y) * w * 4;
      const d = y * w * 4;
      for (let i = 0; i < w * 4; i++) px[d + i] = raw[s + i] / 255;
    }
  }
  const f: Frame = { w, h, px, cut, bits: c.float ? 32 : 8 };
  if (cache.size > 24) cache.delete(cache.keys().next().value!);
  cache.set(key, f);
  return f;
}

// ---------- Colorimétrie ----------

/** Les coefficients de luma (Kr, Kb). */
export const K: Record<Gamut, [number, number]> = { '601': [0.299, 0.114], '709': [0.2126, 0.0722], '2020': [0.2627, 0.0593] };

type XY = [number, number];
export interface Primaries {
  r: XY;
  g: XY;
  b: XY;
}
export const D65: XY = [0.3127, 0.329];
export const PRIM: Record<'601' | '709' | 'p3' | '2020', Primaries> = {
  '601': { r: [0.63, 0.34], g: [0.31, 0.595], b: [0.155, 0.07] },
  '709': { r: [0.64, 0.33], g: [0.3, 0.6], b: [0.15, 0.06] },
  p3: { r: [0.68, 0.32], g: [0.265, 0.69], b: [0.15, 0.06] },
  '2020': { r: [0.708, 0.292], g: [0.17, 0.797], b: [0.131, 0.046] },
};

type M3 = number[];
function inv3(m: M3): M3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}
/** La matrice RGB linéaire → XYZ d'un jeu de primaires (blanc D65). */
export function rgbToXyz(p: Primaries): M3 {
  const col = ([x, y]: XY) => [x / y, 1, (1 - x - y) / y];
  const [R, G, B] = [col(p.r), col(p.g), col(p.b)];
  const m = [R[0], G[0], B[0], R[1], G[1], B[1], R[2], G[2], B[2]];
  const W = col(D65);
  const mi = inv3(m);
  const S = [0, 1, 2].map((r) => mi[r * 3] * W[0] + mi[r * 3 + 1] * W[1] + mi[r * 3 + 2] * W[2]);
  return [m[0] * S[0], m[1] * S[1], m[2] * S[2], m[3] * S[0], m[4] * S[1], m[5] * S[2], m[6] * S[0], m[7] * S[1], m[8] * S[2]];
}
export const XYZ_TO_SRGB = inv3(rgbToXyz(PRIM['709']));

// ---------- Courbes de transfert (code 0–1 ↔ nits), les mêmes que scene.ts ----------

const PQ = { m1: 0.1593017578125, m2: 78.84375, c1: 0.8359375, c2: 18.8515625, c3: 18.6875 };
export function pqToNits(e: number): number {
  const p = Math.pow(Math.max(e, 0), 1 / PQ.m2);
  return 10000 * Math.pow(Math.max(p - PQ.c1, 0) / (PQ.c2 - PQ.c3 * p), 1 / PQ.m1);
}
export function nitsToPq(n: number): number {
  const y = Math.pow(Math.min(Math.max(n / 10000, 0), 1), PQ.m1);
  return Math.pow((PQ.c1 + PQ.c2 * y) / (1 + PQ.c3 * y), PQ.m2);
}
const HLG = { a: 0.17883277, b: 0.28466892, c: 0.55991073 };
const hlgInv = (e: number) => (e <= 0.5 ? (e * e) / 3 : (Math.exp((e - HLG.c) / HLG.a) + HLG.b) / 12);
const hlgFwd = (s: number) => (s <= 1 / 12 ? Math.sqrt(3 * Math.max(s, 0)) : HLG.a * Math.log(12 * s - HLG.b) + HLG.c);
const slogInv = (e: number) => {
  const v = e * 1023;
  return Math.max(v >= 171.2102946929 ? Math.pow(10, (v - 420) / 261.5) * 0.19 - 0.01 : ((v - 95) * 0.01125) / (171.2102946929 - 95), 0);
};
const slogFwd = (l: number) => (l >= 0.01125 ? 420 + 261.5 * Math.log10((l + 0.01) / 0.19) : 95 + (l * (171.2102946929 - 95)) / 0.01125) / 1023;

/** Le code d'un canal (0–1) en luminance affichée (nits), pour un gris (R = G = B). */
export function codeToNits(e: number, tr: Transfer): number {
  if (tr === 'pq') return pqToNits(e);
  if (tr === 'hlg') return 1000 * Math.pow(hlgInv(e), 1.2);
  if (tr === 'slog3') return slogInv(e) * 406;
  return Math.pow(Math.max(e, 0), 2.4) * 100;
}
export function nitsToCode(n: number, tr: Transfer): number {
  if (tr === 'pq') return nitsToPq(n);
  if (tr === 'hlg') return hlgFwd(Math.pow(n / 1000, 1 / 1.2));
  if (tr === 'slog3') return slogFwd(n / 406);
  return Math.pow(Math.max(n, 0) / 100, 1 / 2.4);
}
/** Le canal (code 0–1) en lumière relative (1 = 100 nits en SDR, 10 000 nits en PQ ÷ 100…). */
export function linear(e: number, tr: Transfer): number {
  return codeToNits(e, tr) / 100;
}
/** Une table code → nits (4096 entrées) pour les boucles sur les pixels. */
const luts = new Map<Transfer, Float32Array>();
export function nitsLut(tr: Transfer): Float32Array {
  let l = luts.get(tr);
  if (!l) {
    l = new Float32Array(4097);
    for (let i = 0; i <= 4096; i++) l[i] = codeToNits(i / 4096, tr);
    luts.set(tr, l);
  }
  return l;
}
export const lutAt = (l: Float32Array, e: number) => l[Math.max(0, Math.min(4096, Math.round(e * 4096)))];

/** Codes 10 bits, plage étroite : Y' 64–940, C 64–960. */
export const yCode = (y: number) => 64 + 876 * y;
export const cCode = (c: number) => 512 + 896 * c;
