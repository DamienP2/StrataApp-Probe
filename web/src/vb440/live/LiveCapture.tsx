// Network › Capture en LIVE : le formulaire de la maquette (R03), la capture faite par le backend
// (AF_PACKET, pcap aux nanosecondes) et la liste des captures du serveur : progression, arrêt,
// téléchargement du fichier, suppression ; ce que chaque capture a mesuré sur ses paquets.
import { Fragment, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Download, HardDriveDownload, Square, Trash2 } from 'lucide-react';
import { Badge, t } from '@strata/ui';
import { api } from '../../api';
import { usePoll } from '../../poll';
import { flowBps, flowPps, fmtBps, fmtPps, type Service } from '../demo';
import { dateTime } from '../demo-net';
import { useNow } from '../sim';
import type { Cap } from './capability';
import { useLiveCtx } from './context';
import { DASH, fmtCount, fmtUs } from './parts';
import '../net.css';
import { can } from '../../rights';

interface Form {
  timeMs: string;
  frames: string;
  packets: string;
  ptp: boolean;
  align: boolean;
  rolling: boolean;
  errored: boolean;
}
let form: Form = { timeMs: '10000', frames: '0', packets: '10000', ptp: true, align: true, rolling: false, errored: false };
const picks: Record<string, string[]> = {};

type JobState = 'armed' | 'capturing' | 'writing' | 'done' | 'stopped' | 'failed';
interface FlowSeen {
  flow: string;
  name: string;
  path: string;
  packets: number;
  lost: number;
  late: number;
  duplicates: number;
  ssrcChanges: number;
  frames: number;
  iatMinUs: number | null;
  iatAvgUs: number | null;
  iatMaxUs: number | null;
  ttl: number | null;
  dscp: number | null;
  src: string | null;
  ssrc: number | null;
  pt: number | null;
}
interface Job {
  id: number;
  name: string;
  source: string;
  targets: { flow: string; name: string; path: string; addr: string; video: boolean }[];
  opts: { timeMs: number; frames: number; packets: number; ptp: boolean; rolling: boolean };
  state: JobState;
  started: number;
  ended: number | null;
  packets: number;
  bytes: number;
  error: string | null;
  note: string | null;
  /** Il peut l'arrêter et la supprimer (la sienne, ou le droit sur celles des autres). */
  mine?: boolean;
  flows: FlowSeen[];
  dropped: number;
  localDrops: number | null;
}
interface Jobs {
  jobs: Job[];
  used: number;
  store: number;
  now: number;
}

const fmtOr = (v: number | null, f: (x: number) => string) => (v === null ? DASH : f(v));
const num = (s: string) => (/^\s*\d+\s*$/.test(s) ? Number(s) : NaN);
const TYPE = { video: 'Video', audio: 'Audio', anc: 'Ancillary' } as const;
const STATE: Record<JobState, string> = { armed: 'Armed', capturing: 'Capturing', writing: 'Writing', done: 'Done', stopped: 'Stopped', failed: 'Failed' };
const TONE = { armed: 'accent', capturing: 'accent', writing: 'accent', done: 'ok', stopped: 'warn', failed: 'bad' } as const;
export function fmtBytes(b: number): string {
  if (b >= 1e9) return `${(b / 1e9).toFixed(2)} GB`;
  if (b >= 1e6) return `${(b / 1e6).toFixed(1)} MB`;
  if (b >= 1e3) return `${(b / 1e3).toFixed(1)} kB`;
  return `${b} B`;
}

function Check({ checked, mixed, disabled, onChange, label }: { checked: boolean; mixed?: boolean; disabled?: boolean; onChange: (v: boolean) => void; label?: string }) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = !!mixed;
  }, [mixed]);
  return <input ref={ref} type="checkbox" className="vb-check" checked={checked} disabled={disabled} aria-label={label} aria-checked={mixed ? 'mixed' : checked} onChange={(e) => onChange(e.target.checked)} />;
}

