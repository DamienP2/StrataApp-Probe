// Status : la synthèse du service choisi. Essences (format, état de chaque chemin, sortie
// reconstruite), PTP, alarmes actives et dernières entrées du journal, tirées de la même source
// DEMO que les autres vues (une perte ou une coupure y apparaît au même instant).
import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { Badge, t } from '@strata/ui';
import { GAMUT_LABEL, TRANSFER_LABEL, essenceTone, flowBps, fmtBps, logTone, type Essence, type Flow, type Service } from './demo';
import { alarmsOf, gms, ifaces, dateTime, fmtNs, journalOf, pair, pathState, protection, ptpAt, ptpDelayNs, ptpOffsetNs } from './demo-net';
import { hhmmss, useNow } from './sim';
import './net.css';

const NAME = { video: 'Video', audio: 'Audio', anc: 'Ancillary' } as const;

function format(svc: Service, e: Essence, f: Flow): string[] {
  if (e === 'video' && svc.video) {
    const v = svc.video;
    return [`${v.h}${v.scan}${v.fps}`, f.live ? '–' : v.codec ? 'JPEG XS' : '4:2:2 10b', TRANSFER_LABEL[v.transfer], GAMUT_LABEL[v.gamut], f.transport.replace(/ Video$/, '')];
  }
  if (e === 'audio' && svc.audio) return [svc.audio.ch ? `${svc.audio.ch}ch` : '–', `${svc.audio.rate / 1000}kHz`, svc.audio.layout, f.transport.replace(/ Audio$/, '')];
  return f.live ? ['ST 291', '–', f.transport.replace(/ Ancillary$/, '')] : ['ST 291', 'CEA-708', f.transport.replace(/ Ancillary$/, '')];
}

function PathCell({ f, now, cut }: { f: Flow | undefined; now: number; cut?: string }) {
  if (!f) return <td className="dim">–</td>;
  if (cut)
    return (
      <td title={`${f.ip}:${f.port}`}>
        <Badge>{t(cut)}</Badge>
      </td>
    );
  const st = pathState(f, now);
  const bps = st === 'No signal' ? null : flowBps(f, now);
  return (
    <td title={`${f.ip}:${f.port}`}>
      <span className="vb-st-path">
        <Badge tone={st === 'OK' ? 'ok' : st === 'Errors' ? 'warn' : 'bad'}>{st}</Badge>
        <span className="num">{bps === null ? '–' : fmtBps(bps)}</span>
      </span>
    </td>
  );
}

/** `extra` : ce que l'analyse de Probe ajoute en LIVE (signal, réception, EPG), après le PTP. */
export function StatusView({ svc, onEvents, extra }: { svc: Service; onEvents?: () => void; extra?: ReactNode }) {
  const now = useNow(250);
  const ess = svc.flows.map((f) => f.essence).filter((x, i, a) => a.indexOf(x) === i);
  const ptp = ptpAt(now);
  const alarms = alarmsOf(svc, now);
  const log = journalOf(svc, Math.floor(now / 1000) * 1000 + 999, 10);
  const fo = ptp.follow;
  return (
    <div className="vb-status">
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
            {(['video', 'audio', 'anc'] as Essence[]).map((e) => {
              if (e === 'audio' && svc.noAudio)
                return (
                  <tr key={e} data-essence={e}>
                    <td className="nm">
                      <span className="dot none" />
                      {NAME[e]}
                    </td>
                    <td className="dim" colSpan={4}>
                      No audio essence
                    </td>
                  </tr>
                );
              if (!ess.includes(e)) return null;
              const [p, s] = pair(svc, e);
              const tone = essenceTone(svc, e, 'Auto', now);
              const pr = protection(svc, e, now);
              const out = tone === 'ok' ? 'OK' : tone === 'warn' ? 'Recovered' : pr.status === 'No signal' ? 'No signal' : 'Errors';
              return (
                <tr key={e} data-essence={e}>
                  <td className="nm">
                    <span className={`dot ${tone}`} />
                    {NAME[e]}
                  </td>
                  <td className="fmt">
                    {format(svc, e, p!).map((x, i) => (
                      <span key={i} className={i ? 'dim' : ''}>
                        {x}
                      </span>
                    ))}
                  </td>
                  <PathCell f={p} now={now} cut={svc.live?.cut} />
                  {svc.redundant ? <PathCell f={s} now={now} cut={svc.live?.cut} /> : <td className="dim">–</td>}
                  <td>
                    {svc.live?.cut ? <Badge>{t(svc.live.cut)}</Badge> : <span className="vb-st-path">
                      <Badge tone={tone === 'none' ? undefined : tone}>{out}</Badge>
                      <span className="dim">{pr.status}</span>
                    </span>}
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
              <th>Interface</th>
              <th className="r">Offset</th>
              <th className="r">Path delay</th>
              <th>Since</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <Badge tone={ptp.tone}>{ptp.state}</Badge>
              </td>
              <td>
                <span className="mono">{ptp.gm ? ptp.gm.id : '–'}</span>
                {ptp.gm && <span className="dim"> {ptp.gm.vendor}</span>}
                {ptp.gm && ptp.gm !== gms()[0] && <Badge tone="warn">Backup</Badge>}
              </td>
              <td>{fo ? `${fo} (${ifaces().find((i) => i.role === fo)?.name ?? '–'})` : '–'}</td>
              <td className="r num">{fo ? fmtNs(ptpOffsetNs(fo, now)) : '–'}</td>
              <td className="r num">{fo ? fmtNs(ptpDelayNs(fo, now)) : '–'}</td>
              <td className="dim num">{dateTime(ptp.since)}</td>
            </tr>
          </tbody>
        </table>
      </section>
      {extra}
      <section>
        <h3>
          Alarms <span className="vb-count">{alarms.length}</span>
        </h3>
        <table className="vb-tbl vb-st-alarms">
          <tbody>
            {alarms.length === 0 ? (
              <tr>
                <td className="dim">–</td>
              </tr>
            ) : (
              alarms.map((a, i) => (
                <tr key={i} className={a.tone}>
                  <td className="t num">
                    <span className={`dot ${a.tone}`} />
                    {hhmmss(a.at)}
                  </td>
                  <td className="src">{a.source}</td>
                  <td>{a.msg}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>
      <section>
        <div className="vb-h3row">
          <h3>Events</h3>
          {onEvents && (
            <button type="button" className="vb-link" onClick={onEvents}>
              Events <ChevronRight size={14} />
            </button>
          )}
        </div>
        <table className="vb-tbl vb-st-log">
          <tbody>
            {log.map((e, i) => (
              <tr key={`${e.at}-${i}`} className={logTone(e, e.kind === 'PACKET_LOSS' || e.kind === 'SIGNAL_LOSS' || e.kind === 'PTP_LOSS' ? 'bad' : e.kind === 'PATH_LOSS' || e.kind === 'PTP_MASTER' ? 'warn' : '')}>
                <td className="t num">{hhmmss(e.at)}</td>
                <td className="src">{e.flow}</td>
                <td className="m">{e.msg}</td>
                <td className="k">{e.kind}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
