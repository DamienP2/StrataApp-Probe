// Tests de limites du catalogue (§7 scénarios 1 à 6 et 8, côté logique). Les fixtures de
// catalog/fixtures/ sont les mêmes que celles des tests Rust (src/caps) : les deux
// implémentations doivent donner les mêmes résultats.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import evalFx from '../../../../catalog/fixtures/evaluate.json';
import budgetFx from '../../../../catalog/fixtures/budget.json';
import resFx from '../../../../catalog/fixtures/reservations.json';
import mixFx from '../../../../catalog/fixtures/mix.json';
import ratesFx from '../../../../catalog/fixtures/rates.json';
import ancFx from '../../../../catalog/fixtures/anc.json';
import genFx from '../../../../catalog/fixtures/generator.json';
import schema from '../../../../catalog/vb440.catalog.schema.json';
import raw from '../../../../catalog/vb440.catalog.json';
import {
  capacitiesOf, catalog, checkBudget, checkCatalog, decodeAnc, evaluateCapability, frameTimeNs, limitsOf, loadCatalog, mixBlock, mixMatrix,
  parseFormatLabel, parseRate, ratStr, rtpTimestamp, ReservationPool, validateGenerator,
  type AncInput, type BudgetInput, type CapabilityProfile, type CapabilityRequest, type Catalog, type GeneratorPlan, type ProfileId, type Runtime,
} from './index';
import { validateSchema } from './schema';

const profiles = evalFx.profiles as Record<string, CapabilityProfile>;
const runtimes = evalFx.runtimes as Record<string, Runtime>;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

describe('catalogue', () => {
  it('respecte son schéma et ses renvois', () => {
    expect(validateSchema(schema as Record<string, unknown>, raw)).toEqual([]);
    expect(checkCatalog(catalog)).toEqual([]);
  });
  it('refuse un catalogue altéré', () => {
    const bad = clone(raw) as Record<string, unknown>;
    (bad.rules as Record<string, unknown>[])[0].proof = 'maybe';
    expect(() => loadCatalog(bad)).toThrow(/schema/);
    const extra = clone(raw) as Record<string, unknown>;
    (extra.rules as Record<string, unknown>[])[0].colour = 'x';
    expect(() => loadCatalog(extra)).toThrow(/schema/);
    const dangling = clone(raw) as unknown as Catalog;
    dangling.rules[0].transports = ['ST2110-99'];
    expect(() => loadCatalog(dangling)).toThrow(/inconsistent/);
    const dup = clone(raw) as unknown as Catalog;
    dup.rules[1].id = dup.rules[0].id;
    expect(checkCatalog(dup)).toContain(`duplicate rule ${dup.rules[0].id}`);
  });
  it('garde les deux profils séparés', () => {
    expect(catalog.profiles.map((p) => p.id)).toEqual(['TECH_SPECS', 'FW_6_5_1_8_2']);
    expect(catalog.documents.FW_6_5_1_8_2.version).toBe('6.5.1-8-2');
    expect(catalog.documents.FW_6_5_1_8_2.date).toBe('2026-12-17');
    expect(catalog.documents.TECH_SPECS.date).toBe('2026-12-20');
    for (const r of catalog.rules) expect(r.id.startsWith(r.profile === 'TECH_SPECS' ? 'TS.' : 'FW.')).toBe(true);
  });
  it('sépare les opérations', () => {
    const ops = new Set(catalog.rules.map((r) => r.operation));
    for (const op of ['detection', 'analysis', 'decode', 'preview', 'listen', 'audio_measure', 'render', 'generate']) expect(ops.has(op as never)).toBe(true);
    expect(catalog.audioMix.length).toBeGreaterThan(0);
  });
  it('dérive les limites des options (§2)', () => {
    const base = limitsOf({ document: 'TECH_SPECS', options: [] });
    expect([base.pathAnalysisGbps, base.totalAnalysisGbps, base.ivUsers, base.jpegxsFlows, base.generators]).toEqual([40, 80, 2, 0, 0]);
    const full = limitsOf({ document: 'TECH_SPECS', options: ['40GBPS-OPT', 'IV-OPT', 'JPEGXS-OPT', 'GEN5-OPT'] });
    expect([full.pathAnalysisGbps, full.totalAnalysisGbps, full.ivUsers, full.jpegxsFlows, full.generators, full.generatorStreams]).toEqual([60, 120, 8, 8, 5, 15]);
    expect(limitsOf({ document: 'TECH_SPECS', options: ['IV-OPT'], ivUsers: 12 }).ivUsers).toBe(8);
    expect(limitsOf({ document: 'TECH_SPECS', options: ['IV-OPT'], ivUsers: 1 }).ivUsers).toBe(3);
    expect(base.linkSpeedsGbps).toEqual([10, 25, 40, 50, 100, 200]);
    expect(limitsOf({ document: 'FW_6_5_1_8_2', options: [] }).linkSpeedsGbps).not.toContain(200);
  });
});

