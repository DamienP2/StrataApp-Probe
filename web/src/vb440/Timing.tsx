// Network › Timing : PTP Status et Neighbor PTP Clocks (R06), écart au maître et délai par
// interface, puis les mesures ST 2110-21 par flux (VRX, CMax, écart RTP, latence) en graphes
// empilés sur un axe de temps commun (disposition de R04) et en tableau. Les mesures absolues
// (TRO, écart RTP, latence) passent à « – » sans verrouillage PTP.
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Star } from 'lucide-react';
import { Badge, Segmented } from '@strata/ui';
import type { Flow, Service } from './demo';
import { cmaxPeak, gms, ifaces, ptpDomain, ptpIsLive, ptpNeighbors, ptpReason, dateTime, type Neighbor, fmtNs, latencyMs, onPtp, ptpAt, ptpDelayNs, ptpOffsetNs, rtpOffsetUs, timing21, triggerPtp, troMs, vrxPeak } from './demo-net';
import { drawPanel, drawTimeAxis, usePal, type Scroll, type StackPanel } from './netcharts';
import { LAG, Layer, Pace, StableScale, edge } from './scroll';
import { T0, sim, useCanvas, useNow } from './sim';
import './net.css';

const NB = '\u202f';
type Win = '60' | '600';
// La fenêtre et les flux masqués restent d'un onglet à l'autre (préférences de l'opérateur).
let win: Win = '60';
const hidden = new Set<string>();

if (new URLSearchParams(location.search).has('debug')) Object.assign(window, { vbNet: { triggerPtp, ptpAt, sim } });

function Stack({ panels, windowMs, step, tag, axis }: { panels: StackPanel[]; windowMs: number; step: number; tag: string; axis?: boolean }) {
  return (
    <div className="vb-stack">
      {panels.map((p) => (
        <Panel key={p.title} p={p} windowMs={windowMs} step={step} tag={tag} />
      ))}
      {axis !== false && <Axis windowMs={windowMs} />}
    </div>
  );
}
function Panel({ p, windowMs, step, tag }: { p: StackPanel; windowMs: number; step: number; tag: string }) {
  const pal = usePal();
  const last = useRef('');
  const [sc] = useState<Scroll>(() => ({ layer: new Layer(), scale: new StableScale(), key: '' }));
  const [pace] = useState(() => new Pace());
  const ref = useCanvas((ctx, w, h, live, el) => {
    const now = edge(live, LAG.line);
    if (sim.smooth) {
      sc.key = `${Math.floor(live / 250)}|${tag}`;
      if (pace.due(now, w / windowMs, `${sc.key}|${w}|${h}|${document.documentElement.dataset.theme}|${windowMs}`)) drawPanel(ctx, w, h, now, windowMs, step, p, pal(el), sc);
      return;
    }
    const k = `${Math.floor(now / step)}|${w}|${h}|${document.documentElement.dataset.theme}|${tag}|${windowMs}`;
    if (k === last.current) return;
    last.current = k;
    drawPanel(ctx, w, h, now, windowMs, step, p, pal(el));
  });
  return <canvas ref={ref} className="vb-panel" role="img" aria-label={p.title} />;
}
function Axis({ windowMs }: { windowMs: number }) {
  const pal = usePal();
  const last = useRef('');
  const [pace] = useState(() => new Pace());
  const ref = useCanvas((ctx, w, h, live, el) => {
    const now = edge(live, LAG.line);
    if (sim.smooth) {
      if (pace.due(now, w / windowMs, `${w}|${h}|${document.documentElement.dataset.theme}|${windowMs}`)) drawTimeAxis(ctx, w, h, now, windowMs, pal(el));
      return;
    }
    const k = `${Math.floor(now / 1000)}|${w}|${h}|${document.documentElement.dataset.theme}|${windowMs}`;
    if (k === last.current) return;
    last.current = k;
    drawTimeAxis(ctx, w, h, now, windowMs, pal(el));
  });
  return <canvas ref={ref} className="vb-taxis" aria-hidden />;
}

