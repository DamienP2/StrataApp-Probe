// Network › Timing en LIVE : l'horloge PTP du serveur (état, grandmaster, domaine, écart, délai,
// leurs courbes) et, par flux, l'avance de l'horodatage RTP sur l'arrivée (délai), invalide sans
// PTP verrouillé. ST 2110-21 (VRX, CMax, TRO) et horloges voisines : non mesurés ici.
import { Badge } from '@strata/ui';
import { capability } from './capability';
import { useLiveCtx } from './context';
import { DASH, Stack, Unavailable, bySecond, fmtNsV, fmtUs } from './parts';
import '../net.css';

const WINDOW = 120_000;

export function LiveTiming() {
  const { snap, end, mode } = useLiveCtx();
  const ptp = snap?.ptp ?? null;
  const off = bySecond(ptp?.offsetSeries ?? []);
  const del = bySecond(ptp?.pathDelaySeries ?? []);
  const flows = snap?.flows ?? [];
  const delays = flows.map((f) => bySecond(f.delaySeries ?? []));
  const state = !ptp ? DASH : !ptp.running ? 'Not running' : ptp.locked ? 'Locked' : (ptp.portState ?? 'Unlocked');
  return (
    <div className="vb-timing vb-live-timing">
      <section>
        <h3>PTP</h3>
        <table className="vb-tbl vb-st-ptp">
          <thead>
            <tr>
              <th>Status</th>
              <th>Port</th>
              <th>Grandmaster</th>
              <th className="r">Domain</th>
              <th className="r">Offset</th>
              <th className="r">Path delay</th>
              <th className="r">Jitter</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td title={ptp?.message ?? undefined}>{ptp ? <Badge tone={ptp.locked ? 'ok' : 'bad'}>{state}</Badge> : DASH}</td>
              <td>{ptp?.portState ?? DASH}</td>
              <td className="mono">{ptp?.grandmaster ?? DASH}</td>
              <td className="r num">{ptp?.domain ?? DASH}</td>
              <td className="r num">{fmtNsV(ptp?.offsetNs)}</td>
              <td className="r num">{fmtNsV(ptp?.pathDelayNs)}</td>
              <td className="r num">{fmtNsV(ptp?.jitterNs)}</td>
              <td>{ptp?.by ?? DASH}</td>
            </tr>
          </tbody>
        </table>
      </section>
      <Stack
        label="PTP"
        end={end}
        windowMs={WINDOW}
        panels={[
          { title: 'Offset (ns)', series: [{ color: 2, at: (t) => off.get(t) ?? null }], zero: true },
          { title: 'Path delay (ns)', series: [{ color: 1, at: (t) => del.get(t) ?? null }] },
        ]}
      />
      <section>
        <h3>RTP</h3>
        <table className="vb-tbl">
          <thead>
            <tr>
              <th>Flow</th>
              <th className="r">Delay</th>
              <th className="r">Min</th>
              <th className="r">Max</th>
              <th className="r">VRX</th>
              <th className="r">CMax</th>
              <th className="r">TRO</th>
            </tr>
          </thead>
          <tbody>
            {flows.length === 0 && (
              <tr>
                <td colSpan={7} className="dim">
                  {DASH}
                </td>
              </tr>
            )}
            {flows.map((f) => {
              const why = f.delayValid ? undefined : 'PTP not locked';
              const ni = capability('network.timing.st2110-21', mode).reason;
              return (
                <tr key={f.id}>
                  <td>
                    {f.name} <span className="dim">{f.standard?.replace(/^ST /, '')}</span>
                  </td>
                  <td className="r num" title={why}>
                    {f.delayValid ? fmtUs(f.delayUs.last) : DASH}
                  </td>
                  <td className="r num" title={why}>
                    {f.delayValid ? fmtUs(f.delayUs.min) : DASH}
                  </td>
                  <td className="r num" title={why}>
                    {f.delayValid ? fmtUs(f.delayUs.max) : DASH}
                  </td>
                  <td className="r dim" title={ni}>
                    {DASH}
                  </td>
                  <td className="r dim" title={ni}>
                    {DASH}
                  </td>
                  <td className="r dim" title={ni}>
                    {DASH}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
      {flows.length > 0 && (
        <Stack
          label="RTP delay"
          end={end}
          windowMs={WINDOW}
          panels={[{ title: 'Delay (µs)', series: delays.map((d, i) => ({ color: i, at: (t: number) => d.get(t) ?? null })) }]}
        />
      )}
      <section>
        <h3>Neighbor PTP Clocks</h3>
        <Unavailable cap={capability('network.timing.neighbors', mode)} />
      </section>
    </div>
  );
}
