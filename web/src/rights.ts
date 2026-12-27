// Les droits de l'utilisateur dans Probe (`/api/me`, donnés groupe par groupe dans le Core). Le serveur
// les vérifie ; la page grise ou cache ce qui serait refusé.
let me: { admin: boolean; rights?: string[] } | null = null;

export const setRights = (u: { admin: boolean; rights?: string[] }) => void (me = u);

export type Right = 'probe.listen' | 'probe.reset' | 'probe.pins' | 'probe.capture' | 'probe.capture.file' | 'probe.capture.delete' | 'probe.generator';

export const can = (r: Right) => !!me && (me.admin || !!me.rights?.includes(r));