const Cls = () =>
  ptpIsLive() ? (
    '–'
  ) : (
    <>
      <span className="vb-dotx ok" />
      Synchronized (6)
    </>
  );
/** Une valeur que seule la DEMO connaît : « – » sur une mesure réelle. */
const demoOnly = <T,>(v: T): T | null => (ptpIsLive() ? null : v);
/** L'horloge choisie par le BMCA parmi les voisines mesurées (LIVE), dans le domaine suivi. */
const bestNeighbor = (): Neighbor | null => {
  const nb = ptpNeighbors() ?? [];
  return nb.find((n) => n.best && n.domain === ptpDomain()) ?? nb.find((n) => n.best) ?? null;
};
const logS = (l: number | null) => (l === null ? null : `${+(2 ** l).toFixed(3)}${NB}s (${l < 0 ? '−' : ''}${Math.abs(l)})`);
/** DEMO : la valeur du scénario ; LIVE : celle de l'horloge voisine choisie, « – » sans elle. */
const fromBest = <T,>(demo: T, live: (n: Neighbor) => T | null): T | null => {
  if (!ptpIsLive()) return demo;
  const b = bestNeighbor();
  return b ? live(b) : null;
};

function PtpStatusTable() {
  const now = useNow(250);
  const [details, setDetails] = useState(false);
  const s = ptpAt(now);
  const gm = s.gm ?? gms()[0];
  const fo = s.follow;
  const live = ptpIsLive();
  return (
    <table className="vb-tbl vb-ptp">
      <thead>
        <tr>
          <th>Status</th>
          <th>Network Interfaces</th>
          <th>Grandmaster</th>
          <th>GM Vendor</th>
          <th>Traceable</th>
          <th>Time</th>
          <th />
        </tr>
      </thead>
      <tbody>
        <tr className="big">
          <td>
            <Badge tone={s.tone}>{s.state}</Badge>
          </td>
          <td className="ifs">
            {ifaces().map((i, k) => (
              <span key={i.role} className={s.available[i.role] ? '' : 'off'}>
                {i.role} ({i.name}){fo === i.role && <Star size={11} className="star" fill="currentColor" aria-label="followed" />}
                {k === 0 && ','}
              </span>
            ))}
          </td>
          <td className="mono">{s.gm ? gm.id : '–'}</td>
          <td>{s.gm ? gm.vendor : '–'}</td>
          <td>
            {live ? (
              '–'
            ) : s.gm ? (
              <>
                <span className="vb-dotx ok" />
                Yes
              </>
            ) : (
              <>
                <span className="vb-dotx warn" />
                No
              </>
            )}
          </td>
          <td className="num">{dateTime(now)}</td>
          <td className="r">
            <button type="button" className="vb-link" aria-expanded={details} onClick={() => setDetails(!details)}>
              Details {details ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
          </td>
        </tr>
        {details && (
          <tr className="det">
            <td colSpan={7}>
              <div className="vb-meas">
                {[
                  ['Profile', demoOnly('SMPTE ST 2059-2')],
                  ['Domain', ptpDomain() === null ? null : String(ptpDomain())],
                  ['Port state', live ? (s.portState ?? null) : fo ? `SLAVE (${fo})` : 'LISTENING'],
                  ['Delay mechanism', demoOnly('E2E')],
                  ['Offset from master', fo ? fmtNs(ptpOffsetNs(fo, now)) : null],
                  ['Mean path delay', fo ? fmtNs(ptpDelayNs(fo, now)) : null],
                  ['Steps removed', fo ? fromBest('2', (n) => (n.stepsRemoved === null ? null : String(n.stepsRemoved + 1))) : null],
                  ['GM clock class', s.gm ? fromBest('6', (n) => (n.clockClass === null ? null : String(n.clockClass))) : null],
                  ['GM accuracy', s.gm && gm.accuracy !== '–' ? gm.accuracy : s.gm ? fromBest(null, (n) => n.accuracy) : null],
                  ['GM priority1', s.gm && gm.p1 ? String(gm.p1) : s.gm ? fromBest(null, (n) => (n.priority1 === null ? null : String(n.priority1))) : null],
                  ['GM priority2', s.gm ? fromBest('128', (n) => (n.priority2 === null ? null : String(n.priority2))) : null],
                  ['GM time source', s.gm ? fromBest('GPS (32)', (n) => n.timeSource) : null],
                  ['UTC offset', fromBest('37 s', (n) => (n.utcOffset === null ? null : `${n.utcOffset}${NB}s`))],
                  ['Announce interval', fromBest(`0.25${NB}s (−2)`, (n) => logS(n.announceLog))],
                  ['Sync interval', fromBest(`0.125${NB}s (−3)`, (n) => logS(n.syncLog))],
                  ['State since', dateTime(s.since)],
                ].map(([l, v]) => (
                  <div key={l}>
                    <label>{l}</label>
                    <div className="v">{v ?? '–'}</div>
                  </div>
                ))}
              </div>
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

/** Les horloges voisines mesurées (LIVE) : une ligne par horloge, la choisie étoilée. */
function NeighborRows({ list }: { list: Neighbor[] }) {
  return (
    <>
      {list.map((n) => (
        <tr key={`${n.domain}/${n.clockIdentity}/${n.network}`} className={n.up ? '' : 'off'}>
          <td>{n.domain}</td>
          <td>
            {n.preference}
            {n.best && <Star size={11} className="star" fill="currentColor" aria-label="preferred" />}
          </td>
          <td className="mono">{n.grandmaster ?? '–'}</td>
          <td className="mono">{n.clockIdentity}</td>
          <td className="ell">{n.vendor ?? '–'}</td>
          <td className="num">{n.timeDeltaNs === null ? '–' : n.timeDeltaNs === 0 ? '0' : fmtNs(n.timeDeltaNs)}</td>
          <td>{n.timeSource ?? '–'}</td>
          <td>{n.priority1 ?? '–'}</td>
          <td>
            {n.up ? (
              n.clockClass === null ? (
                '–'
              ) : (
                <>
                  <span className={`vb-dotx ${n.clockClass <= 7 ? 'ok' : 'warn'}`} />
                  {n.clockClass <= 7 ? 'Synchronized' : 'Not synchronized'} ({n.clockClass})
                </>
              )
            ) : (
              <>
                <span className="vb-dotx bad" />
                Announce timeout
              </>
            )}
          </td>
          <td>{n.accuracy ?? '–'}</td>
          <td>{n.priority2 ?? '–'}</td>
          <td>{n.network}</td>
        </tr>
      ))}
    </>
  );
}

function Neighbors() {
  const now = useNow(500);
  const s = ptpAt(now);
  const nb = ptpNeighbors();
  const ref = s.follow ? ptpOffsetNs(s.follow, now) : null;
  return (
    <table className="vb-tbl vb-nb" title={ptpReason() ?? undefined}>
      <thead>
        <tr>
          <th>Domain</th>
          <th>Preference</th>
          <th>Grandmaster</th>
          <th>Clock Identity</th>
          <th>Vendor</th>
          <th>Time Delta</th>
          <th>Time Source</th>
          <th>Priority1</th>
          <th>Clock Class</th>
          <th>Accuracy</th>
          <th>Priority2</th>
          <th>Network</th>
        </tr>
      </thead>
      <tbody>
        {nb?.length ? <NeighborRows list={nb} /> : ifaces().map((i, k) => {
          const up = s.available[i.role];
          const live = ptpIsLive();
          const gm = ptpAt(now).gm ?? gms()[0];
          const off = ptpOffsetNs(i.role, now);
          const delta = !up || ref === null || off === null ? null : s.follow === i.role ? 0 : off - ref;
          return (
            <tr key={i.role} className={up ? '' : 'off'}>
              <td>{ptpDomain() ?? '–'}</td>
              <td>
                {k + 1}
                {k === 0 && <Star size={11} className="star" fill="currentColor" aria-label="preferred" />}
              </td>
              <td className="mono">{up ? gm.id : '–'}</td>
              <td className="mono">{i.bc}</td>
              <td className="ell">{i.bcVendor}</td>
              <td className="num">{delta === null || live ? '–' : delta === 0 ? '0' : fmtNs(delta)}</td>
              <td>{up && !live ? 'GPS (32)' : '–'}</td>
              <td>{up && gm.p1 ? gm.p1 : '–'}</td>
              <td>
                {up ? (
                  <Cls />
                ) : live ? (
                  '–'
                ) : (
                  <>
                    <span className="vb-dotx bad" />
                    Announce timeout
                  </>
                )}
              </td>
              <td>{up ? gm.accuracy : '–'}</td>
              <td>{up && !live ? 128 : '–'}</td>
              <td>{i.role}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

const ESS = { video: 'Video', audio: 'Audio', anc: 'Anc' } as const;
const tagOf = (f: Flow) => `${f.name.replace(/ (A|ANC)$/, '')} ${ESS[f.essence]}@${f.role}`;
const secOf = (t: number) => Math.floor((t - T0) / 1000);

function Legend({ items, onToggle }: { items: { id: string; label: string; color: number; off: boolean }[]; onToggle?: (id: string) => void }) {
  return (
    <div className="vb-legend">
      {items.map((i) =>
        onToggle ? (
          <button key={i.id} type="button" aria-pressed={!i.off} className={i.off ? 'off' : ''} onClick={() => onToggle(i.id)}>
            <i className={`vb-c${i.color}`} />
            {i.label}
          </button>
        ) : (
          <span key={i.id}>
            <i className={`vb-c${i.color}`} />
            {i.label}
          </span>
        ),
      )}
    </div>
  );
}

export function TimingView({ svc }: { svc: Service }) {
  const [w, setW] = useState<Win>(win);
  const [hid, setHid] = useState(() => new Set(hidden));
  const [rev, setRev] = useState(0);
  useEffect(() => onPtp(() => setRev((r) => r + 1)), []);
  useEffect(() => {
    win = w;
  }, [w]);
  const windowMs = Number(w) * 1000;
  const flows = svc.flows;
  const color = (f: Flow) => flows.indexOf(f) % 6;
  const shown = flows.filter((f) => !hid.has(f.id));
  const toggle = (id: string) => {
    const n = new Set(hid);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    hidden.clear();
    n.forEach((x) => hidden.add(x));
    setHid(n);
  };
  const vid = shown.filter((f) => f.essence === 'video');
  const tag = `${svc.id}|${[...hid].join(',')}|${rev}`;
  const t21 = vid[0] ? timing21(svc, vid[0]) : null;
  const ptpStep = w === '60' ? 250 : 1000;
  const ptpPanels: StackPanel[] = [
    { title: 'Offset (ns)', zero: true, series: ifaces().map((i, k) => ({ color: k, at: (t: number) => ptpOffsetNs(i.role, t) })) },
    { title: 'Path delay (ns)', series: ifaces().map((i, k) => ({ color: k, at: (t: number) => ptpDelayNs(i.role, t) })) },
  ];
  const panels: StackPanel[] = [
    { title: 'VRX (packets)', min: 0, limit: vid.length && t21?.type !== 'W' ? t21?.vrxFull : null, series: vid.map((f) => ({ color: color(f), at: (t: number) => vrxPeak(svc, f, secOf(t)) })) },
    { title: 'CMax (packets)', min: 0, limit: vid.length ? t21?.cmax : null, series: vid.map((f) => ({ color: color(f), at: (t: number) => cmaxPeak(svc, f, secOf(t)) })) },
    { title: 'RTP offset (µs)', zero: true, series: shown.map((f) => ({ color: color(f), at: (t: number) => rtpOffsetUs(svc, f, secOf(t)) })) },
    { title: 'Latency (ms)', min: 0, series: shown.map((f) => ({ color: color(f), at: (t: number) => latencyMs(f, secOf(t)) })) },
  ];
  return (
    <div className="vb-timing">
      <section>
        <h3>PTP Status</h3>
        <PtpStatusTable />
      </section>
      <section>
        <h3>Neighbor PTP Clocks</h3>
        <div className="vb-tblwrap">
          <Neighbors />
        </div>
      </section>
      <section>
        <div className="vb-h3row">
          <h3>PTP</h3>
          <Segmented<Win>
            className="vb-win"
            value={w}
            onChange={setW}
            options={[
              { value: '60', label: '1 min' },
              { value: '600', label: '10 min' },
            ]}
          />
        </div>
        <div className="vb-plot">
          <Stack panels={ptpPanels} windowMs={windowMs} step={ptpStep} tag={`ptp|${rev}`} />
          <Legend items={ifaces().map((i, k) => ({ id: i.role, label: `${i.role} (${i.name})`, color: k, off: false }))} />
        </div>
      </section>
      <section>
        <h3>ST 2110-21</h3>
        <div className="vb-plot">
          <Stack panels={panels} windowMs={windowMs} step={1000} tag={tag} />
          <Legend items={flows.map((f) => ({ id: f.id, label: tagOf(f), color: color(f), off: hid.has(f.id) }))} onToggle={toggle} />
        </div>
        <Table21 svc={svc} windowMs={windowMs} />
      </section>
    </div>
  );
}

function Table21({ svc, windowMs }: { svc: Service; windowMs: number }) {
  const now = useNow(1000);
  const s1 = secOf(now) - 1;
  const s0 = s1 - Math.round(windowMs / 1000) + 1;
  const peak = (fn: (sec: number) => number | null) => {
    let m: number | null = null;
    for (let s = s0; s <= s1; s++) {
      const v = fn(s);
      if (v !== null) m = m === null ? v : Math.max(m, v);
    }
    return m;
  };
  const d = (v: number | null, f: (x: number) => string) => (v === null ? '–' : f(v));
  return (
    <table className="vb-tbl vb-t21">
      <thead>
        <tr>
          <th>Flow</th>
          <th>Type</th>
          <th className="r">VRX peak</th>
          <th className="r">VRX full</th>
          <th className="r">CMax peak</th>
          <th className="r">CMAX</th>
          <th className="r">TRO</th>
          <th className="r">RTP offset</th>
          <th className="r">Latency</th>
          <th>Compliance</th>
        </tr>
      </thead>
      <tbody>
        {svc.flows.map((f) => {
          const tm = timing21(svc, f);
          const vrx = peak((s) => vrxPeak(svc, f, s));
          const cm = peak((s) => cmaxPeak(svc, f, s));
          const ok = tm.type === null ? null : (vrx ?? 0) <= (tm.vrxFull ?? 0) && (cm ?? 0) <= (tm.cmax ?? 0);
          return (
            <tr key={f.id}>
              <td>
                <i className={`vb-sw vb-c${svc.flows.indexOf(f) % 6}`} />
                {tagOf(f)}
              </td>
              <td>{tm.type === 'N' ? 'Narrow (N)' : tm.type === 'NL' ? 'Narrow Linear (NL)' : tm.type === 'W' ? 'Wide (W)' : '–'}</td>
              <td className="r">{d(vrx, String)}</td>
              <td className="r dim">{d(tm.vrxFull, String)}</td>
              <td className="r">{d(cm, String)}</td>
              <td className="r dim">{d(tm.cmax, String)}</td>
              <td className="r">{d(troMs(svc, f, s1), (v) => `${v.toFixed(3)}${NB}ms`)}</td>
              <td className="r">{d(rtpOffsetUs(svc, f, s1), (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}${NB}µs`)}</td>
              <td className="r">{d(latencyMs(f, s1), (v) => `${v.toFixed(3)}${NB}ms`)}</td>
              <td>{ok === null ? '–' : vrx === null ? '–' : <Badge tone={ok ? 'ok' : 'bad'}>{ok ? 'Compliant' : 'Non-compliant'}</Badge>}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
