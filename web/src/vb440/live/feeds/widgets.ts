// Ancillary › Widgets : le module servi par Probe (/jsapi/jsapi.mjs, classe Widget) et ses
// services. Le code d'intégration de la vue pointe sur `moduleUrl()`.
import { api } from '../../../api';

export interface WidgetService {
  key: string;
  label: string;
  video: boolean;
  audio: boolean;
}

export function loadServices(): Promise<WidgetService[]> {
  return api<{ services: WidgetService[] }>('GET', '/api/instrument/widgets').then((v) => v.services);
}

/** L'adresse du module, à côté de l'interface de Probe (le Core la sert sous le préfixe de l'appli). */
export function moduleUrl(): string {
  return new URL('jsapi/jsapi.mjs', location.href.split('#')[0].replace(/[^/]*$/, '')).href;
}
