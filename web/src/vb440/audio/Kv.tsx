// Les tableaux de métadonnées (R19, R20, R23) : libellé, valeur (point d'état facultatif), fiche
// d'aide. Une valeur absente s'écrit « – ».
import type { ReactNode } from 'react';
import { InfoTip } from './InfoCard';

export interface Row {
  label: ReactNode;
  value: ReactNode;
  tone?: 'ok' | 'warn' | 'bad';
  sub?: boolean;
  dim?: boolean;
  info?: { label: string; render: (now: number) => ReactNode };
}

export function KvTable({ title, rows, className }: { title?: string; rows: Row[]; className?: string }) {
  return (
    <section className={`au-kvt${className ? ` ${className}` : ''}`}>
      {title && <h4>{title}</h4>}
      <div className="au-kvt-rows">
        {rows.map((r, i) => (
          <div key={i} className={`au-kvr${r.sub ? ' sub' : ''}${r.dim ? ' dim' : ''}`}>
            <span className="l">
              {r.sub && <i className="au-sub" />}
              {r.label}
            </span>
            <span className="v">
              {r.tone && r.value !== null && r.value !== undefined && <i className={`dot ${r.tone}`} />}
              {r.value ?? '–'}
            </span>
            <span className="i">{r.info && <InfoTip label={r.info.label} render={r.info.render} />}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Un tableau à colonnes (lits, objets, paquets) : en-têtes discrets, lignes à fond de rangée. */
export function Grid({ cols, head, rows, className }: { cols: string; head: ReactNode[]; rows: { key: string; cells: ReactNode[]; dim?: boolean; span?: ReactNode }[]; className?: string }) {
  return (
    <div className={`au-grid${className ? ` ${className}` : ''}`} style={{ gridTemplateColumns: cols }}>
      {head.map((h, i) => (
        <span key={`h${i}`} className="h">
          {h}
        </span>
      ))}
      {rows.map((r) => (
        <div key={r.key} className={`r${r.dim ? ' dim' : ''}`}>
          {r.cells.map((c, i) => (
            <span key={i}>{c}</span>
          ))}
          {r.span !== undefined && <span className="span">{r.span}</span>}
        </div>
      ))}
    </div>
  );
}
