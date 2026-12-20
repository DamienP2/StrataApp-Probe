// L'onglet Ancillary : Packets (ST 291 sur ST 2110-40), SR Live (R23), Widgets (R24), Data (les
// données lues par l'analyse dans toute source, EPG d'un flux TS). Adresse :
// ?tab=anc&sub=packets|srlive|widgets|data.
import { useState } from 'react';
import { SubTabs } from '@strata/ui';
import type { Service } from '../demo';
import { PacketsView } from './Packets';
import { SrLiveView } from './SrLive';
import { WidgetsView } from './Widgets';
import { DataView } from '../Signal';
import '../audio/audio.css';

type NSub = 'packets' | 'srlive' | 'widgets' | 'data';
const SUBS: [NSub, string][] = [
  ['packets', 'Packets'],
  ['srlive', 'SR Live'],
  ['widgets', 'Widgets'],
  ['data', 'Data'],
];
const q = new URLSearchParams(location.search);
const first = (SUBS.find(([id]) => id === q.get('sub'))?.[0] ?? 'packets') as NSub;

export function AncTab({ svc }: { svc: Service }) {
  const [sub, setSub] = useState<NSub>(first);
  return (
    <>
      <div className="vb-subhead">
        <SubTabs<NSub> items={SUBS.map(([id, label]) => ({ id, label }))} value={sub} onChange={setSub} />
      </div>
      <div className="vb-scroll au-scroll">
        {sub === 'packets' ? <PacketsView key={svc.id} svc={svc} /> : sub === 'srlive' ? <SrLiveView key={svc.id} svc={svc} /> : sub === 'data' ? <DataView key={svc.id} svc={svc} /> : <WidgetsView key={svc.id} svc={svc} />}
      </div>
    </>
  );
}
