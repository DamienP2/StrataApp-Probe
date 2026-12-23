// Ce que dit l'image du moniteur quand l'aperçu ne joue pas : la source, ou seulement l'aperçu.

const GONE = ['noPicture', 'flowDown'];

/** L'aperçu passe par le navigateur : arrêté alors que la source est bien reçue, le signal n'est pas
 *  en cause. */
export function previewText(o: { st: { disconnected?: boolean; settling?: boolean; alarms?: { code: string }[] } | null; core?: string; idle: boolean; preview: string }): string {
  if (o.st?.disconnected) return 'Not connected';
  if (o.core === 'off') return 'Off';
  if (o.st?.settling || o.core === 'warming' || o.idle) return 'Receiving…';
  const gone = o.core === 'fault' || o.st?.alarms?.some((a) => GONE.includes(a.code));
  if (gone) return 'No signal';
  return o.st && o.preview !== 'connecting' ? 'Preview interrupted' : 'Receiving…';
}