describe('evaluateCapability (catalog/fixtures/evaluate.json)', () => {
  const update = process.env.CAPS_UPDATE_FIXTURES === '1';
  const fx = clone(evalFx) as { cases: { name: string; profile: string; runtime: string; request: CapabilityRequest; expect: Record<string, unknown> }[] };
  for (const c of fx.cases) {
    it(c.name, () => {
      const r = evaluateCapability(c.request, profiles[c.profile], runtimes[c.runtime]);
      const codes = r.reasons.map((x) => x.code).sort();
      const rules = r.evidence.map((e) => e.rule);
      if (update) {
        c.expect.reasons = codes;
        c.expect.evidence = rules;
      }
      expect({ status: r.status, documentary: r.documentary, availability: r.availability, observeOnly: r.observeOnly }).toEqual({
        status: c.expect.status, documentary: c.expect.documentary, availability: c.expect.availability, observeOnly: c.expect.observeOnly,
      });
      expect(r.live).toBe(r.availability === 'live');
      if (r.live) expect(runtimes[c.runtime].provenance).toBe('LIVE');
      if (c.expect.reasons) expect(codes).toEqual(c.expect.reasons);
      if (c.expect.evidence) expect(rules).toEqual(c.expect.evidence);
    });
  }
  if (update) {
    it('écrit les attendus', () => {
      const path = fileURLToPath(new URL('../../../../catalog/fixtures/evaluate.json', import.meta.url));
      const doc = JSON.parse(readFileSync(path, 'utf8'));
      doc.cases = fx.cases;
      writeFileSync(path, JSON.stringify(doc, null, 2) + '\n');
    });
  }
  it('aucun succès LIVE depuis la DEMO, quel que soit le cas', () => {
    for (const c of fx.cases) for (const rt of ['demo', 'replay'] as const) expect(evaluateCapability(c.request, profiles[c.profile], runtimes[rt]).live).toBe(false);
  });
});

describe('budgets (§2, scénario 1)', () => {
  for (const c of budgetFx.cases) {
    it(c.name, () => {
      const r = checkBudget(c.input as BudgetInput, c.profile as CapabilityProfile, (c as { declared?: string[] }).declared);
      const e = c.expect as Record<string, unknown>;
      expect(r.status).toBe(e.status);
      expect(r.paths.map((p) => p.status)).toEqual(e.paths);
      expect(r.paths.map((p) => p.budgetGbps)).toEqual(e.budgets);
      expect(r.paths.map((p) => p.plannedGbps)).toEqual(e.planned);
      if (e.incomplete) expect(r.paths.map((p) => p.incomplete)).toEqual(e.incomplete);
      if (e.jpegxs) expect(r.jpegxs).toEqual(e.jpegxs);
      const t = e.total as Record<string, unknown>;
      expect({ budgetGbps: r.total.budgetGbps, plannedGbps: r.total.plannedGbps, usefulGbps: r.total.usefulGbps, status: r.total.status }).toEqual({
        budgetGbps: t.budgetGbps, plannedGbps: t.plannedGbps, usefulGbps: t.usefulGbps, status: t.status,
      });
      if ('observedGbps' in t) expect(r.total.observedGbps).toBe(t.observedGbps);
      expect(r.reasons.map((x) => x.code).sort()).toEqual(e.reasons);
    });
  }
});

