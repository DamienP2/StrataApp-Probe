// L'image du moniteur, en WebGL : une source synthétique (deux scènes HDR codées en PQ, une mire
// SDR), puis la chaîne d'affichage du moniteur, la même que celle de Probe (probe/grade.ts) :
// lecture selon la courbe choisie (SDR, HLG, PQ, S-Log3), Rec. 2020 → Rec. 709, tone mapping,
// LUT vers sRGB, fausses couleurs en nits (HDR), zébras (SDR). La source n'est jamais modifiée :
// seules la lecture et l'affichage changent.
import type { Gamut, Transfer } from './demo';

export interface Look {
  scene: 0 | 1 | 2 | 3;
  transfer: Transfer;
  gamut: Gamut;
  lut: boolean;
  tmap: boolean;
  fcolor: boolean;
  zebra: boolean;
  tear: number;
  tearY: number;
}

export const VERT = `attribute vec2 p; varying vec2 uv;
void main() { uv = vec2((p.x + 1.0) * 0.5, (1.0 - p.y) * 0.5); gl_Position = vec4(p, 0.0, 1.0); }`;

export const FRAG = `precision highp float;
varying vec2 uv;
uniform vec2 res;
uniform float t;
uniform int scene;
uniform int transfer;
uniform int wide;
uniform int lut;
uniform int tmap;
uniform int fcolor;
uniform int zebra;
uniform float tear;
uniform float tearY;
uniform int raw;

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) { float v = 0.0; float a = 0.5; for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.03 + 17.1; a *= 0.5; } return v; }

vec3 pqEnc(vec3 nits) {
  vec3 y = clamp(nits / 10000.0, 0.0, 1.0);
  vec3 p = pow(y, vec3(0.1593017578125));
  return pow((0.8359375 + 18.8515625 * p) / (1.0 + 18.6875 * p), vec3(78.84375));
}
vec3 pqToNits(vec3 e) {
  float m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
  vec3 p = pow(max(e, 0.0), vec3(1.0 / m2));
  return 10000.0 * pow(max(p - c1, 0.0) / (c2 - c3 * p), vec3(1.0 / m1));
}
vec3 hlgToNits(vec3 e) {
  float a = 0.17883277, b = 0.28466892, c = 0.55991073;
  vec3 lo = e * e / 3.0;
  vec3 hi = (exp((e - c) / a) + b) / 12.0;
  vec3 s = mix(lo, hi, step(0.5, e));
  float y = dot(s, vec3(0.2627, 0.6780, 0.0593));
  return 1000.0 * s * pow(max(y, 1e-6), 0.2);
}
vec3 slog3ToNits(vec3 e) {
  vec3 v = e * 1023.0;
  vec3 hi = pow(vec3(10.0), (v - 420.0) / 261.5) * 0.19 - 0.01;
  vec3 lo = (v - 95.0) * 0.01125 / (171.2102946929 - 95.0);
  return max(mix(lo, hi, step(171.2102946929, v)), 0.0) * 406.0;
}

// Scène 1 : une clairière la nuit, une sphère lumineuse, des pierres levées, de l'eau.
vec3 forest(vec2 uv, float t) {
  vec2 p = vec2((uv.x - 0.5) * 1.7778, uv.y);
  vec3 col = mix(vec3(0.012, 0.04, 0.05), vec3(0.004, 0.014, 0.022), uv.y) * 70.0;
  float br = fbm(vec2(p.x * 3.0, p.y * 4.0) + vec2(0.0, t * 0.01));
  float vein = smoothstep(0.035, 0.0, abs(fbm(p * vec2(5.0, 3.5) + 3.1) - 0.5));
  col *= 0.45 + 1.1 * br;
  col = mix(col, col * 0.15, vein * smoothstep(0.75, 0.2, uv.y));
  float w = 0.04 + uv.y * 0.32;
  float shaft = exp(-pow(p.x / w, 2.0)) * pow(max(1.0 - uv.y, 0.0), 1.7) * (0.85 + 0.15 * sin(t * 0.7 + p.x * 23.0));
  col += vec3(0.8, 0.95, 1.0) * shaft * 240.0 * (0.6 + 0.6 * fbm(vec2(p.x * 30.0, uv.y * 3.0 - t * 0.2)));
  col += vec3(1.0, 0.92, 0.78) * exp(-pow(p.x / 0.05, 2.0)) * pow(max(1.0 - uv.y, 0.0), 9.0) * 2200.0;
  vec2 d = p - vec2(0.0, 0.55);
  float dist = length(d * vec2(1.0, 1.05));
  float r = 0.21;
  float inside = smoothstep(r, r - 0.006, dist);
  float rim = smoothstep(r - 0.05, r, dist) * inside;
  float sw = fbm(d * 8.0 + vec2(t * 0.12, -t * 0.08));
  float lines = pow(1.0 - abs(sin(sw * 13.0 + t * 0.4)), 14.0);
  vec3 orb = vec3(0.22, 0.72, 1.0) * (35.0 + 260.0 * rim + 950.0 * lines + 110.0 * sw);
  col = mix(col, orb + col * 0.4, inside * 0.9);
  col += vec3(0.2, 0.68, 1.0) * exp(-max(dist - r, 0.0) * 13.0) * 70.0 * (1.0 - inside);
  for (int i = 0; i < 7; i++) {
    float fi = float(i);
    float cx = -0.75 + fi * 0.25 + (hash(vec2(fi, 3.0)) - 0.5) * 0.08;
    if (abs(cx) < 0.12) cx += 0.24 * sign(cx + 0.001);
    float hw = 0.03 + hash(vec2(fi, 4.0)) * 0.035;
    float top = 0.42 + hash(vec2(fi, 5.0)) * 0.22;
    float lean = (hash(vec2(fi, 6.0)) - 0.5) * 0.25;
    float x = p.x - cx - (0.95 - uv.y) * lean;
    float m = smoothstep(hw, hw - 0.004, abs(x)) * smoothstep(top, top + 0.012, uv.y + 0.02 * (x / hw) * (x / hw)) * step(uv.y, 0.95);
    float lit = clamp(-sign(cx) * x / hw * 0.5 + 0.5, 0.0, 1.0);
    vec3 stone = vec3(0.05, 0.1, 0.11) * (6.0 + 26.0 * fbm(vec2(x * 40.0, uv.y * 25.0))) + vec3(0.3, 0.75, 1.0) * pow(lit, 6.0) * 45.0;
    col = mix(col, stone, m);
  }
  float g = smoothstep(0.8, 0.84, uv.y);
  float ripple = pow(0.5 + 0.5 * sin(uv.y * 160.0 - t * 1.6 + fbm(vec2(p.x * 6.0, uv.y * 30.0)) * 7.0), 26.0);
  vec3 water = col * 0.3 + vec3(0.35, 0.85, 1.0) * ripple * exp(-pow(p.x / 0.5, 2.0)) * 520.0 + vec3(0.1, 0.3, 0.35) * 4.0;
  col = mix(col, water, g);
  vec2 cell = floor(uv * vec2(96.0, 54.0));
  float hh = hash(cell + 7.0);
  if (hh > 0.988) {
    float s = smoothstep(0.22, 0.0, length(fract(uv * vec2(96.0, 54.0)) - 0.5));
    col += vec3(0.6, 0.9, 1.0) * s * (300.0 + 2400.0 * hash(cell + 1.0)) * (0.5 + 0.5 * sin(t * 2.6 + hh * 60.0));
  }
  return col;
}

// Scène 2 : un ciel d'aurores au-dessus de montagnes, la lune, un lac.
vec3 aurora(vec2 uv, float t) {
  vec2 p = vec2((uv.x - 0.5) * 1.7778, uv.y);
  float yy = uv.y < 0.74 ? uv.y : 1.48 - uv.y;
  vec3 col = mix(vec3(0.01, 0.02, 0.06), vec3(0.03, 0.05, 0.1), yy) * 60.0;
  vec2 cell = floor(vec2(uv.x, yy) * vec2(160.0, 90.0));
  float hh = hash(cell);
  if (hh > 0.993) col += vec3(0.9, 0.95, 1.0) * smoothstep(0.3, 0.0, length(fract(vec2(uv.x, yy) * vec2(160.0, 90.0)) - 0.5)) * (150.0 + 900.0 * hash(cell + 3.0));
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float y0 = 0.2 + fi * 0.08 + 0.06 * sin(p.x * (2.0 + fi) + t * (0.15 + fi * 0.05)) + 0.08 * (fbm(vec2(p.x * 2.0 + t * 0.05, fi)) - 0.5);
    float band = exp(-pow((yy - y0) / (0.035 + 0.02 * fi), 2.0));
    float curt = 0.4 + 0.6 * fbm(vec2(p.x * 22.0 + t * 0.4, fi * 7.0));
    vec3 c = mix(vec3(0.15, 1.0, 0.45), vec3(0.75, 0.3, 1.0), fi * 0.45);
    col += c * band * curt * (180.0 + 260.0 * fi);
  }
  vec2 m = p - vec2(0.42, 0.14);
  col = mix(col, vec3(1.0, 0.96, 0.88) * 3200.0, smoothstep(0.034, 0.03, length(m)));
  col += vec3(1.0, 0.95, 0.85) * exp(-length(m) * 24.0) * 140.0;
  float ridge = 0.6 + 0.09 * fbm(vec2(p.x * 2.2, 1.0)) + 0.05 * sin(p.x * 3.0);
  if (uv.y < 0.74 && uv.y > ridge) {
    float snow = smoothstep(0.55, 0.75, fbm(vec2(p.x * 18.0, uv.y * 30.0))) * smoothstep(ridge + 0.06, ridge, uv.y);
    col = vec3(0.02, 0.03, 0.05) * 18.0 + vec3(0.8, 0.85, 1.0) * snow * 70.0;
  }
  if (uv.y >= 0.74) {
    col *= 0.35 + 0.15 * sin(uv.y * 300.0 + t * 2.0 + fbm(vec2(p.x * 8.0, uv.y * 40.0)) * 5.0);
    col += vec3(0.02, 0.03, 0.05) * 6.0;
  }
  return col;
}

// Scène 3 : la mire de barres SDR (code 0–1, Rec. 709).
vec3 bars(vec2 uv, float t) {
  float x = uv.x;
  float y = uv.y;
  float b = 0.75 / 7.0;
  int k = int(floor((x - 0.125) / b));
  if (y < 0.58) {
    if (x < 0.125 || x >= 0.875) return vec3(0.4);
    if (k == 0) return vec3(0.75);
    if (k == 1) return vec3(0.75, 0.75, 0.0);
    if (k == 2) return vec3(0.0, 0.75, 0.75);
    if (k == 3) return vec3(0.0, 0.75, 0.0);
    if (k == 4) return vec3(0.75, 0.0, 0.75);
    if (k == 5) return vec3(0.75, 0.0, 0.0);
    return vec3(0.0, 0.0, 0.75);
  }
  if (y < 0.665) {
    if (x < 0.125) return vec3(0.0, 1.0, 1.0);
    if (x < 0.233) return vec3(1.0);
    if (x >= 0.875) return vec3(0.0, 0.0, 1.0);
    return vec3(0.75);
  }
  if (y < 0.75) {
    if (x < 0.125) return vec3(1.0, 1.0, 0.0);
    if (x >= 0.875) return vec3(1.0, 0.0, 0.0);
    if (x < 0.233) return vec3(0.0);
    float r = (x - 0.233) / (0.875 - 0.233);
    float s = fract(t * 0.25);
    return abs(r - s) < 0.002 ? vec3(0.5) : vec3(r);
  }
  if (x < 0.125 || x >= 0.875) return vec3(0.15);
  if (x > 0.3 && x < 0.5) {
    vec2 q = vec2((x - 0.3) * 1.7778 / 0.2 * 0.2, (y - 0.75) / 0.25 * 0.25);
    float c1 = abs(length(q - vec2(0.09, 0.12)) - 0.035);
    float c2 = abs(length(q - vec2(0.18, 0.12)) - 0.035);
    return min(c1, c2) < 0.003 ? vec3(0.0) : vec3(1.0);
  }
  if (x > 0.62 && x < 0.66) return vec3(0.02);
  if (x > 0.7 && x < 0.74) return vec3(0.04);
  return vec3(0.0);
}

vec3 decode(vec3 e) {
  if (transfer == 2) return pqToNits(e);
  if (transfer == 1) return hlgToNits(e);
  if (transfer == 3) return slog3ToNits(e);
  return pow(e, vec3(2.4)) * 100.0;
}
vec3 toDisplay(vec3 x) {
  vec3 m = x * (1.0 + x / 16.0) / (1.0 + x);
  return pow(clamp(m, 0.0, 1.0), vec3(1.0 / 2.4));
}

void main() {
  vec2 st = uv;
  if (tear > 0.0 && abs(st.y - tearY) < 0.06 * tear + 0.01) {
    float row = floor(st.y * 90.0);
    st.x = fract(st.x + (hash(vec2(row, floor(tearY * 100.0))) - 0.5) * 0.12 * tear);
    st = floor(st * vec2(120.0, 68.0)) / vec2(120.0, 68.0);
  }
  if (scene == 0) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
  vec3 sig;
  if (scene == 3) sig = bars(st, t);
  else sig = pqEnc(scene == 1 ? forest(st, t) : aurora(st, t));
  if (raw == 1) { gl_FragColor = vec4(sig, 1.0); return; }
  vec3 c = sig;
  vec3 nits = decode(sig);
  if (transfer != 0 && lut == 1) {
    vec3 lin = nits / 203.0;
    if (wide == 1) lin = mat3(1.6605, -0.1246, -0.0182, -0.5876, 1.1329, -0.1006, -0.0728, -0.0083, 1.1187) * lin;
    c = tmap == 1 ? toDisplay(max(lin, 0.0)) : pow(clamp(lin, 0.0, 1.0), vec3(1.0 / 2.4));
  }
  if (fcolor == 1 && transfer != 0) {
    float y = dot(nits, vec3(0.2627, 0.6780, 0.0593));
    vec3 g = vec3(dot(c, vec3(0.2126, 0.7152, 0.0722)));
    if (y < 0.5) c = vec3(0.12, 0.2, 0.78);
    else if (y > 1000.0) c = vec3(0.95, 0.12, 0.1);
    else if (y > 400.0) c = vec3(1.0, 0.55, 0.05);
    else if (y > 203.0) c = vec3(1.0, 0.9, 0.2);
    else c = g;
  }
  if (zebra == 1 && dot(sig, vec3(0.2126, 0.7152, 0.0722)) >= 0.98) {
    if (mod(gl_FragCoord.x + gl_FragCoord.y + t * 40.0, 14.0) < 7.0) c = vec3(0.0);
  }
  gl_FragColor = vec4(c, 1.0);
}`;

