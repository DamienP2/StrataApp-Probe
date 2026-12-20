// La fiche d'aide contextuelle (R21) : la petite icône « i » ouvre, près de la valeur, une fiche
// étroite : ce que mesure la valeur et son signe, la valeur courante (relue en continu), la valeur
// attendue, la plage et la cause d'un défaut. Survol, focus clavier ou toucher ; Échap ou un clic
// ailleurs la ferme ; elle se replace au bord de la fenêtre.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Info } from 'lucide-react';
import { useNow } from '../sim';

export interface Fact {
  tone?: 'ok' | 'bad' | 'warn';
  current: string;
  expected?: string;
  range?: string;
}

/** Le contenu d'une fiche : un titre, des paragraphes, puis pour chaque grandeur ses valeurs. */
export function Card({ lead, parts }: { lead?: string; parts: { title?: string; text?: string[]; fact?: Fact }[] }) {
  return (
    <>
      {lead && <p>{lead}</p>}
      {parts.map((p, i) => (
        <div key={i} className="au-card-part">
          {p.title && <b>{p.title}</b>}
          {p.text?.map((t) => <p key={t}>{t}</p>)}
          {p.fact && (
            <dl className={p.fact.tone ?? ''}>
              <div>
                {p.fact.tone && p.fact.tone !== 'ok' && <i className={`dot ${p.fact.tone}`} />}
                <dt>Current value:</dt> <dd>{p.fact.current}</dd>
              </div>
              {p.fact.expected && (
                <div>
                  <dt>Acceptable value:</dt> <dd>{p.fact.expected}</dd>
                </div>
              )}
              {p.fact.range && (
                <div>
                  <dt>Range:</dt> <dd>{p.fact.range}</dd>
                </div>
              )}
            </dl>
          )}
        </div>
      ))}
    </>
  );
}

function Live({ render }: { render: (now: number) => ReactNode }) {
  const now = useNow(250);
  return <>{render(now)}</>;
}

export function InfoTip({ label, render }: { label: string; render: (now: number) => ReactNode }) {
  const [open, setOpen] = useState<'hover' | 'pin' | null>(null);
  const btn = useRef<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!open || !btn.current || !card.current) return;
    const b = btn.current.getBoundingClientRect();
    const c = card.current.getBoundingClientRect();
    const m = 8;
    let left = b.right - c.width + 6;
    if (left < m) left = m;
    if (left + c.width > innerWidth - m) left = innerWidth - m - c.width;
    let top = b.bottom + 6;
    if (top + c.height > innerHeight - m) top = Math.max(m, b.top - 6 - c.height);
    setPos({ left, top });
  }, [open]);
  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(null);
        btn.current?.focus();
      }
    };
    const down = (e: PointerEvent) => {
      if (!btn.current?.contains(e.target as Node) && !card.current?.contains(e.target as Node)) setOpen(null);
    };
    const close = () => setOpen(null);
    addEventListener('keydown', key);
    addEventListener('pointerdown', down);
    addEventListener('resize', close);
    return () => {
      removeEventListener('keydown', key);
      removeEventListener('pointerdown', down);
      removeEventListener('resize', close);
    };
  }, [open]);
  return (
    <span className="au-info" onMouseEnter={() => setOpen((o) => o ?? 'hover')} onMouseLeave={() => setOpen((o) => (o === 'hover' ? null : o))}>
      <button
        ref={btn}
        type="button"
        className="au-info-btn"
        aria-label={label}
        aria-expanded={!!open}
        onClick={() => setOpen((o) => (o === 'pin' ? null : 'pin'))}
        onFocus={() => setOpen((o) => o ?? 'hover')}
        onBlur={(e) => {
          if (!card.current?.contains(e.relatedTarget as Node)) setOpen((o) => (o === 'hover' ? null : o));
        }}
      >
        <Info size={14} strokeWidth={1.8} />
      </button>
      {open && (
        <div ref={card} role="tooltip" className="au-card" style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden', left: 0, top: 0 }}>
          <Live render={render} />
        </div>
      )}
    </span>
  );
}
