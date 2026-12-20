// Network › Flows en LIVE : une ligne par flux et par chemin (nom, chemin, norme, OK / Errors,
// bande d'historique), dépliée : débit et pertes par seconde, puis la grille des mesures du Core.
// Ce que le Core ne mesure pas reste « – » (raison au survol), jamais 0.
import { useState } from 'react';
import { ChevronDown, ChevronRight, Network } from 'lucide-react';
import { Badge, Empty } from '@strata/ui';
import { fmtDur } from '../demo';
import { usePal } from '../netcharts';
import { capability } from './capability';
import { useLiveCtx } from './context';
import type { FlowMeas, PathMeas, Snap } from './feed';
import { DASH, Stack, Unavailable, bySecond, fmtCount, fmtMbps, fmtPpsV, fmtUs, useDraw } from './parts';

const TYPE = { video: 'Video', audio: 'Audio', anc: 'Ancillary' } as const;
/** La fenêtre de la bande d'historique et du badge (s). */
const SPARK_S = 90;

/** Ce qu'un chemin a donné à chaque mesure gardée : (instant, paquets, pertes, débit). */
export function pathSeries(snaps: Snap[], flow: string, role: string) {
  const out: { at: number; packets: number | null; lost: number | null; mbps: number | null; state: string }[] = [];
  for (const s of snaps) {
    const p = s.flows.find((f) => f.id === flow)?.paths.find((x) => x.role === role);
    if (!p || s.at === null) continue;
    out.push({ at: s.at, packets: p.packets.interval, lost: p.lost.interval, mbps: p.mbps.last, state: p.state });
  }
  return out;
}

function Spark({ series, end }: { series: ReturnType<typeof pathSeries>; end: number }) {
  const pal = usePal();
  const ref = useDraw(
    (ctx, w, h, el) => {
      const p = pal(el);
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = p.well;
      ctx.fillRect(0, 0, w, h);
      const bw = w / SPARK_S;
      for (const s of series) {
        const k = Math.round((end - s.at) / 1000);
        if (k < 0 || k >= SPARK_S) continue;
        const x = w - (k + 1) * bw;
        if (s.lost !== null && s.lost > 0) {
          ctx.fillStyle = p.err;
          ctx.fillRect(x, 0, Math.max(1, bw - 1), h);
        } else if (s.packets !== null && s.packets > 0) {
          ctx.fillStyle = p.ok;
          ctx.fillRect(x, h * 0.35, Math.max(1, bw - 1), h * 0.65);
        } else if (s.packets === 0) {
          ctx.fillStyle = p.errSoft;
          ctx.fillRect(x, 0, Math.max(1, bw - 1), h);
        }
      }
    },
    [series, end],
  );
  return <canvas ref={ref} className="vb-spark" aria-hidden />;
}

function Measures({ f, p, snap }: { f: FlowMeas; p: PathMeas; snap: Snap }) {
  const nm = snap.notMeasured ?? {};
  const win = `${snap.windowS ?? 60} s`;
  const [ip, port] = (p.address ?? '').split(/:(?=\d+$)/);
  const delay = (v: number | null) => (f.delayValid ? fmtUs(v, 1) : DASH);
  const cells: [string, string, string?, string?][] = [
    ['Transport format', f.standard ? `${f.standard} ${TYPE[f.essence]}` : DASH],
    ['Signal', f.signal && f.signalSince !== null && snap.at !== null ? fmtDur(snap.at - f.signalSince) : DASH],
    ['IP address', ip || DASH, port ? `:${port}` : undefined],
    ['Interface', p.role, p.state === 'down' ? 'down' : p.state === 'unknown' ? undefined : 'up'],
    ['Errors', fmtCount(p.lost.total)],
    ['Packet loss', fmtCount(p.lost.total), p.lost.interval ? `+${p.lost.interval}` : undefined],
    ['Wrong SSRC', fmtCount(f.wrongSsrc.total)],
    ['Wrong payload type', fmtCount(f.wrongPt.total)],
    ['IP source', DASH, undefined, nm.srcIp],
    ['MAC source', DASH, undefined, nm.mac],
    ['IP TTL', DASH, undefined, nm.ttl],
    ['IP DSCP', DASH, undefined, nm.dscp],
    ['Avg IAT', DASH, undefined, nm.iat],
    ['Min IAT', DASH, undefined, nm.iat],
    ['Max IAT', DASH, undefined, nm.iat],
    ['Duplicates', f.redundant ? fmtCount(f.duplicates.total) : DASH],
    ['Avg bitrate', fmtMbps(p.mbps.avg), undefined, win],
    ['Min bitrate', fmtMbps(p.mbps.min), undefined, win],
    ['Max bitrate', fmtMbps(p.mbps.max), undefined, win],
    ['Avg packet rate', fmtPpsV(p.pps.avg), undefined, win],
    ['Avg delay', delay(f.delayUs.avg), undefined, f.delayValid ? win : 'PTP not locked'],
    ['Min delay', delay(f.delayUs.min), undefined, f.delayValid ? win : 'PTP not locked'],
    ['Max delay', delay(f.delayUs.max), undefined, f.delayValid ? win : 'PTP not locked'],
    ['Format', f.rate?.format ?? f.format ?? DASH],
  ];
  return (
    <div className="vb-meas">
      {cells.map(([label, v, dim, title]) => (
        <div key={label} title={title}>
          <label>{label}</label>
          <div className="v">
            {v}
            {v !== DASH && dim && <span className={dim.startsWith(':') ? 'port' : 'dim'}>{dim}</span>}
          </div>
        </div>
      ))}
    </div>
  );
}

