// La vue des objets (R19, R20) : la pièce en perspective (sol quadrillé, murs du fond), l'auditeur
// au centre du sol (blanc) et chaque objet de la présentation à sa position (vert), numéroté par
// son canal (R20 : les objets inutilisés ne sont pas dessinés). Orbite au glisser ou aux flèches ; vues Angle, Left, Top,
// Right, Back. Coordonnées 0 à 1 : x gauche → droite, y avant → arrière, z sol → plafond.
import { useRef, useState } from 'react';
import { Segmented } from '@strata/ui';
import { useCanvas } from '../sim';
import { alpha, pal } from './paint';

export interface Obj3 {
  label: string;
  x: number;
  y: number;
  z: number;
  on: boolean;
}
type ViewName = 'Angle' | 'Left' | 'Top' | 'Right' | 'Back';
const VIEWS: Record<ViewName, [number, number]> = { Angle: [-35, 26], Left: [-90, 12], Top: [0, 89], Right: [90, 12], Back: [180, 18] };

type V3 = [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => {
  const l = Math.hypot(...a);
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** De la pièce (x, y, z de 0 à 1) au monde : X droite, Y haut, Z vers le fond. */
const world = (x: number, y: number, z: number): V3 => [x - 0.5, z * 0.7 - 0.35, y - 0.5];

export function Objects3d({ objects, label }: { objects: Obj3[]; label: string }) {
  const [view, setView] = useState<ViewName | null>('Angle');
  const cam = useRef<[number, number]>(VIEWS.Angle);
  const drag = useRef<{ x: number; y: number; a: [number, number] } | null>(null);
  const ref = useCanvas((ctx, w, h, _now, el) => {
    const p = pal(el);
    ctx.clearRect(0, 0, w, h);
    const [yaw, pitch] = cam.current.map((d) => (d * Math.PI) / 180);
    const D = 2.6;
    const eye: V3 = [D * Math.sin(yaw) * Math.cos(pitch), D * Math.sin(pitch), -D * Math.cos(yaw) * Math.cos(pitch)];
    const f = norm(sub([0, 0, 0], eye));
    const r = norm(cross(Math.abs(pitch) > 1.5 ? [0, 0, 1] : [0, 1, 0], f));
    const u = cross(f, r);
    const focal = Math.min(w, h) * 1.45;
    const proj = (q: V3): [number, number, number] => {
      const v = sub(q, eye);
      const z = dot(v, f);
      return [w / 2 + (dot(v, r) / z) * focal, h / 2 - (dot(v, u) / z) * focal, z];
    };
    const P = (x: number, y: number, z: number) => proj(world(x, y, z));
    const face = (pts: [number, number, number][], inward: V3, centre: V3, fill: string) => {
      if (dot(inward, sub(eye, centre)) <= 0) return;
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    };
    const wall = alpha(p.t3, p.dark ? 0.2 : 0.16);
    face([P(0, 0, 0), P(1, 0, 0), P(1, 1, 0), P(0, 1, 0)], [0, 1, 0], world(0.5, 0.5, 0), alpha(p.t3, p.dark ? 0.3 : 0.22));
    face([P(0, 1, 0), P(1, 1, 0), P(1, 1, 1), P(0, 1, 1)], [0, 0, -1], world(0.5, 1, 0.5), wall);
    face([P(0, 0, 0), P(0, 1, 0), P(0, 1, 1), P(0, 0, 1)], [1, 0, 0], world(0, 0.5, 0.5), wall);
    face([P(1, 0, 0), P(1, 1, 0), P(1, 1, 1), P(1, 0, 1)], [-1, 0, 0], world(1, 0.5, 0.5), wall);
    face([P(0, 0, 0), P(1, 0, 0), P(1, 0, 1), P(0, 0, 1)], [0, 0, 1], world(0.5, 0, 0.5), wall);
    // Le quadrillage du sol et les arêtes.
    ctx.lineWidth = 1;
    ctx.strokeStyle = alpha(p.t2, 0.28);
    ctx.beginPath();
    for (let k = 1; k < 4; k++) {
      const a = P(k / 4, 0, 0);
      const b = P(k / 4, 1, 0);
      const c = P(0, k / 4, 0);
      const d = P(1, k / 4, 0);
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.moveTo(c[0], c[1]);
      ctx.lineTo(d[0], d[1]);
    }
    ctx.stroke();
    ctx.strokeStyle = alpha(p.t2, 0.5);
    ctx.beginPath();
    const E: [V3, V3][] = [];
    for (const a of [0, 1])
      for (const b of [0, 1]) {
        E.push([
          [0, a, b],
          [1, a, b],
        ]);
        E.push([
          [a, 0, b],
          [a, 1, b],
        ]);
        E.push([
          [a, b, 0],
          [a, b, 1],
        ]);
      }
    for (const [a, b] of E) {
      const x = P(...a);
      const y = P(...b);
      ctx.moveTo(x[0], x[1]);
      ctx.lineTo(y[0], y[1]);
    }
    ctx.stroke();
    // L'auditeur et les objets, du plus loin au plus près.
    const items = [{ label: '', x: 0.5, y: 0.5, z: 0, on: false, me: true }, ...objects.filter((o) => o.on).map((o) => ({ ...o, me: false }))]
      .map((o) => ({ o, q: P(o.x, o.y, o.z) }))
      .sort((a, b) => b.q[2] - a.q[2]);
    for (const { o, q } of items) {
      const rad = Math.max(4, (0.045 * focal) / q[2]);
      const col = o.me ? (p.dark ? '#e9ebf2' : '#ffffff') : o.on ? p.ok : p.t3;
      const g = ctx.createRadialGradient(q[0] - rad * 0.35, q[1] - rad * 0.35, rad * 0.1, q[0], q[1], rad);
      g.addColorStop(0, '#ffffff');
      g.addColorStop(0.35, col);
      g.addColorStop(1, alpha(col, 0.75));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(q[0], q[1], rad, 0, Math.PI * 2);
      ctx.fill();
      if (o.me) {
        ctx.strokeStyle = alpha(p.t3, 0.6);
        ctx.stroke();
      }
      if (o.label) {
        ctx.fillStyle = p.t1;
        ctx.font = `600 ${Math.max(11, rad * 0.9)}px Inter, system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(o.label, q[0], q[1] + rad + 2);
      }
    }
  });
  const go = (v: ViewName) => {
    setView(v);
    cam.current = VIEWS[v];
  };
  return (
    <div className="au-3d">
      <canvas
        ref={ref}
        className="au-3d-c"
        role="img"
        aria-label={label}
        tabIndex={0}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, a: [...cam.current] };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          cam.current = [d.a[0] + (e.clientX - d.x) * 0.5, Math.max(-10, Math.min(89, d.a[1] + (e.clientY - d.y) * 0.4))];
          setView(null);
        }}
        onPointerUp={() => (drag.current = null)}
        onKeyDown={(e) => {
          const k: Record<string, [number, number]> = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, 6], ArrowDown: [0, -6] };
          const m = k[e.key];
          if (!m) return;
          e.preventDefault();
          cam.current = [cam.current[0] + m[0], Math.max(-10, Math.min(89, cam.current[1] + m[1]))];
          setView(null);
        }}
      />
      <Segmented<ViewName> className="au-3d-views" value={view ?? ('' as ViewName)} onChange={go} options={(Object.keys(VIEWS) as ViewName[]).map((v) => ({ value: v, label: v }))} />
    </div>
  );
}