/** Dessine l'image dans `cv` à chaque appel de `frame`. */
export function createScene(cv: HTMLCanvasElement) {
  const gl = cv.getContext('webgl', { premultipliedAlpha: false, antialias: false, preserveDrawingBuffer: false });
  if (!gl) return null;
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
  const u = (n: string) => gl.getUniformLocation(prog, n);
  const U = { res: u('res'), t: u('t'), scene: u('scene'), transfer: u('transfer'), wide: u('wide'), lut: u('lut'), tmap: u('tmap'), fcolor: u('fcolor'), zebra: u('zebra'), tear: u('tear'), tearY: u('tearY') };
  return {
    frame(look: Look, seconds: number) {
      const r = cv.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.min(1920, Math.round(r.width * dpr));
      const h = Math.min(1080, Math.round(r.height * dpr));
      if (w < 2 || h < 2) return;
      if (cv.width !== w || cv.height !== h) {
        cv.width = w;
        cv.height = h;
      }
      gl.viewport(0, 0, w, h);
      gl.uniform2f(U.res, w, h);
      gl.uniform1f(U.t, seconds);
      gl.uniform1i(U.scene, look.scene);
      gl.uniform1i(U.transfer, { sdr: 0, hlg: 1, pq: 2, slog3: 3 }[look.transfer]);
      gl.uniform1i(U.wide, look.gamut === '2020' ? 1 : 0);
      gl.uniform1i(U.lut, look.lut ? 1 : 0);
      gl.uniform1i(U.tmap, look.tmap ? 1 : 0);
      gl.uniform1i(U.fcolor, look.fcolor ? 1 : 0);
      gl.uniform1i(U.zebra, look.zebra ? 1 : 0);
      gl.uniform1f(U.tear, look.tear);
      gl.uniform1f(U.tearY, look.tearY);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    dispose() {
      gl.deleteBuffer(buf);
      gl.deleteProgram(prog);
    },
  };
}
