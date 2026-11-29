// Les erreurs du serveur (texte court en anglais) dans la langue de l'interface.
import { t } from '@strata/ui';
import { ApiError } from './api';

export function friendly(e: unknown): string {
  if (e instanceof ApiError && e.status === 0) return t('The server does not answer');
  const m = (e as Error)?.message ?? String(e);
  return t(m.charAt(0).toUpperCase() + m.slice(1));
}
