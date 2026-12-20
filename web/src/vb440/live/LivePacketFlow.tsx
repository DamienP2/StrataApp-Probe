// Packet Flow en LIVE : la disposition de R02 ; au centre ce que le Core compte (protection,
// pertes rattrapables par chemin, pertes non rattrapables, depuis l'ouverture du flux). Les nuages
// de paquets et l'écart entre chemins demandent l'arrivée de chaque paquet : non mesurés ici.
import { useState } from 'react';
import { Activity } from 'lucide-react';
import { Badge, Empty, SubTabs } from '@strata/ui';
import { capability } from './capability';
import { useLiveCtx } from './context';
import { DASH, Unavailable, fmtCount, hhmmssLocal } from './parts';
import { flowTone } from './LiveStatus';
import '../net.css';

const NAME = { video: 'Video', audio: 'Audio', anc: 'Ancillary' } as const;

export function LivePacketFlow() {
  const { snap, end, mode } = useLiveCtx();
  const flows = snap?.flows ?? [];
  const [id, setId] = useState<string | null>(null);
  const f = flows.find((x) => x.id === id) ?? flows[0];
  if (!f) return <Empty icon={Activity} text={snap?.at == null ? 'No data' : 'No IP flow'} />;
  const cloud = capability('packet.cloud', mode);
  const p = f.paths.find((x) => x.role === 'Primary');
  const s = f.paths.find((x) => x.role === 'Secondary');
  const tone = flowTone(f);
  const status = !f.signal ? 'No signal' : !f.redundant ? 'Single path' : f.paths.every((x) => x.state === 'ok') ? 'Protected' : 'Unprotected';
  return (
    <div className="vb-pf">
      <div className="vb-subhead">
        <SubTabs<string> items={flows.map((x) => ({ id: x.id, label: `${NAME[x.essence]} ${x.name}` }))} value={f.id} onChange={setId} />
      </div>
      <div className="vb-pf-head">
        <span className="t">Primary</span>
        <div className="vb-pf-first">
          <label>Packets received first on</label>
          <span className="dim" title={cloud.reason}>
            {DASH}
          </span>
        </div>
        <span className="t">Secondary</span>
      </div>
      <div className="vb-pf-body">
        <div className="vb-pf-col">
          <Unavailable cap={cloud} />
        </div>
        <div className="vb-pf-mid">
          <div className="vb-pf-k">
            <label>Current time</label>
            <b className="num">{hhmmssLocal(end)}</b>
          </div>
          <div className="vb-pf-k">
            <label>Protection status</label>
            <Badge tone={tone === 'none' ? undefined : tone === 'ok' ? 'ok' : tone === 'warn' ? 'warn' : 'bad'}>{tone === 'none' ? DASH : status}</Badge>
            {f.signalSince !== null && <span className="since">since {hhmmssLocal(f.signalSince)}</span>}
          </div>
          <div className="vb-pf-k">
            <label>Recoverable loss</label>
            <span className="two">
              <span>
                <b className="num">{f.redundant ? fmtCount(p?.lost.total) : DASH}</b>
                <small>Primary</small>
              </span>
              <span>
                <b className="num">{f.redundant ? fmtCount(s?.lost.total) : DASH}</b>
                <small>Secondary</small>
              </span>
            </span>
          </div>
          <div className="vb-pf-k">
            <label>Unrecoverable loss</label>
            <b className={`num${f.output.total ? ' bad' : ''}`}>{fmtCount(f.output.total)}</b>
          </div>
          <div className="vb-pf-k">
            <label>Path differential</label>
            <b className="num dim" title={capability('packet.differential', mode).reason}>
              {DASH}
            </b>
          </div>
        </div>
        <div className="vb-pf-col">{s ? <Unavailable cap={cloud} /> : <div className="vb-pf-none">{DASH}</div>}</div>
      </div>
    </div>
  );
}
