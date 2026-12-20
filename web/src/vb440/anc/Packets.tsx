// Ancillary › Packets : un paquet ST 291 par ligne (état, DID / SDID, type, norme, ligne, canal,
// cadence, compteur, manquants, erreurs de somme de contrôle) ; au clic, le décodage détaillé,
// l'en-tête ST 2110-40 et les mots utiles (UDW) en hexadécimal, relus en continu.
import { useState } from 'react';
import { Empty } from '@strata/ui';
import { Binary } from 'lucide-react';
import type { Service } from '../demo';
import { useNow } from '../sim';
import { ancHead, ancStat, ancTypes, checksum, decode, hx } from './demo-anc';

/** La somme d'une colonne ; « – » quand aucune case n'est mesurée. */
const sum = (v: (number | null)[]) => (v.every((x) => x === null) ? '–' : v.reduce<number>((n, x) => n + (x ?? 0), 0));

export function PacketsView({ svc }: { svc: Service }) {
  const now = useNow(250);
  const types = ancTypes(svc);
  const [sel, setSel] = useState<string | null>(types[0]?.id ?? null);
  if (!types.length) return <Empty icon={Binary} text="No ancillary data" />;
  const cur = types.find((t) => t.id === sel) ?? types[0];
  const stats = types.map((t) => ancStat(svc, t, now));
  const move = (d: number) => {
    const i = types.findIndex((t) => t.id === cur.id);
    const n = types[Math.max(0, Math.min(types.length - 1, i + d))];
    setSel(n.id);
    document.getElementById(`anc-${n.id}`)?.focus();
  };
  const total = stats.reduce((n, s) => n + (s.rate ?? 0), 0);
  return (
    <div className="an-pk">
      <div className="an-sum">
        <span>
          <label>Packets/s</label>
          <b>{stats.every((s) => s.rate === null) ? '–' : total}</b>
        </span>
        <span>
          <label>Total</label>
          <b>{sum(stats.map((s) => s.count))}</b>
        </span>
        <span>
          <label>Missing</label>
          <b className={stats.some((s) => s.missing) ? 'bad' : ''}>{sum(stats.map((s) => s.missing))}</b>
        </span>
        <span>
          <label>Checksum errors</label>
          <b>{sum(stats.map((s) => s.checksum))}</b>
        </span>
      </div>
      <div className="an-table" role="listbox" aria-label="Ancillary packets" onKeyDown={(e) => (e.key === 'ArrowDown' ? (e.preventDefault(), move(1)) : e.key === 'ArrowUp' ? (e.preventDefault(), move(-1)) : undefined)}>
        <div className="an-h">
          <span />
          <span>DID</span>
          <span>SDID</span>
          <span>Type</span>
          <span>Standard</span>
          <span>Line</span>
          <span>C/Y</span>
          <span>Rate</span>
          <span>Count</span>
          <span>Missing</span>
        </div>
        {types.map((t, i) => {
          const s = stats[i];
          const tone = s.tone ?? (s.rate === null ? 'bad' : s.missing ? 'warn' : 'ok');
          return (
            <button key={t.id} id={`anc-${t.id}`} type="button" role="option" aria-selected={cur.id === t.id} className={`an-r${cur.id === t.id ? ' on' : ''}`} onClick={() => setSel(t.id)}>
              <span>
                <i className={`dot ${tone}`} />
              </span>
              <span className="mono">{hx(t.did)}h</span>
              <span className="mono">{hx(t.sdid)}h</span>
              <span className="nm">{t.name}</span>
              <span className="dim">{t.std}</span>
              <span>{t.line ?? '–'}</span>
              <span>{t.c}</span>
              <span>{s.rate === null ? '–' : t.perFrame ? `${s.rate}/s` : 'event'}</span>
              <span className="num">{s.count ?? '–'}</span>
              <span className={`num${s.missing ? ' bad' : ''}`}>{s.missing ?? '–'}</span>
            </button>
          );
        })}
      </div>
      {cur && <Detail svc={svc} id={cur.id} now={now} />}
    </div>
  );
}

function Detail({ svc, id, now }: { svc: Service; id: string; now: number }) {
  const t = ancTypes(svc).find((x) => x.id === id)!;
  const s = ancStat(svc, t, now);
  const d = decode(svc, t, now);
  const cs = checksum(t.did, t.sdid, d.udw);
  const head: [string, string][] = ancHead(svc, t, now) ?? [
    ['C', t.c === '–' ? '–' : t.c === 'C' ? '1' : '0'],
    ['Line_Number', t.line === null ? '–' : String(t.line)],
    ['Horizontal_Offset', svc.live ? '–' : '0'],
    ['StreamNum', svc.live ? '–' : '0'],
    ['DID', `${hx(t.did)}h`],
    ['SDID', `${hx(t.sdid)}h`],
    ['Data_Count', svc.live ? '–' : String(d.udw.length)],
    ['Checksum_Word', svc.live ? '–' : `${hx(cs, 3)}h`],
  ];
  return (
    <div className="an-detail">
      <section>
        <h4>
          {t.name}
          <span>{t.std}</span>
        </h4>
        <dl>
          {(s.rate === null && !svc.live ? d.rows.map(([k]) => [k, '–'] as [string, string]) : d.rows).map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section>
        <h4>ST 2110-40</h4>
        <dl>
          {head.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd className="mono">{v}</dd>
            </div>
          ))}
        </dl>
        <h4>UDW</h4>
        <pre className="an-udw">{s.rate === null ? '–' : d.udw.map((w) => hx(w)).join(' ') || '–'}</pre>
      </section>
    </div>
  );
}
