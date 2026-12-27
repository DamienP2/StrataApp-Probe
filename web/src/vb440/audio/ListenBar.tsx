// La barre d'écoute sous le moniteur (R22) : le service et le groupe écouté (menu : groupe,
// réduction Lo/Ro ou Lt/Rt), DIM, et le casque (écoute coupée par défaut, ouverte d'un geste).
import { useEffect, type MouseEvent } from 'react';
import { HeadphoneOff, Headphones } from 'lucide-react';
import { openContextMenu } from '@strata/ui';
import type { Service } from '../demo';
import { groupsOf } from './demo-audio';
import { can } from '../../rights';
import { groupOf, listen, listenTo, soloOf, useListen } from './listen';

export function ListenBar({ svc }: { svc: Service }) {
  const ls = useListen();
  useEffect(() => listenTo(svc), [svc]);
  const groups = groupsOf(svc);
  const g = groups[groupOf(svc)];
  if (!g) return null;
  const solo = soloOf(svc);
  const names = groups.flatMap((x) => x.names);
  const what = solo.length ? solo.map((c) => names[c]).join(' ') : `${g.first + 1}–${g.first + g.names.length} (${g.name})`;
  const menu = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, currentTarget: e.currentTarget }, [
      ...groups.map((x, i) => ({ label: `${x.first + 1}–${x.first + x.names.length} (${x.name})`, side: i === groupOf(svc) && !solo.length ? '✓' : undefined, onClick: () => listen.set({ group: { ...ls.group, [svc.id]: i }, solo: { ...ls.solo, [svc.id]: [] } }) })),
      'sep',
      { label: 'Lo/Ro', side: ls.downmix === 'LoRo' ? '✓' : undefined, onClick: () => listen.set({ downmix: 'LoRo' }) },
      { label: 'Lt/Rt', side: ls.downmix === 'LtRt' ? '✓' : undefined, onClick: () => listen.set({ downmix: 'LtRt' }) },
    ]);
  };
  return (
    <div className="au-listen">
      <button type="button" className="au-listen-what" aria-haspopup="menu" onClick={menu}>
        {svc.name}
        <span>{what}</span>
      </button>
      <button type="button" className={`st-btn small au-dim${ls.dim ? ' on' : ''}`} aria-pressed={ls.dim} onClick={() => listen.set({ dim: !ls.dim })}>
        DIM
      </button>
      <button type="button" disabled={!can('probe.listen')} className={`st-btn small au-hpbtn${ls.on ? ' on' : ''}`} aria-pressed={ls.on} aria-label={ls.on ? 'Stop listening' : 'Listen'} title={ls.on ? 'Stop listening' : 'Listen'} onClick={() => listen.set({ on: !ls.on })}>
        {ls.on ? <Headphones size={16} /> : <HeadphoneOff size={16} />}
      </button>
    </div>
  );
}
