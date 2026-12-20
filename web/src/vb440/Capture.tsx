// Network › Capture (R03) : limites (durée, images, paquets ; 0 = sans limite), cases PTP,
// alignement, capture circulaire (exige une limite de paquets), paquets en erreur seuls ; table
// des flux à sélection multiple (case globale à trois états, « Select all on ») ; New Capture lance
// une capture simulée sur l'horloge DEMO ; la liste des captures suit l'état, la progression,
// l'arrêt, et télécharge un vrai fichier pcap (extrait, en-têtes seuls).
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Download, HardDriveDownload, Square, Trash2 } from 'lucide-react';
import { Badge } from '@strata/ui';
import { fmtBps, fmtPps, type Service } from './demo';
import { CAPTURE_STORE, buildPcap, captureJobs, dateTime, deleteCapture, fmtBytes, fmtCount, jobStatus, newCapture, onJobs, stopCapture, validateCapture, type CaptureJob, type CaptureOpts } from './demo-net';
import { sim, useNow } from './sim';
import './net.css';

interface Form {
  timeMs: string;
  frames: string;
  packets: string;
  ptp: boolean;
  align: boolean;
  rolling: boolean;
  errored: boolean;
}
// La configuration de capture est celle de la sonde : gardée d'un onglet à l'autre.
let form: Form = { timeMs: '10000', frames: '0', packets: '10000', ptp: true, align: true, rolling: false, errored: false };
const picks: Record<string, string[]> = {};
let formOpen = true;

const num = (s: string) => (/^\s*\d+\s*$/.test(s) ? Number(s) : NaN);
const TYPE = { video: 'Video', audio: 'Audio', anc: 'Ancillary' } as const;

function Check({ checked, mixed, disabled, onChange, label }: { checked: boolean; mixed?: boolean; disabled?: boolean; onChange: (v: boolean) => void; label?: string }) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = !!mixed;
  }, [mixed]);
  return <input ref={ref} type="checkbox" className="vb-check" checked={checked} disabled={disabled} aria-label={label} aria-checked={mixed ? 'mixed' : checked} onChange={(e) => onChange(e.target.checked)} />;
}

