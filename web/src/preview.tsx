// Les aperçus (une image par seconde, seulement à l'écran) et les tuiles, repris du Core.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { usePageVisible } from './poll';
import { friendly } from './errors';

export function Preview({ src, on, empty, children }: { src: string; on: boolean; empty: string; children?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  const visible = usePageVisible();
  const [img, setImg] = useState<string | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setSeen(e.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!on) setImg(null);
    if (!on || !seen || !visible) return;
    let gone = false;
    let n = 0;
    // La réponse attendue : une image en retard (d'une lecture précédente) est ignorée.
    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let im: HTMLImageElement | null = null;
    // L'image suivante est demandée une fois la précédente arrivée (ou ratée), au moins 1 s après
    // le début de la précédente : jamais d'images qui s'empilent sur un serveur lent.
    const load = () => {
      const mine = ++seq;
      const start = Date.now();
      const url = `${src}${src.includes('?') ? '&' : '?'}n=${start}-${n++}`;
      const next = () => {
        if (gone || mine !== seq) return;
        timer = setTimeout(load, Math.max(0, 1000 - (Date.now() - start)));
      };
      im = new Image();
      im.onload = () => {
        if (gone || mine !== seq) return;
        setImg(url);
        next();
      };
      im.onerror = () => {
        if (gone || mine !== seq) return;
        setImg(null);
        next();
      };
      im.src = url;
    };
    load();
    return () => {
      gone = true;
      clearTimeout(timer);
      if (im) {
        im.onload = im.onerror = null;
        im.src = '';
      }
    };
  }, [src, on, seen, visible]);
  return (
    <div className="core-input-pic" ref={box}>
      {img ? <img src={img} alt="" /> : <span>{empty}</span>}
      {img && children}
    </div>
  );
}

export function Tile({ head, sub, pic, error, foot }: { head: ReactNode; sub?: string; pic: ReactNode; error?: string | null; foot: ReactNode }) {
  return (
    <div className="core-input">
      {pic}
      <div className="core-input-head">{head}</div>
      {sub && <div className="st-muted core-input-card">{sub}</div>}
      {error && <div className="core-warn">{friendly(error)}</div>}
      {foot}
    </div>
  );
}
