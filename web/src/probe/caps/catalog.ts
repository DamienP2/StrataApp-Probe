// Le catalogue de capacités : la même source que le serveur (catalog/vb440.catalog.json),
// validée par son schéma et par des contrôles de cohérence au chargement.
import raw from '../../../../catalog/vb440.catalog.json';
import schema from '../../../../catalog/vb440.catalog.schema.json';
import { validateSchema } from './schema';
import { expandRates, parseRate } from './rational';
import type { CapabilityProfile, Catalog, GrantKey, ProfileId } from './types';

/** Contrôles que le schéma ne peut pas exprimer : identifiants uniques, renvois résolus. */
export function checkCatalog(c: Catalog): string[] {
  const errors: string[] = [];
  const profiles = new Set(c.profiles.map((p) => p.id));
  const options = new Set(c.options.map((o) => o.id));
  const transports = new Set(c.transports.map((t) => t.id));
  const rasters = new Set(c.rasters.map((r) => r.id));
  const dup = (what: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) errors.push(`duplicate ${what} ${id}`);
      seen.add(id);
    }
  };
  dup('profile', c.profiles.map((p) => p.id));
  dup('option', c.options.map((o) => o.id));
  dup('rule', c.rules.map((r) => r.id));
  dup('anc decoder', c.ancDecoders.map((d) => d.id));
  if (c.profiles.filter((p) => p.default).length !== 1) errors.push('exactly one default profile');
  if (c.options.filter((o) => o.base).length !== 1) errors.push('exactly one base option');
  for (const k of Object.keys(c.documents)) if (!['TECH_SPECS', 'FW_6_5_1_8_2', 'CONTRACT', 'STANDARD'].includes(k)) errors.push(`unknown document ${k}`);
  for (const set of Object.values(c.rateSets)) for (const e of set) if (!parseRate(e.rate, {})) errors.push(`bad rate ${e.rate}`);
  for (const r of c.rules) {
    if (!profiles.has(r.profile)) errors.push(`${r.id}: unknown profile`);
    if (r.option && !options.has(r.option)) errors.push(`${r.id}: unknown option ${r.option}`);
    for (const t of r.transports) if (!transports.has(t)) errors.push(`${r.id}: unknown transport ${t}`);
    for (const f of r.video?.formats ?? []) {
      if (!rasters.has(f.raster)) errors.push(`${r.id}: unknown raster ${f.raster}`);
      try {
        expandRates(f.rates, c.rateSets);
      } catch {
        errors.push(`${r.id}: bad rates ${f.rates.join(',')}`);
      }
    }
    for (const e of r.video?.envelopes ?? []) if (e.maxRate && !parseRate(e.maxRate, {})) errors.push(`${r.id}: bad maxRate`);
    for (const l of r.audio?.layouts ?? []) if (!/^[0-9.]+$/.test(l) && !c.layouts[l]) errors.push(`${r.id}: unknown layout ${l}`);
    const prefix = r.profile === 'TECH_SPECS' ? 'TS.' : 'FW.';
    if (!r.id.startsWith(prefix)) errors.push(`${r.id}: id must start with ${prefix}`);
  }
  for (const m of c.audioMix) {
    if (!c.layouts[m.from] || !c.layouts[m.to]) errors.push(`mix ${m.from}->${m.to}: unknown layout`);
    const kinds = [m.matrix ? 1 : 0, m.passthrough ? 1 : 0, m.via ? 1 : 0].reduce((a, b) => a + b, 0);
    if (kinds !== 1) errors.push(`mix ${m.from}->${m.to}: exactly one of matrix, passthrough, via`);
    if (m.passthrough && m.from !== m.to) errors.push(`mix ${m.from}->${m.to}: passthrough needs the same layout`);
    for (const [out, ins] of Object.entries(m.matrix ?? {})) {
      if (!c.layouts[m.to]?.includes(out)) errors.push(`mix ${m.from}->${m.to}: unknown output ${out}`);
      for (const i of Object.keys(ins)) if (!c.layouts[m.from]?.includes(i)) errors.push(`mix ${m.from}->${m.to}: unknown input ${i}`);
    }
    for (const p of Object.keys(m.sources)) if (!profiles.has(p as ProfileId)) errors.push(`mix ${m.from}->${m.to}: unknown profile ${p}`);
  }
  for (const d of c.ancDecoders) for (const [p, x] of Object.entries(d.profiles)) {
    if (!profiles.has(p as ProfileId)) errors.push(`anc ${d.id}: unknown profile ${p}`);
    for (const t of x?.transports ?? []) if (!transports.has(t)) errors.push(`anc ${d.id}: unknown transport ${t}`);
  }
  return errors;
}

export function loadCatalog(value: unknown): Catalog {
  const errors = validateSchema(schema as Record<string, unknown>, value);
  if (errors.length) throw new Error(`catalog does not match its schema: ${errors.slice(0, 5).join('; ')}`);
  const c = value as Catalog;
  const more = checkCatalog(c);
  if (more.length) throw new Error(`catalog is inconsistent: ${more.slice(0, 5).join('; ')}`);
  return c;
}

export const catalog: Catalog = loadCatalog(raw);

export function defaultProfile(c: Catalog = catalog): CapabilityProfile {
  return { document: c.profiles.find((p) => p.default)!.id, options: [] };
}

export type Limits = Record<GrantKey, number> & { linkSpeedsGbps: number[]; dataInterfaces: number; jpegxsRedundantPairCountsAs: number; generatorRedundantLegs: number | null; generatorAudioSenders: number | null };

/** Options effectives : la base, plus celles du profil connues du catalogue (et déclarées par le backend LIVE si fourni). */
export function effectiveOptions(profile: CapabilityProfile, declared?: string[], c: Catalog = catalog): string[] {
  const base = c.options.find((o) => o.base)!.id;
  const out = [base];
  for (const o of c.options) if (!o.base && profile.options.includes(o.id) && (!declared || declared.includes(o.id))) out.push(o.id);
  return out;
}

/** Les limites d'un profil : le maximum de ce qu'accordent la base et les options actives. */
export function limitsOf(profile: CapabilityProfile, declared?: string[], c: Catalog = catalog): Limits {
  const opts = effectiveOptions(profile, declared, c);
  const keys: GrantKey[] = ['pathAnalysisGbps', 'totalAnalysisGbps', 'ivUsers', 'jpegxsFlows', 'generators', 'generatorVideo', 'generatorAudio', 'generatorAnc', 'generatorStreams'];
  const g = Object.fromEntries(keys.map((k) => [k, 0])) as Record<GrantKey, number>;
  for (const o of c.options) {
    if (!opts.includes(o.id)) continue;
    for (const k of keys) {
      let v = o.grants[k];
      if (v === undefined) continue;
      if (o.configurable?.key === k && profile.ivUsers !== undefined) v = Math.min(o.configurable.max, Math.max(o.configurable.min, profile.ivUsers));
      g[k] = Math.max(g[k], v);
    }
  }
  const p = c.profiles.find((x) => x.id === profile.document)!;
  return {
    ...g,
    linkSpeedsGbps: p.limits.linkSpeedsGbps,
    dataInterfaces: p.limits.dataInterfaces,
    jpegxsRedundantPairCountsAs: p.limits.jpegxsRedundantPairCountsAs,
    generatorRedundantLegs: p.limits.generatorRedundantLegs ?? null,
    generatorAudioSenders: p.limits.generatorAudioSenders ?? null,
  };
}
