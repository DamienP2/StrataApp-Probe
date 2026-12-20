// Network › Events en LIVE : le journal de la source tenu par Probe (format, pertes, PTP, image,
// son…), le plus récent en haut, par jour ; une arrivée ne déplace pas la lecture en cours.
import { Fragment, useLayoutEffect, useMemo, useRef } from 'react';
import { ScrollText } from 'lucide-react';
import { Empty } from '@strata/ui';
import { usePoll } from '../../poll';
import { enc, eventText, type History, type Source } from '../../probe/parts';
import { hhmmssLocal } from './parts';

/** `ptpUnlocked` → `PTP_UNLOCKED`. */
export const kindOf = (code: string) => code.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

export interface LogLine {
  at: number;
  flow: string;
  msg: string;
  kind: string;
  level: 'info' | 'warn' | 'error';
}

export function logOf(h: History | null, src: Source): LogLine[] {
  return (h?.events ?? [])
    .map((e) => {
      const a = e.args ?? {};
      const flow = typeof a.flow === 'string' ? a.flow : Array.isArray(a.flows) ? a.flows.join(', ') : src.label;
      return { at: e.t, flow, msg: eventText(e), kind: kindOf(e.code), level: e.level };
    })
    .sort((a, b) => b.at - a.at);
}

export function useLog(src: Source) {
  return usePoll<History>(`/api/analyze/history?source=${enc(src.key)}`, 2000);
}

const day = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function LiveEvents({ src }: { src: Source }) {
  const h = useLog(src);
  const list = useMemo(() => logOf(h, src).slice(0, 2000), [h, src]);
  const box = useRef<HTMLDivElement | null>(null);
  const prev = useRef({ h: 0, first: '' });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const first = list[0] ? `${list[0].at}${list[0].msg}` : '';
    if (prev.current.first && first !== prev.current.first && el.scrollTop > 0) el.scrollTop += el.scrollHeight - prev.current.h;
    prev.current = { h: el.scrollHeight, first };
  }, [list]);
  if (!h) return <Empty icon={ScrollText} text="No data" />;
  let d0 = '';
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
            const d = day(e.at);
            const s = Math.floor(e.at / 1000);
            const head = d !== d0;
            d0 = d;
            const showT = s !== last || head;
            last = s;
            return (
              <Fragment key={`${e.at}-${i}`}>
                {head && (
                  <tr className="day">
                    <td colSpan={4}>{d}</td>
                  </tr>
                )}
                <tr className={e.level === 'error' ? 'bad' : e.level === 'warn' ? 'warn' : ''}>
                  <td className="t">{showT ? hhmmssLocal(e.at) : ''}</td>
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