describe('réservations (§2, scénario 2)', () => {
  for (const c of resFx.cases) {
    it(c.name, () => {
      const pool = new ReservationPool(capacitiesOf(limitsOf(c.profile as CapabilityProfile), c.interfaces));
      for (const s of c.steps as Record<string, unknown>[]) {
        if (s.op === 'reserve') {
          const r = pool.reserve(s.id as string, s.demand as Record<string, number>);
          expect(r.ok).toBe(s.ok);
          if (!r.ok) {
            expect(r.code).toBe(s.code);
            expect(r.errors.map((x) => x.key)).toEqual(s.keys);
          }
        } else if (s.op === 'release') expect(pool.release(s.id as string)).toBe(s.released);
        else expect(pool.usage()[s.key as string]).toEqual({ used: s.used, capacity: s.capacity });
      }
    });
  }
  it('signale les dépassements quand le profil se réduit', () => {
    const pool = new ReservationPool(capacitiesOf(limitsOf({ document: 'TECH_SPECS', options: ['IV-OPT'] })));
    expect(pool.reserve('a', { iv_users: 6 }).ok).toBe(true);
    expect(pool.setCapacities(capacitiesOf(limitsOf({ document: 'TECH_SPECS', options: [] })))).toEqual(['iv_users']);
    expect(pool.reserve('b', { iv_users: 1 }).ok).toBe(false);
    expect(pool.release('a')).toBe(true);
    expect(pool.reserve('b', { iv_users: 1 }).ok).toBe(true);
  });
});

describe('générateur (§4, scénario 2)', () => {
  for (const c of genFx.cases) {
    it(c.name, () => {
      const r = validateGenerator(c.plan as GeneratorPlan, profiles[c.profile], runtimes[c.runtime]);
      expect({ paramsOk: r.paramsOk, emitOk: r.emitOk, emit: r.emit }).toEqual({ paramsOk: c.expect.paramsOk, emitOk: c.expect.emitOk, emit: c.expect.emit });
      expect(r.reasons.map((x) => x.code).sort()).toEqual(c.expect.reasons);
      for (const [k, v] of Object.entries(c.expect.quota)) expect(r.quota.find((q) => q.key === k)?.used).toBe(v);
    });
  }
});

describe('mixage navigateur (§5, scénario 6)', () => {
  for (const m of mixFx.matrices) {
    it(`${m.from} → ${m.to} : une impulsion par entrée`, () => {
      const mx = mixMatrix(m.from, m.to)!;
      expect(mx.m).toEqual(m.m);
      mx.inputs.forEach((_, k) => {
        const input = mx.inputs.map((__, j) => Float32Array.from([0, j === k ? 1 : 0, 0]));
        const out = mixBlock(input, m.from, m.to);
        out.forEach((ch, o) => expect(Array.from(ch)).toEqual([0, m.m[o][k], 0]));
      });
    });
  }
  for (const [from, to] of mixFx.absent) it(`${from} → ${to} absent`, () => expect(mixMatrix(from, to)).toBeNull());
  for (const s of mixFx.scenario6) {
    it(s.name, () => {
      const mx = mixMatrix(s.from, s.to)!;
      const input = mx.inputs.map((n) => Float32Array.from([n === s.impulse ? 1 : 0]));
      const out = mixBlock(input, s.from, s.to);
      expect(Object.fromEntries(mx.outputs.map((n, i) => [n, out[i][0]]))).toEqual(s.out);
    });
  }
  it('calcule toutes les sorties depuis les entrées d’origine', () => {
    const input = [[1], [2], [4], [8], [16], [32]].map((x) => Float32Array.from(x));
    const out = mixBlock(input, '5.1', 'quad');
    expect(out.map((c) => c[0])).toEqual([1 + 2, 2 + 2, 16, 32]);
    expect(Array.from(input[0])).toEqual([1]);
  });
});

