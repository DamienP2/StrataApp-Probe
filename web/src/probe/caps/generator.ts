// Validation des paramètres d'émission du générateur avant tout démarrage : chaque essence passe
// par evaluateCapability (opération generate), puis les quotas de l'option (générateurs, essences
// par type, flux, jambes ST 2022-7). Prévisualisation locale par défaut : emit = false.
// Même logique que src/caps/generator.rs.
import { catalog as defaultCatalog, limitsOf } from './catalog';
import { evaluateCapability } from './evaluate';
import type { CapabilityProfile, CapabilityRequest, CapabilityResult, Catalog, Reason, Runtime } from './types';

export interface GeneratorSpec { id: string; redundant?: boolean; essences: Omit<CapabilityRequest, 'operation' | 'redundant'>[] }
export interface GeneratorPlan { generators: GeneratorSpec[]; emit?: boolean; acceptUnconfirmed?: boolean }

export interface GeneratorCheck {
  /** Paramètres admissibles (catalogue, options, quotas) : la prévisualisation locale peut démarrer. */
  paramsOk: boolean;
  /** Émission réseau possible (paramètres + matériel + implémentation + backend LIVE). */
  emitOk: boolean;
  emit: boolean;
  essences: { generator: string; index: number; media: string; result: CapabilityResult }[];
  quota: { key: string; used: number; limit: number }[];
  reasons: Reason[];
  /** La demande à réserver (clés de ReservationPool). */
  demand: Record<string, number>;
}

export function validateGenerator(plan: GeneratorPlan, profile: CapabilityProfile, runtime: Runtime, c: Catalog = defaultCatalog): GeneratorCheck {
  const lim = limitsOf(profile, runtime.provenance === 'LIVE' ? runtime.options : undefined, c);
  const reasons: Reason[] = [];
  const essences: GeneratorCheck['essences'] = [];
  const count = { video: 0, audio: 0, anc: 0 };
  const ids = new Set<string>();
  for (const g of plan.generators) {
    if (ids.has(g.id)) reasons.push({ code: 'duplicate_generator', severity: 'block', field: g.id });
    ids.add(g.id);
    if (!g.essences.length) reasons.push({ code: 'empty_generator', severity: 'block', field: g.id });
    g.essences.forEach((e, index) => {
      const q: CapabilityRequest = { ...e, operation: 'generate', redundant: g.redundant === true };
      const media = q.media ?? (q.video ? 'video' : q.audio ? 'audio' : q.anc ? 'anc' : 'any');
      if (media === 'video' || media === 'audio' || media === 'anc') count[media]++;
      essences.push({ generator: g.id, index, media, result: evaluateCapability(q, profile, runtime, c) });
    });
  }
  const legs = plan.generators.filter((g) => g.redundant).length;
  const quota = [
    { key: 'generators', used: plan.generators.length, limit: lim.generators },
    { key: 'generator_video', used: count.video, limit: lim.generatorVideo },
    { key: 'generator_audio', used: count.audio, limit: lim.generatorAudio },
    { key: 'generator_anc', used: count.anc, limit: lim.generatorAnc },
    { key: 'generator_streams', used: count.video + count.audio + count.anc, limit: lim.generatorStreams },
  ];
  if (lim.generatorRedundantLegs !== null) quota.push({ key: 'generator_legs', used: legs, limit: lim.generatorRedundantLegs });
  for (const q of quota) if (q.used > q.limit) reasons.push({ code: q.limit === 0 ? 'option_missing' : 'quota_exceeded', severity: 'block', field: q.key, detail: `${q.used}/${q.limit}` });

  const docOk = (r: CapabilityResult) => r.documentary === 'admissible' || (plan.acceptUnconfirmed === true && r.documentary === 'to_confirm');
  const paramsBlocked = essences.some((e) => !docOk(e.result) || e.result.status === 'option_missing');
  const paramsOk = !paramsBlocked && !reasons.some((r) => r.severity === 'block') && plan.generators.length > 0;
  for (const e of essences) if (!docOk(e.result)) reasons.push({ code: 'essence_refused', severity: 'block', field: `${e.generator}#${e.index}`, detail: e.result.status });
  const emitOk = paramsOk && essences.every((e) => e.result.status === 'admissible' || (plan.acceptUnconfirmed === true && e.result.status === 'to_confirm')) && runtime.provenance === 'LIVE' && runtime.connected && runtime.fresh;
  const emit = plan.emit === true;
  if (emit && !emitOk) reasons.push({ code: 'emit_refused', severity: 'block' });
  const demand: Record<string, number> = {};
  for (const q of quota) demand[q.key] = q.used;
  return { paramsOk, emitOk, emit, essences, quota, reasons, demand };
}
