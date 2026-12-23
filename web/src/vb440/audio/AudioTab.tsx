// L'onglet Audio : Meters (R17, R18, R22), Dolby ED2 (R19, R21), S-ADM (R20). Adresse :
// ?tab=audio&sub=meters|ed2|sadm|spectrum. Spectrum : phase et spectre (ancienne sonde).
import { useState } from 'react';
import { Empty, SubTabs } from '@strata/ui';
import { AudioLines } from 'lucide-react';
import type { Service } from '../demo';
import { sim } from '../sim';
import * as bs from './bs1770';
import * as da from './demo-audio';
import * as li from './listen';
import { Ed2View } from './Ed2';
import { MetersView } from './Meters';
import { SadmView } from './Sadm';
import { SpectrumView } from '../Signal';
import './audio.css';

type ASub = 'meters' | 'ed2' | 'sadm' | 'spectrum';
const SUBS: [ASub, string][] = [
  ['meters', 'Meters'],
  ['ed2', 'Dolby ED2'],
  ['sadm', 'S-ADM'],
  ['spectrum', 'Spectrum'],
];
const q = new URLSearchParams(location.search);
const first = (SUBS.find(([id]) => id === q.get('sub'))?.[0] ?? 'meters') as ASub;
if (q.has('debug')) Object.assign(window, { vbAudio: { ...bs, ...da, ...li, sim } });

export function AudioTab({ svc }: { svc: Service }) {
  const [sub, setSub] = useState<ASub>(first);
  return (
    <>
      <div className="vb-subhead">
        <SubTabs<ASub> items={SUBS.map(([id, label]) => ({ id, label }))} value={sub} onChange={setSub} />
      </div>
      <div className="vb-scroll au-scroll">
        {!svc.audio ? (
          <Empty icon={AudioLines} text={svc.noAudio ? 'No audio essence' : 'No audio'} />
        ) : sub === 'meters' ? (
          <MetersView key={svc.id} svc={svc} />
        ) : sub === 'ed2' ? (
          <Ed2View key={svc.id} svc={svc} />
        ) : sub === 'spectrum' ? (
          <SpectrumView key={svc.id} svc={svc} />
        ) : (
          <SadmView key={svc.id} svc={svc} />
        )}
      </div>
    </>
  );
}
