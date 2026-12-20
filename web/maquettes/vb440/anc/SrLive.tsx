// Ancillary › SR Live (R23) : les métadonnées Sony SR Live de la caméra, en deux colonnes de
// tableaux (Signal Profile, HDR/SDR Relationship, HDR Adjustment | SDR Adjustment, Information),
// une fiche d'aide par ligne.
import { Empty } from '@strata/ui';
import { Camera } from 'lucide-react';
import { cutAt, type Service } from '../demo';
import { useNow } from '../sim';
import { Card } from '../audio/InfoCard';
import { KvTable } from '../audio/Kv';
import { srLiveOf } from './demo-anc';

export function SrLiveView({ svc }: { svc: Service }) {
  const now = useNow(500);
  const cols = srLiveOf(svc);
  if (!cols) return <Empty icon={Camera} text="No SR Live metadata" />;
  const anc = svc.flows.filter((f) => f.essence === 'anc');
  const cut = anc.length > 0 && anc.every((f) => cutAt(f, now));
  return (
    <div className="au-meta">
      <div className="au-meta-head">
        <h3>SR Live Metadata</h3>
      </div>
      <div className="au-cols2 an-sr">
        {cols.map((groups, i) => (
          <div key={i}>
            {groups.map((g) => (
              <KvTable
                key={g.title}
                title={g.title}
                rows={g.rows.map((r) => ({
                  label: r.label,
                  value: cut ? null : r.value,
                  info: { label: r.label, render: () => <Card lead={r.help} parts={[{ fact: { current: cut ? '–' : (r.value ?? '–'), range: r.range } }]} /> },
                }))}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