/** Le même contrôle que le backend (capture.rs::validate), pour griser New Capture. */
function validate(o: { timeMs: number; frames: number; packets: number; rolling: boolean; align: boolean }, sel: { video: boolean }[]): string | null {
  if (!sel.length) return 'No flow selected';
  if ([o.timeMs, o.frames, o.packets].some((x) => Number.isNaN(x))) return 'Invalid limit';
  if (o.timeMs > 600_000) return 'Time limit above 600000 ms';
  if (o.timeMs === 0 && o.frames === 0 && o.packets === 0) return 'Set at least one limit';
  if (o.rolling && o.packets === 0) return 'Rolling capture requires a packet limit';
  if ((o.frames > 0 || o.align) && !sel.some((s) => s.video)) return 'No video flow selected';
  return null;
}

/** La capture du serveur, avec le formulaire et la liste de la maquette (CaptureView) : mêmes
 *  cases ; la sélection de départ est celle de la maquette (Primary, sans l'ANC). */
export function LiveCapture({ svc, cap }: { svc: Service; cap: Cap }) {
  const { src } = useLiveCtx();
  const now = useNow(1000);
  const jobs = usePoll<Jobs>('/api/instrument/captures', 1000);
  const [f, setF] = useState(form);
  const [open, setOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = svc.flows.map((x) => ({ id: x.id, flow: x, p: { role: x.role } }));
  const [sel, setSel] = useState<string[]>(() => picks[src.key] ?? []);
  const seeded = useRef(!!picks[src.key]);
  useEffect(() => {
    if (seeded.current || !rows.length) return;
    seeded.current = true;
    setSel(rows.filter((x) => x.flow.role === 'Primary' && x.flow.essence !== 'anc').map((x) => x.id));
  }, [rows.length]);
  useEffect(() => {
    form = f;
  }, [f]);
  useEffect(() => {
    picks[src.key] = sel;
  }, [src.key, sel]);
  const set = (p: Partial<Form>) => setF((o) => ({ ...o, ...p }));
  const opts = { timeMs: num(f.timeMs), frames: num(f.frames), packets: num(f.packets), ptp: f.ptp, align: f.align, rolling: f.rolling && num(f.packets) > 0, errorsOnly: f.errored };
  const chosen = rows.filter((r) => sel.includes(r.id));
  const running = jobs?.jobs.some((j) => j.state === 'armed' || j.state === 'capturing' || j.state === 'writing');
  const off = cap.status !== 'available' ? (cap.reason ?? 'Unavailable') : null;
  const err = svc.live?.cut ? t(svc.live.cut) : running ? 'A capture is already running' : validate(opts, chosen.map((r) => ({ video: r.flow.essence === 'video' })));
  const all = rows.length > 0 && chosen.length === rows.length;
  const some = chosen.length > 0 && !all;
  const toggle = (id: string, on: boolean) => setSel(on ? [...sel.filter((x) => x !== id), id] : sel.filter((x) => x !== id));
  const onPath = (r: 'Primary' | 'Secondary') => setSel(rows.filter((x) => x.p.role === r).map((x) => x.id));
  const noPacketLimit = !(num(f.packets) > 0);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('POST', '/api/instrument/captures', { source: src.key, flows: chosen.map((r) => [r.id.slice(0, r.id.lastIndexOf('/')), r.p.role]), ...opts });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="vb-cap">
      <div className="vb-cap-head">
        <button type="button" className="st-btn vb-cap-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <HardDriveDownload size={15} />
          Packet Capture
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
      </div>
      {open && (
        <div className="vb-cap-form">
          <div className="vb-cap-limits">
            {(
              [
                ['timeMs', 'Time Limit (ms)'],
                ['frames', 'Video Frame Limit'],
                ['packets', 'Packet Limit'],
              ] as const
            ).map(([k, lab]) => (
              <label key={k}>
                <span>{lab}</span>
                <input type="text" inputMode="numeric" value={f[k]} aria-invalid={Number.isNaN(num(f[k])) || undefined} onChange={(e) => set({ [k]: e.target.value })} />
              </label>
            ))}
          </div>
          <label className="vb-cap-opt">
            <Check checked={f.ptp} onChange={(v) => set({ ptp: v })} />
            Capture PTP traffic
          </label>
          <label className="vb-cap-opt">
            <Check checked={f.align} onChange={(v) => set({ align: v })} />
            Align video captures to start of frame
          </label>
          <label className={`vb-cap-opt${noPacketLimit ? ' off' : ''}`}>
            <Check checked={f.rolling && !noPacketLimit} disabled={noPacketLimit} onChange={(v) => set({ rolling: v })} />
            Rolling capture <i>(Requires Packet Limit)</i>
          </label>
          <div className="vb-cap-last">
            <label className="vb-cap-opt">
              <Check checked={f.errored} onChange={(v) => set({ errored: v })} />
              Only capture errored packets <i>(RTP sequence errors)</i>
            </label>
            {rows.some((r) => r.p.role === 'Secondary') && (
              <span className="vb-cap-all">
                Select all on:{' '}
                <button type="button" onClick={() => onPath('Primary')}>
                  Primary
                </button>
                ,{' '}
                <button type="button" onClick={() => onPath('Secondary')}>
                  Secondary
                </button>
              </span>
            )}
          </div>
          <table className="vb-cap-table">
            <thead>
              <tr>
                <th className="c">
                  <label className="vb-cap-th">
                    <Check checked={all} mixed={some} label="All flows" onChange={() => setSel(all ? [] : rows.map((x) => x.id))} />
                    Flow to capture
                  </label>
                </th>
                <th>Bitrate</th>
                <th>Packet Rate</th>
                <th>Type</th>
                <th>Path</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((x) => {
                const on = sel.includes(x.id);
                return (
                  <tr key={x.id} className={on ? 'on' : ''} onClick={(e) => (e.target as HTMLElement).tagName !== 'INPUT' && toggle(x.id, !on)}>
                    <td className="c">
                      <span className="vb-cap-flow">
                        <Check checked={on} label={`${x.flow.name} ${TYPE[x.flow.essence]}@${x.p.role}`} onChange={(v) => toggle(x.id, v)} />
                        <span>
                          {x.flow.name}
                          <br />
                          {TYPE[x.flow.essence]}@{x.p.role}
                        </span>
                      </span>
                    </td>
                    <td>{fmtOr(flowBps(x.flow, now), fmtBps)}</td>
                    <td>{fmtOr(flowPps(x.flow, now), fmtPps)}</td>
                    <td>{TYPE[x.flow.essence]}</td>
                    <td>{x.p.role}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="vb-cap-go">
            <button type="button" className="st-btn primary" disabled={!!off || !!err || busy || !can('probe.capture')} title={off ?? undefined} onClick={() => void start()}>
              New Capture
            </button>
            {(error ?? (off ? null : err)) && <span className="vb-cap-err">{error ?? err}</span>}
          </div>
        </div>
      )}
      <JobList jobs={jobs} />
    </div>
  );
}

function JobList({ jobs }: { jobs: Jobs | null }) {
  const [open, setOpen] = useState<number | null>(null);
  const list = jobs?.jobs ?? [];
  const used = jobs?.used ?? 0;
  const store = jobs?.store ?? 0;
  const act = (method: string, path: string) => void api(method, path).catch(() => undefined);
  return (
    <div className="vb-cap-list">
      <div className="vb-cap-listhead">
        <b>Captures</b>
        <span className="vb-cap-store">
          <i style={{ width: `${store ? Math.min(100, (used / store) * 100) : 0}%` }} />
        </span>
        <span className="dim">{jobs ? `${fmtBytes(used)} / ${fmtBytes(store)}` : DASH}</span>
      </div>
      {list.length > 0 && (
        <table className="vb-cap-jobs">
          <thead>
            <tr>
              <th>File</th>
              <th>Flows</th>
              <th>Started</th>
              <th className="r">Duration</th>
              <th className="r">Packets</th>
              <th className="r">Size</th>
              <th className="p">State</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((j) => {
              const live = j.state === 'armed' || j.state === 'capturing';
              const dur = j.state === 'armed' ? null : Math.max(0, (j.ended ?? jobs!.now) - j.started);
              const canGet = can('probe.capture.file') && (j.state === 'done' || j.state === 'stopped');
              return (
                <Fragment key={j.id}>
                  <tr data-state={STATE[j.state]} onClick={() => setOpen(open === j.id ? null : j.id)} className={j.flows.length ? 'click' : ''}>
                    <td className="n" title={j.error ?? j.note ?? j.name}>
                      {j.name}
                    </td>
                    <td className="dim">{j.targets.length ? j.targets.length + (j.opts.ptp ? ' + PTP' : '') : DASH}</td>
                    <td className="dim">{dateTime(j.started)}</td>
                    <td className="r">{dur === null ? DASH : `${(dur / 1000).toFixed(dur < 10_000 ? 3 : 1)} s`}</td>
                    <td className="r">{j.targets.length || j.packets ? fmtCount(j.packets) : DASH}</td>
                    <td className="r">{fmtBytes(j.bytes)}</td>
                    <td className="p">
                      <span className="vb-cap-state">
                        <Badge tone={TONE[j.state]}>{STATE[j.state]}</Badge>
                        {live && (
                          <span className="vb-cap-bar" role="progressbar">
                            <i className="run" />
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="a" onClick={(e) => e.stopPropagation()}>
                      {live ? (
                        <button type="button" className="st-icon-btn ghost" title="Stop" aria-label="Stop" disabled={!j.mine} onClick={() => act('POST', `/api/instrument/captures/stop?id=${j.id}`)}>
                          <Square size={14} />
                        </button>
                      ) : canGet ? (
                        <a className="st-icon-btn ghost" title="Download" aria-label="Download" href={`/api/instrument/captures/file?id=${j.id}`} download={j.name}>
                          <Download size={15} />
                        </a>
                      ) : (
                        <button type="button" className="st-icon-btn ghost" title="Download" aria-label="Download" disabled>
                          <Download size={15} />
                        </button>
                      )}
                      <button type="button" className="st-icon-btn ghost" title="Delete" aria-label="Delete" disabled={live || j.state === 'writing' || !j.mine} onClick={() => act('DELETE', `/api/instrument/captures?id=${j.id}`)}>
                        <Trash2 size={15} />
                      </button>
                    </td>
                  </tr>
                  {(j.error || j.note) && (
                    <tr className="sub">
                      <td colSpan={8} className={j.error ? 'err' : 'dim'}>
                        {j.error ?? j.note}
                      </td>
                    </tr>
                  )}
                  {open === j.id && j.flows.length > 0 && (
                    <tr className="sub">
                      <td colSpan={8}>
                        <table className="vb-tbl vb-cap-seen">
                          <thead>
                            <tr>
                              <th>Flow</th>
                              <th className="r">Packets</th>
                              <th className="r">Lost</th>
                              <th className="r">Late</th>
                              <th className="r">Dup.</th>
                              <th className="r">SSRC changes</th>
                              <th className="r">Min IAT</th>
                              <th className="r">Avg IAT</th>
                              <th className="r">Max IAT</th>
                              <th className="r">TTL</th>
                              <th className="r">DSCP</th>
                              <th>IP source</th>
                            </tr>
                          </thead>
                          <tbody>
                            {j.flows.map((s) => (
                              <tr key={`${s.flow}/${s.path}`}>
                                <td>
                                  {s.name} <span className="dim">{s.path}</span>
                                </td>
                                <td className="r num">{fmtCount(s.packets)}</td>
                                <td className="r num">{s.packets ? fmtCount(s.lost) : DASH}</td>
                                <td className="r num">{s.packets ? fmtCount(s.late) : DASH}</td>
                                <td className="r num">{s.packets ? fmtCount(s.duplicates) : DASH}</td>
                                <td className="r num">{s.packets ? fmtCount(s.ssrcChanges) : DASH}</td>
                                <td className="r num">{fmtUs(s.iatMinUs, 3)}</td>
                                <td className="r num">{fmtUs(s.iatAvgUs, 3)}</td>
                                <td className="r num">{fmtUs(s.iatMaxUs, 3)}</td>
                                <td className="r num">{s.ttl ?? DASH}</td>
                                <td className="r num">{s.dscp ?? DASH}</td>
                                <td className="mono">{s.src ?? DASH}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        {j.localDrops ? <small className="dim">Kernel drops: {fmtCount(j.localDrops)}</small> : null}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
