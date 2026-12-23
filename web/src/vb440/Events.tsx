// Network › Events (R05) : le journal du service, le plus récent en haut, par jour ; l'heure n'est
// écrite qu'une fois par seconde. Une arrivée ne déplace pas la lecture en cours.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { eventsOf, logTone, onIncidents, type Service } from './demo';
import { clock, hhmmss, useNow } from './sim';

export function EventsView({ svc }: { svc: Service }) {
  const now = useNow(500);
  const [rev, setRev] = useState(0);
  useEffect(() => onIncidents(() => setRev((r) => r + 1)), []);
  const sec = Math.floor(now / 1000);
  const list = useMemo(() => eventsOf(svc, sec * 1000 + 999), [svc, sec, rev]);
  const box = useRef<HTMLDivElement | null>(null);
  const prev = useRef({ h: 0, top: 0, first: '' });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const first = list[0] ? `${list[0].at}${list[0].flow}${list[0].msg}` : '';
    if (prev.current.first && first !== prev.current.first && el.scrollTop > 0) el.scrollTop += el.scrollHeight - prev.current.h;
    prev.current = { h: el.scrollHeight, top: el.scrollTop, first };
  }, [list]);
  let day = '';
  let last = -1;
  return (
    <div className="vb-events" ref={box}>
      <table>
        <thead>
          <tr>
            <th className="t">Time</th>
            <th className="f">Flow</th>
            <th>Message</th>
            <th className="k">Event</th>
          </tr>
        </thead>
        <tbody>
          {list.map((e, i) => {
            const d = clock(e.at).date;
            const s = Math.floor(e.at / 1000);
            const head = d !== day;
            day = d;
            const showT = s !== last || head;
            last = s;
            return (
              <Fragment key={`${e.at}-${e.flow}-${i}`}>
                {head && (
                  <tr className="day">
                    <td colSpan={4}>{d}</td>
                  </tr>
                )}
                <tr className={logTone(e, e.kind === 'PACKET_LOSS' || e.kind === 'SIGNAL_LOSS' ? 'bad' : e.kind === 'PATH_LOSS' ? 'warn' : '')}>
                  <td className="t">{showT ? hhmmss(e.at) : ''}</td>
                  <td className="f">{e.flow}</td>
                  <td className="m">{e.msg}</td>
                  <td className="k">{e.kind}</td>
                </tr>
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
