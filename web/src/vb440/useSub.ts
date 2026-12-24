// Le sous-onglet de chaque onglet : le dernier ouvert par l'utilisateur, d'une source, d'un onglet
// et d'une visite à l'autre. `?sub=` dans l'adresse passe devant, une fois.
import { useState } from 'react';
import { getPref, setPref } from '../prefs';

let asked = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('sub');

export function firstSub<S extends string>(tab: string, ids: readonly S[], asked: string | null): S {
  const known = (v: string | null) => ids.find((id) => id === v);
  return known(asked) ?? known(getPref(`sub.${tab}`)) ?? ids[0];
}

/** `ids` : les sous-onglets, celui par défaut en premier. */
export function useSub<S extends string>(tab: string, ids: readonly S[]): [S, (s: S) => void] {
  const [sub, set] = useState<S>(() => firstSub(tab, ids, asked));
  return [
    sub,
    (s) => {
      asked = null;
      setPref(`sub.${tab}`, s);
      set(s);
    },
  ];
}
