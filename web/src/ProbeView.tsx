// Ce que Probe sait de l'utilisateur connecté et du serveur (/api/me).
export interface Me {
  user: { id: string; name: string; display: string; admin: boolean; groups: string[]; lang: string; theme: string };
  canEdit: boolean;
  /** Le générateur, d'après les accès du poste. */
  generator?: { run: boolean; source: boolean };
  version: string;
  server: string;
  mxl: boolean;
  /** La source DEMO (maquette) est ouverte : tests seulement (`?mode=demo`). */
  demo?: boolean;
  /** Le fuseau du serveur. */
  timezone?: string | null;
  /** Le Core, vu du navigateur : les réglages de Probe y sont. */
  cockpit?: string | null;
}
