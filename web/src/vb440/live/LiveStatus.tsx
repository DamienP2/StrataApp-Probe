// Status en LIVE : les essences de la source (format, état de chaque chemin, sortie reconstruite),
// le PTP, les alarmes en cours et les dernières entrées du journal ; puis l'historique de Probe.
import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Badge } from '@strata/ui';
import { usePoll } from '../../poll';
import { HistoryTab, causeText, ranked, StatusBanner } from '../../probe/health';
import { enc, type History } from '../../probe/parts';
import { useLiveCtx } from './context';
import type { FlowMeas, PathMeas } from './feed';
import { logOf, useLog } from './LiveEvents';
import { DASH, fmtMbps, fmtNsV, hhmmssLocal } from './parts';
import '../net.css';

const NAME = { video: 'Video', audio: 'Audio', anc: 'Ancillary' } as const;
type Tone = 'ok' | 'warn' | 'bad' | 'none';

export function flowTone(f: FlowMeas): Tone {
  if (f.paths.every((p) => p.state === 'unknown')) return 'none';
  if (!f.signal || (f.output.interval ?? 0) > 0) return 'bad';
  if (f.paths.some((p) => p.state === 'loss' || p.state === 'down')) return 'warn';
  return 'ok';
}

function PathCell({ p }: { p: PathMeas | undefined }) {
  if (!p) return <td className="dim">{DASH}</td>;
  const label = { ok: 'OK', loss: 'Errors', down: 'No signal', unknown: DASH }[p.state];
  return (
    <td title={p.address ?? undefined}>
      <span className="vb-st-path">
        <Badge tone={p.state === 'ok' ? 'ok' : p.state === 'loss' ? 'warn' : p.state === 'down' ? 'bad' : undefined}>{label}</Badge>
        <span className="num">{fmtMbps(p.mbps.last)}</span>
      </span>
    </td>
  );
}

export function LiveStatus({ onEvents }: { onEvents: () => void }) {
  const { snap, src, st, mode } = useLiveCtx();
  const flows = snap?.flows ?? [];
  const ptp = snap?.ptp ?? null;
  const live = mode === 'live';
  const log = useLog(src);
  const lines = live ? logOf(log, src).slice(0, 10) : [];
  const alarms = live ? ranked(st?.alarms) : [];
  const [range, setRange] = useState(3600);
  const hist = usePoll<History>(live ? `/api/analyze/history?source=${enc(src.key)}&range=${range}` : null, 10000);
  return (
    <div className="vb-status">
      {live && <StatusBanner st={st} />}
      <section>
        <h3>Essences</h3>
        <table className="vb-tbl vb-st-ess">
          <thead>
            <tr>
              <th>Essence</th>
              <th>Format</th>
              <th>Primary</th>
              <th>Secondary</th>
              <th>Output</th>
            </tr>
          </thead>
          <tbody>
            {flows.length === 0 && (
              <tr>
                <td colSpan={5} className="dim">
                  {DASH}
                </td>
              </tr>
            )}
            {flows.map((f) => {
              const tone = flowTone(f);
              const out = tone === 'none' ? DASH : tone === 'ok' ? 'OK' : tone === 'warn' ? 'Recovered' : !f.signal ? 'No signal' : 'Errors';
              const prot = !f.redundant ? 'Single path' : f.paths.every((p) => p.state === 'ok') ? 'Protected' : 'Unprotected';
              return (
                <tr key={f.id} data-essence={f.essence}>
                  <td className="nm">
                    <span className={`dot ${tone}`} />
                    {NAME[f.essence]} <span className="dim">{f.name}</span>
                  </td>
                  <td className="fmt">
                    {[f.rate?.format ?? f.format ?? (f.essence === 'video' ? DASH : ''), f.standard ?? ''].filter(Boolean).map((x, i) => (
                      <span key={i} className={i ? 'dim' : ''}>
                        {x}
                      </span>
                    ))}
                  </td>
                  <PathCell p={f.paths.find((p) => p.role === 'Primary')} />
                  <PathCell p={f.paths.find((p) => p.role === 'Secondary')} />
                  <td>
                    <span className="vb-st-path">
                      <Badge tone={tone === 'none' ? undefined : tone}>{out}</Badge>
                      <span className="dim">{tone === 'none' ? '' : prot}</span>
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
      <section>
        <h3>PTP</h3>
        <table className="vb-tbl vb-st-ptp">
          <thead>
            <tr>
              <th>Status</th>
              <th>Grandmaster</th>
              <th className="r">Domain</th>
              <th className="r">Offset</th>
              <th className="r">Path delay</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>{ptp ? <Badge tone={ptp.locked ? 'ok' : 'bad'}>{ptp.locked ? 'Locked' : (ptp.portState ?? 'Unlocked')}</Badge> : DASH}</td>
              <td className="mono">{ptp?.grandmaster ?? DASH}</td>
              <td className="r num">{ptp?.domain ?? DASH}</td>
              <td className="r num">{fmtNsV(ptp?.offsetNs)}</td>
              <td className="r num">{fmtNsV(ptp?.pathDelayNs)}</td>
            </tr>
          </tbody>
        </table>
      </section>
      {live && (
        <>
          <section>
            <h3>
              Alarms <span className="vb-count">{alarms.length}</span>
            </h3>
            <table className="vb-tbl vb-st-alarms">
              <tbody>
                {alarms.length === 0 ? (
                  <tr>
                    <td className="dim">{DASH}</td>
                  </tr>
                ) : (
                  alarms.map((a, i) => {
                    const tone = a.level === 'error' ? 'bad' : 'warn';
                    return (
                      <tr key={i} className={tone}>
                        <td className="t num">
                          <span className={`dot ${tone}`} />
                          {hhmmssLocal(Date.now() - a.s * 1000)}
                        </td>
                        <td className="src">{src.label}</td>
                        <td>{causeText(a)}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </section>
          <section>
            <div className="vb-h3row">
              <h3>Events</h3>
              <button type="button" className="vb-link" onClick={onEvents}>
                Events <ChevronRight size={14} />
              </button>
            </div>
            <table className="vb-tbl vb-st-log">
              <tbody>
                {lines.length === 0 && (
                  <tr>
                    <td className="dim">{DASH}</td>
                  </tr>
                )}
                {lines.map((e, i) => (
                  <tr key={`${e.at}-${i}`} className={e.level === 'error' ? 'bad' : e.level === 'warn' ? 'warn' : ''}>
                    <td className="t num">{hhmmssLocal(e.at)}</td>
                    <td className="src">{e.flow}</td>
                    <td className="m">{e.msg}</td>
                    <td className="k">{e.kind}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="vb-live-history">
            <h3>History</h3>
            <HistoryTab src={src} hist={hist} range={range} setRange={setRange} />
          </section>
        </>
      )}
    </div>
  );
}
