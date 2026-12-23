// CC (R12) : le service de sous-titres choisi au moniteur (CEA-708, CEA-608, Teletext OP-47 ; les
// absents du flux grisés), la légende en place sur la grille du service (32 × 15 en 608, 42 × 15
// en 708, 40 × 24 en télétexte) et le journal de décodage : image, champ, octets, commande ou
// texte. Bit de parité faux (caractère ▮) et paquet ANC perdu en évidence. Debug commande aussi
// l'incrustation du moniteur.
import { Captions as CcIcon } from 'lucide-react';
import { Empty, Segmented, Switch } from '@strata/ui';
import type { Service } from '../demo';
import type { Cc, View } from '../Monitor';
import { ccOf, ccTime, useCcLive } from '../cc-live';
import { useNow } from '../sim';
import { CC_GRID, captionIndex, ccLog, ccScreen, type CcMode } from './demo-video';
import { Bar } from './controls';

const LABEL: Record<Cc, string> = { '708': 'CEA-708', '608': 'CEA-608', op47: 'Teletext', off: 'Off' };

export function CcView({ svc, view, setView }: { svc: Service; view: View; setView: (v: View) => void }) {
  const now = useNow(200);
  const v = svc.video;
  const mode = svc.live ? ccOf(svc, view.cc) : view.cc;
  const avail = (c: Cc) => c === 'off' || !!v?.cc.includes(c);
  const on = mode !== 'off' && avail(mode) ? (mode as CcMode) : null;
  const g = on ? CC_GRID[on] : null;
  const live = useCcLive(svc, on);
  const screen = svc.live ? (live?.lines ?? []) : on ? ccScreen(captionIndex(now), on) : [];
  const demo = on && !svc.live ? ccLog(svc, on, now, 80) : null;
  const log = svc.live
    ? { parity: live?.parity ?? 0, missing: live ? live.missing : null, rows: (live?.rows ?? []).map((r) => ({ ...r, frame: r.n, tc: ccTime(r), field: on === '608' ? 1 : '–' })) }
    : demo;
  return (
    <>
      {!v ? (
        <div className="vbv-fill">
          <Empty icon={CcIcon} text="No video" />
        </div>
      ) : !on || !g || !log ? (
        <div className="vbv-fill">
          <Empty icon={CcIcon} text={LABEL.off} />
        </div>
      ) : (
        <div className="vbv-cc">
          <div className="vbv-cc-screen">
            <div className="vbv-cc-grid" style={{ gridTemplateColumns: `repeat(${g.cols}, 1fr)`, gridTemplateRows: `repeat(${g.rows}, minmax(0, 1fr))`, aspectRatio: `${g.cols * 0.62} / ${g.rows}`, backgroundSize: `calc(100% / ${g.cols}) calc(100% / ${g.rows})`, ['--ar' as string]: (g.cols * 0.62) / g.rows }}>
              {Array.from({ length: g.rows }, (_, r) => (
                <span key={`n${r}`} className="rn" style={{ gridRow: r + 1 }}>
                  {r + g.first}
                </span>
              ))}
              {screen.map((s) => (
                <span key={`${s.row}-${s.text}`} className="cap" style={{ gridRow: s.row - g.first + 1, gridColumn: `${s.col + 1} / span ${s.text.length}` }}>
                  {Array.from(s.text).map((c, i) => (
                    <b key={i}>{c}</b>
                  ))}
                </span>
              ))}
            </div>
          </div>
          <div className="vb-meas vbv-cc-meas">
            <div>
              <label>Service</label>
              <div className="v">
                {LABEL[mode]} <span className="dim">{on === '608' ? 'CC1 · field 1' : on === '708' ? 'Service 1' : `Page ${svc.live ? (live?.page ?? '–') : '888'}`}</span>
              </div>
            </div>
            <div>
              <label>Field order</label>
              <div className="v">{svc.live ? '–' : 'F1 / F2'}</div>
            </div>
            <div>
              <label>Parity errors (60 s)</label>
              <div className={`v${log.parity ? ' warn' : ''}`}>{on === '608' || (on === 'op47' && svc.live) ? log.parity : '–'}</div>
            </div>
            <div>
              <label>Missing packets (60 s)</label>
              <div className={`v${log.missing ? ' bad' : ''}`}>{log.missing ?? '–'}</div>
            </div>
          </div>
          <div className="vbv-cc-log">
            <table>
              <thead>
                <tr>
                  <th className="t">Time</th>
                  <th className="fd">Field</th>
                  <th className="b">Data</th>
                  <th>Decoded</th>
                </tr>
              </thead>
              <tbody>
                {log.rows.map((r) => (
                  <tr key={r.frame} className={r.err === 'missing' ? 'bad' : r.err ? 'warn' : ''}>
                    <td className="t">{r.tc}</td>
                    <td className="fd">{r.field}</td>
                    <td className="b">{r.bytes}</td>
                    <td className="m">{r.text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <Bar>
        <Segmented<Cc> className="vbv-seg" value={mode} onChange={(c) => setView({ ...view, cc: c })} options={(['708', '608', 'op47', 'off'] as Cc[]).map((c) => ({ value: c, label: LABEL[c], disabled: !avail(c) }))} />
        <Switch checked={view.ccDebug} onChange={(d) => setView({ ...view, ccDebug: d })} label="Debug" />
      </Bar>
    </>
  );
}
