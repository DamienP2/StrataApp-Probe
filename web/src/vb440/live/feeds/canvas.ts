// Video › Canvas : les dispositions de l'utilisateur gardées par Probe (GET / PUT
// /api/instrument/canvas), à la place du navigateur. Même forme que Canvas.tsx (Layout, Tile).
import { api } from '../../../api';

export type TileKind = 'preview' | 'waveform' | 'vectorscope' | 'diamond' | 'cie' | 'audio';
export interface Tile {
  id: string;
  kind: TileKind;
  svc: string;
  x: number;
  y: number;
  w: number;
  h: number;
  mode?: string;
}
export interface Layout {
  id: string;
  name: string;
  cols: number;
  rows: number;
  tiles: Tile[];
}
export interface Saved {
  /** null : rien d'enregistré (les dispositions d'origine). */
  layouts: Layout[] | null;
  active?: string | null;
}

export function loadLayouts(): Promise<Saved> {
  return api<Saved>('GET', '/api/instrument/canvas');
}

export function saveLayouts(layouts: Layout[], active?: string | null): Promise<Saved> {
  return api<Saved>('PUT', '/api/instrument/canvas', { layouts, active: active ?? null });
}
