// JPEG XS (R13) : l'arbre Service / Pid d'un flux TR-07 (MPEG-TS) — descripteur JPEG XS,
// informations vidéo, PMT, PCR, audio ST 302, ANC ST 2038 — ou, pour un flux TR-08 (ST 2110-22),
// le SDP et l'en-tête de charge RTP ; dans les deux cas, l'en-tête d'image du codestream. Chaque
// ligne se déplie sur place.
import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Segmented } from '@strata/ui';
import { SERVICES, type Service } from '../demo';
import { xsSources, type XsSource } from './demo-video';
import { Bar } from './controls';

const DEMO_SOURCES = xsSources(SERVICES);

export function JpegXsView({ svc }: { svc: Service }) {
  // Une source réelle : elle seule, sans ce que Probe ne décode pas (« – »), jamais les sources DEMO.
  const read = svc.live?.xs?.();
  const SOURCES: XsSource[] = svc.live ? (read?.length ? read : [{ id: svc.id, name: svc.name, transport: 'TR-08', head: '–', nodes: [], foot: [] }]) : DEMO_SOURCES;
  const [pick, setPick] = useState<string | null>(null);
  const id = pick ?? (SOURCES.some((s) => s.id === svc.id) ? svc.id : SOURCES[SOURCES.length - 1].id);
  const src = SOURCES.find((s) => s.id === id) ?? SOURCES[0];
  const [open, setOpen] = useState<Record<string, string[]>>({});
  const opened = open[src.id] ?? (src.nodes[0] ? [src.nodes[0].id, ...(src.transport === 'TR-08' ? ['cs'] : [])] : []);
  const toggle = (n: string) => setOpen({ ...open, [src.id]: opened.includes(n) ? opened.filter((x) => x !== n) : [...opened, n] });
  return (
    <>
      <div className="vbv-xs" title={svc.live?.reason ?? undefined}>
        <h3>{src.name}</h3>
        <div className="vbv-xs-head">{src.transport === 'TR-07' ? 'Service/Pid' : 'Flow'}</div>
        <div className="vbv-xs-svc">{src.head}</div>
        {src.nodes.map((n) => {
          const on = opened.includes(n.id);
          return (
            <div key={n.id} className={`vbv-xs-node${on ? ' open' : ''}`}>
              <button type="button" className="vbv-xs-row" aria-expanded={on} onClick={() => toggle(n.id)}>
                <span className="pid">{n.pid ?? ''}</span>
                <span className="nm">{n.name}</span>
                {on ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              </button>
              {on && (
                <div className="vbv-xs-body">
                  {n.groups.map((g) => (
                    <div key={g.title} className="vbv-xs-group">
                      <div className="gt">{g.title}</div>
                      <table>
                        <tbody>
                          {g.rows.map((r) => (
                            <tr key={r.k}>
                              <td>{r.k}</td>
                              <td>{r.v}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
        <div className="vbv-xs-foot">
          {src.foot.map((r) => (
            <div key={r.k}>
              {r.k}: {r.v}
            </div>
          ))}
        </div>
      </div>
      <Bar>
        <Segmented<string> className="vbv-seg" value={src.id} onChange={setPick} options={SOURCES.map((s) => ({ value: s.id, label: svc.live && !read?.length ? s.name : `${s.name} · ${s.transport}` }))} />
      </Bar>
    </>
  );
}
