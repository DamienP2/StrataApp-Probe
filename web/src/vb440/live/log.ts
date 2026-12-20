// Le journal d'une source tenu par Probe (format, pertes, PTP, image, son…), le plus récent en
// haut : ce que Network › Events et Status de la maquette affichent en LIVE.
import { usePoll } from '../../poll';
import { enc, eventText, type History, type Source } from '../../probe/parts';

/** `ptpUnlocked` → `PTP_UNLOCKED`. */
export const kindOf = (code: string) => code.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

export interface LogLine {
  at: number;
  flow: string;
  msg: string;
  kind: string;
  level: 'info' | 'warn' | 'error';
}

export function logOf(h: History | null, src: Source): LogLine[] {
  return (h?.events ?? [])
    .map((e) => {
      const a = e.args ?? {};
      const flow = typeof a.flow === 'string' ? a.flow : Array.isArray(a.flows) ? a.flows.join(', ') : src.label;
      return { at: e.t, flow, msg: eventText(e), kind: kindOf(e.code), level: e.level };
    })
    .sort((a, b) => b.at - a.at);
}

export function useLog(src: Source | null) {
  return usePoll<History>(src ? `/api/analyze/history?source=${enc(src.key)}` : null, 2000);
}
