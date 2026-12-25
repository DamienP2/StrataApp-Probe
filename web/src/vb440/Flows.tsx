// Network › Flows (R01) : une ligne par flux (nom, chemin, OK / Errors, bande d'historique,
// chevron) ; un clic déplie sur place le graphe IAT / Drops, le graphe Packet IAT et la grille des
// mesures. Un tiret « – » quand une mesure n'existe pas, jamais 0 à sa place.
import { useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Badge, t } from '@strata/ui';
import { flowTone, measures, type Flow, type Service } from './demo';
import { drawIatDrops, drawPacketIat, drawSpark, readGeo, type Geo } from './charts';
import { Layer, Pace } from './scroll';
import { sim, useCanvas, useNow } from './sim';

/** La géométrie relue au redimensionnement (pas à chaque image). */
function useGeo() {
  const geo = useRef<{ g: Geo; w: number; theme: string } | null>(null);
  return (el: HTMLCanvasElement, w: number): Geo => {
    const theme = document.documentElement.dataset.theme ?? '';
    if (!geo.current || geo.current.w !== w || geo.current.theme !== theme) geo.current = { g: readGeo(el), w, theme };
    return geo.current.g;
  };
}

/** Le calque qui défile d'un canevas, et sa cadence. */
function useScroll(): [Layer, Pace] {
  const [x] = useState<[Layer, Pace]>(() => [new Layer(), new Pace()]);
  return x;
}

/** Le nombre de secondes du graphe IAT / Drops pour une largeur de volet. */
const historySeconds = (paneW: number, g: Geo) => Math.max(10, Math.round((paneW - g.gutter - g.axisW) / g.c1PxPerS));

function Spark({ f, paneW }: { f: Flow; paneW: () => number }) {
  const geo = useGeo();
  const [layer, pace] = useScroll();
  const ref = useCanvas((ctx, w, h, now, el) => {
    const g = geo(el, w);
    const secs = historySeconds(paneW(), g);
    if (sim.smooth && !pace.due(now, w / secs / 1000, `${f.id}|${w}|${h}|${g.col.well}|${Math.floor(now / 250)}`)) return;
    drawSpark(ctx, w, h, now, f, g, secs, layer);
  });
  return <canvas ref={ref} className="vb-spark" aria-hidden />;
}

function Chart({ f, kind }: { f: Flow; kind: 'drops' | 'iat' }) {
  const geo = useGeo();
  const [layer, pace] = useScroll();
  const ref = useCanvas((ctx, w, h, now, el) => {
    const g = geo(el, w);
    if (sim.smooth && !pace.due(now, (kind === 'drops' ? g.c1PxPerS : g.c2PxPerS) / 1000, `${f.id}|${w}|${h}|${g.col.well}|${Math.floor(now / 250)}`)) return;
    (kind === 'drops' ? drawIatDrops : drawPacketIat)(ctx, w, h, now, f, g, layer);
  });
  return <canvas ref={ref} className={`vb-chart ${kind}`} role="img" aria-label={kind === 'drops' ? 'IAT / Drops' : 'Packet IAT'} />;
}

function Measures({ f }: { f: Flow }) {
  const now = useNow(500);
  return (
    <div className="vb-meas">
      {measures(f, now).map((m) => (
        <div key={m.label} title={m.title}>
          <label>{m.label}</label>
          <div className="v">
            {m.value ?? '–'}
            {m.value !== null && m.dim && <span className={m.dim.startsWith(':') ? 'port' : 'dim'}>{m.dim}</span>}
          </div>
        </div>
      ))}
    </div>
  );
}

function Row({ svc, f, open, onToggle, paneW }: { svc: Service; f: Flow; open: boolean; onToggle: () => void; paneW: () => number }) {
  const now = useNow(250);
  const g = useRef<Geo | null>(null);
  const el = useRef<HTMLDivElement | null>(null);
  if (!g.current && el.current) g.current = readGeo(el.current);
  const secs = g.current ? historySeconds(paneW(), g.current) : 86;
  const tone = flowTone(svc, f, now, secs * 1000);
  return (
    <div className={`vb-flow${open ? ' open' : ''}`} ref={el} data-flow={f.id}>
      <button type="button" className="vb-flow-row" aria-expanded={open} onClick={onToggle}>
        <span className="nm">
          {f.name}
          <span className="role">{f.role}</span>
        </span>
        <span className="vb-type">
          <Badge>{f.transport.replace(/^ST /, '').replace(/ .*$/, '')}</Badge>
        </span>
        <span className="vb-badge">
          {svc.live?.cut ? <Badge>{t(svc.live.cut)}</Badge> : <Badge tone={tone}>{tone === 'ok' ? 'OK' : 'Errors'}</Badge>}
        </span>
        <Spark f={f} paneW={paneW} />
        {open ? <ChevronDown className="chev" size={18} strokeWidth={2.2} /> : <ChevronRight className="chev" size={18} strokeWidth={2.2} />}
      </button>
      {open && (
        <div className="vb-flow-detail">
          <Chart f={f} kind="drops" />
          <Chart f={f} kind="iat" />
          <Measures f={f} />
        </div>
      )}
    </div>
  );
}

export function FlowsView({ svc, open, setOpen }: { svc: Service; open: string[]; setOpen: (v: string[]) => void }) {
  const pane = useRef<HTMLDivElement | null>(null);
  const paneW = () => pane.current?.clientWidth ?? 1000;
  const [, force] = useState(0);
  return (
    <div className="vb-flows" ref={(n) => {
      if (n && !pane.current) {
        pane.current = n;
        force(1);
      }
    }}>
      {svc.flows.map((f) => (
        <Row key={f.id} svc={svc} f={f} open={open.includes(f.id)} paneW={paneW} onToggle={() => setOpen(open.includes(f.id) ? open.filter((x) => x !== f.id) : [...open, f.id])} />
      ))}
    </div>
  );
}