export function CaptureView({ svc }: { svc: Service }) {
  const now = useNow(200);
  const [f, setF] = useState(form);
  const [sel, setSel] = useState<string[]>(() => picks[svc.id] ?? svc.flows.filter((x) => x.role === 'Primary' && x.essence !== 'anc').map((x) => x.id));
  const [open, setOpen] = useState(formOpen);
  const [, setRev] = useState(0);
  useEffect(() => onJobs(() => setRev((r) => r + 1)), []);
  useEffect(() => {
    form = f;
  }, [f]);
  useEffect(() => {
    picks[svc.id] = sel;
  }, [svc.id, sel]);
  useEffect(() => {
    formOpen = open;
  }, [open]);
  const set = (p: Partial<Form>) => setF((o) => ({ ...o, ...p }));
  const opts: CaptureOpts = { timeMs: num(f.timeMs), frames: num(f.frames), packets: num(f.packets), ptp: f.ptp, align: f.align, rolling: f.rolling && num(f.packets) > 0, errored: f.errored };
  const err = validateCapture(svc, sel, opts, now);
  const all = svc.flows.length > 0 && sel.length === svc.flows.length;
  const some = sel.length > 0 && !all;
  const toggle = (id: string, on: boolean) => setSel(on ? svc.flows.map((x) => x.id).filter((x) => x === id || sel.includes(x)) : sel.filter((x) => x !== id));
  const onPath = (r: 'Primary' | 'Secondary') => setSel(svc.flows.filter((x) => x.role === r).map((x) => x.id));
  const noPacketLimit = !(num(f.packets) > 0);
  const jobs = captureJobs();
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
              Only capture errored packets <i>(Packets with Ethernet/IP/UDP errors)</i>
            </label>
            {svc.redundant && (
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
                    <Check checked={all} mixed={some} label="All flows" onChange={() => setSel(all ? [] : svc.flows.map((x) => x.id))} />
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
              {svc.flows.map((x) => {
                const on = sel.includes(x.id);
                return (
                  <tr key={x.id} className={on ? 'on' : ''} onClick={(e) => (e.target as HTMLElement).tagName !== 'INPUT' && toggle(x.id, !on)}>
                    <td className="c">
                      <span className="vb-cap-flow">
                        <Check checked={on} label={`${x.name} ${TYPE[x.essence]}@${x.role}`} onChange={(v) => toggle(x.id, v)} />
                        <span>
                          {x.name}
                          <br />
                          {TYPE[x.essence]}@{x.role}
                        </span>
                      </span>
                    </td>
                    <td>{fmtBps(x.pps * x.bytes * 8)}</td>
                    <td>{fmtPps(x.pps)}</td>
                    <td>{TYPE[x.essence]}</td>
                    <td>{x.role}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="vb-cap-go">
            <button type="button" className="st-btn primary" disabled={!!err} onClick={() => newCapture(svc, sel, opts, sim.now())}>
              New Capture
            </button>
            {err && <span className="vb-cap-err">{err}</span>}
          </div>
        </div>
      )}
      <Captures jobs={jobs} now={now} />
    </div>
  );
}

function save(j: CaptureJob, t: number) {
  const { data, extract } = buildPcap(j, t);
  const url = URL.createObjectURL(new Blob([data.slice().buffer], { type: 'application/vnd.tcpdump.pcap' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = extract ? j.name.replace(/\.pcap$/, '-extract.pcap') : j.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const TONE = { Armed: 'accent', Capturing: 'accent', Writing: 'accent', Done: 'ok', Stopped: 'warn', Failed: 'bad' } as const;

function Captures({ jobs, now }: { jobs: CaptureJob[]; now: number }) {
  const used = jobs.reduce((a, j) => a + jobStatus(j, now).bytes, 0);
  return (
    <div className="vb-cap-list">
      <div className="vb-cap-listhead">
        <b>Captures</b>
        <span className="vb-cap-store">
          <i style={{ width: `${Math.min(100, (used / CAPTURE_STORE) * 100)}%` }} />
        </span>
        <span className="dim">
          {fmtBytes(used)} / {fmtBytes(CAPTURE_STORE)}
        </span>
      </div>
      {jobs.length > 0 && (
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
            {jobs.map((j) => {
              const st = jobStatus(j, now);
              const live = st.state === 'Armed' || st.state === 'Capturing';
              const dur = st.state === 'Armed' ? null : Math.max(0, Math.min(now, st.end ?? now) - st.start);
              return (
                <tr key={j.id} data-state={st.state}>
                  <td className="n" title={j.name}>
                    {j.name}
                  </td>
                  <td className="dim">{j.flows.length + (j.opts.ptp ? ' + PTP' : '')}</td>
                  <td className="dim">{dateTime(j.created)}</td>
                  <td className="r">{dur === null ? '–' : dur < 10_000 ? `${(dur / 1000).toFixed(3)} s` : `${(dur / 1000).toFixed(1)} s`}</td>
                  <td className="r">{fmtCount(st.packets)}</td>
                  <td className="r">{fmtBytes(st.bytes)}</td>
                  <td className="p">
                    <span className="vb-cap-state">
                      <Badge tone={TONE[st.state]}>{st.state}</Badge>
                      {live && (
                        <span className="vb-cap-bar" role="progressbar" aria-valuenow={st.progress === null ? undefined : Math.round(st.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                          <i className={st.progress === null ? 'run' : ''} style={st.progress === null ? undefined : { width: `${st.progress * 100}%` }} />
                        </span>
                      )}
                    </span>
                  </td>
                  <td className="a">
                    {live ? (
                      <button type="button" className="st-icon-btn ghost" title="Stop" aria-label="Stop" onClick={() => stopCapture(j.id, sim.now())}>
                        <Square size={14} />
                      </button>
                    ) : (
                      <button type="button" className="st-icon-btn ghost" title="Download" aria-label="Download" disabled={st.state === 'Writing' || st.state === 'Failed'} onClick={() => save(j, now)}>
                        <Download size={15} />
                      </button>
                    )}
                    <button type="button" className="st-icon-btn ghost" title="Delete" aria-label="Delete" disabled={live || st.state === 'Writing'} onClick={() => deleteCapture(j.id)}>
                      <Trash2 size={15} />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