describe('cadences exactes (§4, scénario 5)', () => {
  for (const l of ratesFx.labels) {
    it(l.label, () => {
      const p = parseFormatLabel(l.label, catalog.rateSets);
      if ((l as { invalid?: boolean }).invalid) return expect(p).toBeNull();
      expect(p && { height: p.height, scan: p.scan, frame: ratStr(p.frame), field: ratStr(p.field) }).toEqual({ height: l.height, scan: l.scan, frame: l.frame, field: l.field });
    });
  }
  for (const r of ratesFx.rates) it(`taux ${r.text}`, () => {
    const p = parseRate(r.text, catalog.rateSets);
    expect(p ? ratStr(p) : null).toBe(r.rate);
  });
  for (const t of ratesFx.times) it(`instant ${t.n} à ${t.rate}`, () => {
    const r = parseRate(t.rate, {})!;
    expect(frameTimeNs(BigInt(t.n), r).toString()).toBe(t.ns);
    expect(rtpTimestamp(BigInt(t.n), r).toString()).toBe(t.rtp90k);
  });
  it('aucune dérive sur une longue séquence synthétique', () => {
    const r = parseRate('60000/1001', {})!;
    const N = 10_000_000n;
    let acc = 0n;
    let float = 0;
    let prev = 0n;
    let odd = 0;
    for (let n = 1n; n <= N; n++) {
      const t = frameTimeNs(n, r);
      const step = t - prev;
      if (step !== 16683333n && step !== 16683334n) odd++;
      acc += step;
      prev = t;
      float += 1001 / 60000;
    }
    expect(odd).toBe(0);
    expect(acc).toBe(frameTimeNs(N, r));
    expect(acc).toBe(166833333333333n);
    // Un pas flottant cumulé dérive : c'est ce que le calcul exact évite.
    expect(Math.abs(float * 1e9 - Number(acc))).toBeGreaterThan(1);
    // RTP 90 kHz : 1501 / 1502 en alternance, 3003 toutes les deux images.
    expect(rtpTimestamp(2n * 1_000_000n, r) - rtpTimestamp(0n, r)).toBe(3003n * 1_000_000n);
  }, 60_000);
});

describe('registre ANC (§6)', () => {
  for (const c of ancFx.cases) {
    it(c.name, () => {
      const i = c.input as Record<string, unknown>;
      const data = typeof i.text === 'string' ? Array.from(new TextEncoder().encode(i.text)) : (i.data as number[]);
      const input = { ...i, data, timestampNs: (c as { timestampNs?: string }).timestampNs ?? ancFx.timestampNs } as AncInput;
      const r = decodeAnc(input, c.profile as ProfileId);
      expect({ decoder: r.decoder, family: r.family, result: r.result, diagnostic: r.diagnostic, decoded: r.decoded }).toEqual(c.expect);
      expect(r.timestampNs).toBe(input.timestampNs);
      expect(r.raw.did).toBe(input.did ?? null);
      expect(r.raw.length).toBe(data.length);
    });
  }
  it('chaque famille a un exemple valide, tronqué et inconnu', () => {
    const fams = new Map<string, Set<string>>();
    for (const c of ancFx.cases) {
      const fam = c.expect.family ?? null;
      if (fam) fams.set(fam, (fams.get(fam) ?? new Set()).add(c.expect.result));
    }
    for (const d of catalog.ancDecoders) {
      if (d.family === 'sr_live') continue; // DID/SDID non publiés : point ouvert (docs/ecarts.md)
      const s = fams.get(d.family);
      expect(s?.has('ok'), d.family).toBe(true);
      expect(s?.has('truncated'), d.family).toBe(true);
    }
    expect(ancFx.cases.filter((c) => c.expect.result === 'unknown').length).toBeGreaterThanOrEqual(10);
  });
});
