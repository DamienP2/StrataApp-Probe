// L'API de capacités du serveur (src/caps/api.rs) : GET /api/caps, POST /api/caps/evaluate,
// /api/caps/budget, /api/caps/generator/validate, /api/caps/reservations.
import type { BudgetInput, BudgetResult } from './budget';
import type { GeneratorCheck, GeneratorPlan } from './generator';
import type { CapabilityProfile, CapabilityRequest, CapabilityResult, Runtime } from './types';
import type { Limits } from './catalog';

export interface CapsSnapshot {
  catalogVersion: string;
  active: CapabilityProfile;
  limits: Limits;
  /** Ce que déclare le serveur (provenance LIVE). */
  runtime: Runtime;
  /** Horloge du serveur au moment de la réponse (ms depuis l'époque Unix). */
  generatedAtMs: number;
  reservations: Record<string, { used: number; capacity: number }>;
}

/** Fraîcheur : au-delà de maxAgeMs depuis la dernière réponse, plus rien n'est « live ». */
export function runtimeFromSnapshot(s: CapsSnapshot | null, receivedAtMs: number, nowMs: number, maxAgeMs = 10_000): Runtime {
  if (!s) return { provenance: 'LIVE', connected: false, fresh: false };
  return { ...s.runtime, provenance: 'LIVE', connected: true, fresh: nowMs - receivedAtMs <= maxAgeMs };
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, { method, headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok && r.status !== 422) throw new Error(text || `${r.status}`);
  return JSON.parse(text) as T;
}

export const fetchCaps = () => call<CapsSnapshot>('GET', '/api/caps');
export const evaluateRemote = (request: CapabilityRequest, profile?: CapabilityProfile) => call<CapabilityResult>('POST', '/api/caps/evaluate', { request, profile });
export const budgetRemote = (input: BudgetInput, profile?: CapabilityProfile) => call<BudgetResult>('POST', '/api/caps/budget', { ...input, profile });
export const validateGeneratorRemote = (plan: GeneratorPlan, profile?: CapabilityProfile) => call<GeneratorCheck>('POST', '/api/caps/generator/validate', { ...plan, profile });