function Row({ f, p, open, onToggle }: { f: FlowMeas; p: PathMeas; open: boolean; onToggle: () => void }) {
  const { snap, snaps, end, mode } = useLiveCtx();
  const series = pathSeries(snaps, f.id, p.role).filter((s) => s.at > end - SPARK_S * 1000);
  const known = series.some((s) => s.packets !== null);
  const errors = series.some((s) => (s.lost ?? 0) > 0 || s.packets === 0);
  const windowMs = 120_000;
  const mbps = bySecond(series.map((s) => [s.at, s.mbps]));
  const lost = bySecond(series.map((s) => [s.at, s.lost]));
  return (
    <div className={`vb-flow${open ? ' open' : ''}`} data-flow={`${f.id}/${p.role}`}>
      <button type="button" className="vb-flow-row" aria-expanded={open} onClick={onToggle}>
        <span className="nm">
          {f.name}
          <span className="role">{p.role}</span>
        </span>
        <span className="vb-type">
          <Badge>{f.standard?.replace(/^ST /, '') ?? DASH}</Badge>
        </span>
        <span className="vb-badge">{known ? <Badge tone={errors ? 'bad' : 'ok'}>{errors ? 'Errors' : 'OK'}</Badge> : <Badge>{DASH}</Badge>}</span>
        <Spark series={series} end={end} />
        {open ? <ChevronDown className="chev" size={18} strokeWidth={2.2} /> : <ChevronRight className="chev" size={18} strokeWidth={2.2} />}
      </button>
      {open && snap && (
        <div className="vb-flow-detail">
          <Stack
            label="Bitrate / Drops"
            end={end}
            windowMs={windowMs}
            panels={[
              { title: 'Mbps', series: [{ color: 1, at: (t) => mbps.get(t) ?? null }], zero: true },
              { title: 'Drops', series: [{ color: 4, at: (t) => lost.get(t) ?? null }], min: 0, max: 1 },
            ]}
          />
          <div className="vb-live-iat">
            <Unavailable cap={capability('network.flows.iat', mode)} label="Packet IAT" />
          </div>
          <Measures f={f} p={p} snap={snap} />
        </div>
      )}
    </div>
  );
}

const open0: Record<string, string[]> = {};

export function LiveFlows() {
  const { snap, src } = useLiveCtx();
  const [open, setOpen] = useState<string[]>(() => open0[src.key] ?? []);
  const toggle = (id: string) => {
    const next = open.includes(id) ? open.filter((x) => x !== id) : [...open, id];
    open0[src.key] = next;
    setOpen(next);
  };
  if (!snap || !snap.flows.length) return <Empty icon={Network} text={snap?.at == null ? 'No data' : 'No IP flow'} />;
  return (
    <div className="vb-flows">
      {snap.flows.flatMap((f) =>
        f.paths.map((p) => {
          const id = `${f.id}/${p.role}`;
          return <Row key={id} f={f} p={p} open={open.includes(id)} onToggle={() => toggle(id)} />;
        }),
      )}
    </div>
  );
}
