// evaluateCapability : statut documentaire (le catalogue), puis disponibilité effective (options,
// matériel, implémentation, provenance des données). Même logique que src/caps/evaluate.rs,
// vérifiée sur les mêmes fixtures (catalog/fixtures/evaluate.json).
import { catalog as defaultCatalog } from './catalog';
import { expandRates, frameRate, parseRate, ratEq, ratLe, type Rational } from './rational';
import type { Availability, CapabilityProfile, CapabilityRequest, CapabilityResult, Catalog, DocStatus, Evidence, Media, Proof, Reason, Rule, Runtime, Status } from './types';

const DOC_RANK: Record<DocStatus, number> = { admissible: 0, to_confirm: 1, out_of_profile: 2, undocumented: 3 };
const worse = (a: DocStatus, b: DocStatus): DocStatus => (DOC_RANK[a] >= DOC_RANK[b] ? a : b);

interface Outcome { doc: DocStatus; reasons: Reason[] }

function proofStatus(p: Proof, reasons: Reason[]): DocStatus {
  if (p === 'documented') return 'admissible';
  if (p === 'on_request') {
    reasons.push({ code: 'on_request', severity: 'block' });
    return 'out_of_profile';
  }
  reasons.push({ code: p, severity: 'warn' });
  return 'to_confirm';
}

function reqMedia(r: CapabilityRequest): Media | undefined {
  return r.media ?? (r.video ? 'video' : r.audio ? 'audio' : r.anc ? 'anc' : undefined);
}

/** Le code qui distingue le flux : codec vidéo, codec audio ou décodeur ANC. */
function codecKey(r: CapabilityRequest): string | undefined {
  return r.video ? (r.video.codec ?? 'uncompressed') : r.audio ? (r.audio.codec ?? 'PCM') : undefined;
}

function validTimeZone(tz: string): boolean {
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function checkRule(r: Rule, q: CapabilityRequest, c: Catalog, frame: Rational | null): Outcome {
  const reasons: Reason[] = [];
  let doc: DocStatus = 'admissible';
  const closed = (f: string) => (r.closed ?? []).includes(f as never);
  const miss = (code: string, field: string, explicit: boolean) => {
    reasons.push({ code, severity: 'block', field });
    doc = worse(doc, explicit ? 'out_of_profile' : 'undocumented');
  };
  if (q.redundant && ['detection', 'analysis', 'generate'].includes(r.operation) && !(r.redundancy ?? []).includes('2022-7')) miss('redundancy_not_listed', 'redundant', false);
  const agnostic = r.formatAgnostic === true;

  if (q.video && !agnostic) {
    const v = r.video;
    if (!v) miss('format_not_documented', 'video', false);
    else {
      const w = q.video.width, h = q.video.height;
      const codec = q.video.codec ?? 'uncompressed';
      if (v.codecs && !v.codecs.includes(codec)) miss('codec_not_listed', 'codec', closed('codec'));
      if (v.sampling && q.video.sampling !== undefined && !v.sampling.includes(q.video.sampling)) miss('sampling_not_listed', 'sampling', closed('sampling'));
      if (v.bitDepths && q.video.bitDepth !== undefined && !v.bitDepths.includes(q.video.bitDepth)) miss('bit_depth_not_listed', 'bitDepth', closed('bitDepth'));
      if (v.formats && frame) {
        const scanned = v.formats.filter((f) => f.scan === q.video!.scan && rasterMatches(c, f.raster, w, h));
        const ok = scanned.some((f) => expandRates(f.rates, c.rateSets).some((x) => ratEq(frameRate(x, f.unit, f.scan), frame)));
        if (!ok) miss(scanned.length ? 'rate_not_listed' : 'format_not_listed', 'format', closed('format'));
      }
      if (v.envelopes && frame) {
        const fits = v.envelopes.filter((e) => {
          const dims = (w <= e.maxWidth && h <= e.maxHeight) || (e.rotatable && w <= e.maxHeight && h <= e.maxWidth);
          return dims && (!e.maxRate || ratLe(frame, parseRate(e.maxRate, {})!));
        });
        if (!fits.length) miss('exceeds_envelope', 'format', true);
        else if (!fits.some((e) => e.proof === 'documented')) {
          const p = fits.some((e) => e.proof === 'to_confirm') ? 'to_confirm' : fits[0].proof;
          doc = worse(doc, proofStatus(p, reasons));
        }
      }
      if (v.maxPixelRate && frame && BigInt(w) * BigInt(h) * BigInt(frame.num) > BigInt(v.maxPixelRate) * BigInt(frame.den)) miss('exceeds_pixel_rate', 'format', true);
      if (v.transfers && q.video.transfer !== undefined && !v.transfers.includes(q.video.transfer)) miss('transfer_not_listed', 'transfer', false);
      if (r.operation === 'preview') {
        const col = c.colour[r.profile];
        if (col && q.video.primaries !== undefined && !col.primaries.includes(q.video.primaries)) miss('primaries_not_listed', 'primaries', false);
        if (col && q.video.transfer !== undefined && !v.transfers && !col.transfers.includes(q.video.transfer)) miss('transfer_not_listed', 'transfer', false);
      }
    }
  }

  if (q.audio && !agnostic) {
    const a = r.audio;
    if (!a) miss('format_not_documented', 'audio', false);
    else {
      const codec = q.audio.codec ?? 'PCM';
      if (a.codecs) {
        if (!a.codecs.includes(codec)) miss('codec_not_listed', 'codec', closed('codec'));
        if ((a.representation ?? 'pcm') !== (q.audio.representation ?? 'pcm')) miss('representation_mismatch', 'representation', false);
      } else if (a.layouts && q.audio.layout === undefined) miss('layout_missing', 'layout', false);
      if (a.bitDepths && q.audio.bitDepth !== undefined && !a.bitDepths.includes(q.audio.bitDepth)) miss('bit_depth_not_listed', 'bitDepth', closed('bitDepth'));
      if (a.sampleRates && q.audio.sampleRate !== undefined) {
        const sr = q.audio.sampleRate;
        if (a.sampleRates.includes(sr)) {
          if ((r.unconfirmed ?? []).includes('sampleRate')) {
            reasons.push({ code: 'field_to_confirm', severity: 'warn', field: 'sampleRate' });
            doc = worse(doc, 'to_confirm');
          }
        } else if ((a.nonStandardRates ?? []).includes(sr)) reasons.push({ code: 'non_standard_rate', severity: 'info', field: 'sampleRate' });
        else miss('sample_rate_not_listed', 'sampleRate', false);
      }
      if (a.channels && q.audio.channels !== undefined) {
        const n = q.audio.channels;
        if (n < a.channels.min || n > a.channels.max) miss('channels_out_of_range', 'channels', true);
        else if ((n - a.channels.min) % a.channels.step !== 0) miss('channel_step', 'channels', true);
        else {
          const lim = (a.channelsByRate ?? []).find((x) => x.sampleRate === q.audio!.sampleRate);
          if (lim && n > lim.max) miss('channels_out_of_range', 'channels', true);
        }
      }
      const layoutListed = !a.layouts || (q.audio.layout !== undefined && a.layouts.includes(q.audio.layout));
      if (a.layouts && q.audio.layout !== undefined && !layoutListed) miss('layout_not_listed', 'layout', false);
      if (a.signalledBy && layoutListed && !a.signalledBy.includes(q.audio.signalledBy as never)) miss('signalling_required', 'signalledBy', true);
      if (a.targets && (q.audio.target === undefined || !a.targets.includes(q.audio.target))) miss('target_not_listed', 'target', false);
      if (a.requireChannelStatus && q.audio.channelStatusValid !== true) miss('channel_status_invalid', 'channelStatusValid', closed('channelStatus'));
    }
  }

  if (q.anc && !agnostic) {
    const n = r.anc;
    if (!n) miss('format_not_documented', 'anc', false);
    else {
      if (!n.standards.includes(q.anc.standard)) miss('anc_standard_not_listed', 'standard', closed('ancStandard'));
      if (n.timecodeSources) {
        const src = q.anc.timecodeSource;
        if (src === undefined || !n.timecodeSources.includes(src)) miss('timecode_source_not_listed', 'timecodeSource', closed('timecodeSource'));
        else if (src === 'local' && (q.anc.timeZone === undefined || !validTimeZone(q.anc.timeZone))) miss('invalid_time_zone', 'timeZone', true);
      }
    }
  }

  if (doc === 'admissible' || doc === 'to_confirm') doc = worse(doc, proofStatus(r.proof, reasons));
  return { doc, reasons };
}

function rasterMatches(c: Catalog, id: string, w: number, h: number): boolean {
  const r = c.rasters.find((x) => x.id === id);
  return !!r && ((r.width === w && r.height === h) || r.alt.some(([aw, ah]) => aw === w && ah === h));
}

function implementedHas(rt: Runtime, op: string, transport: string, codec: string | undefined): boolean {
  return (rt.implemented ?? []).some((e) => e.operation === op && (!e.transports || e.transports.includes(transport)) && (!e.codecs || codec === undefined || e.codecs.includes(codec)));
}

function evidenceOf(r: Rule): Evidence {
  return { rule: r.id, profile: r.profile, doc: r.source.doc, ref: r.source.ref, proof: r.proof };
}

export function evaluateCapability(q: CapabilityRequest, profile: CapabilityProfile, runtime: Runtime, c: Catalog = defaultCatalog): CapabilityResult {
  if (!c.profiles.some((p) => p.id === profile.document)) throw new Error(`unknown profile ${profile.document}`);
  const reasons: Reason[] = [];
  const evidence: Evidence[] = [];
  let doc: DocStatus = 'undocumented';
  let gate: { option?: string; requires?: string[]; dependsOn?: string[]; codec?: string } | null = null;

  // La requête elle-même.
  let frame: Rational | null = null;
  let invalid = false;
  if (q.operation !== 'mix' && !c.transports.some((t) => t.id === q.transport)) {
    reasons.push({ code: 'unknown_transport', severity: 'block', field: 'transport' });
    invalid = true;
  }
  if (q.video) {
    const r = parseRate(q.video.rate, c.rateSets);
    if (!Number.isSafeInteger(q.video.width) || !Number.isSafeInteger(q.video.height) || q.video.width <= 0 || q.video.height <= 0) {
      reasons.push({ code: 'invalid_dimensions', severity: 'block', field: 'video' });
      invalid = true;
    } else if (!r) {
      reasons.push({ code: 'invalid_rate', severity: 'block', field: 'rate' });
      invalid = true;
    } else frame = frameRate(r, q.video.rateUnit, q.video.scan);
  }

  if (invalid) {
    // Rien d'autre : la requête ne décrit pas un flux.
  } else if (q.operation === 'mix') {
    const m = q.mix && c.audioMix.find((x) => x.from === q.mix!.from && x.to === q.mix!.to);
    const s = m?.sources[profile.document];
    if (!m || !s) reasons.push({ code: 'mix_not_listed', severity: 'block', field: 'mix' });
    else {
      doc = proofStatus(s.proof, reasons);
      evidence.push({ rule: `mix:${m.from}>${m.to}`, profile: profile.document, doc: s.doc, ref: s.ref, proof: s.proof });
      gate = {};
    }
  } else if (q.operation === 'decode' && q.anc) {
    const found = c.ancDecoders.filter((d) => d.standards.includes(q.anc!.standard));
    if (!found.length) reasons.push({ code: 'no_decoder', severity: 'block', field: 'standard' });
    let best: { doc: DocStatus; reasons: Reason[]; ev: Evidence; id: string } | null = null;
    for (const d of found) {
      const p = d.profiles[profile.document];
      const rs: Reason[] = [];
      let st: DocStatus;
      if (!p) {
        rs.push({ code: 'not_in_profile', severity: 'block' });
        st = 'undocumented';
      } else if (!p.transports.includes(q.transport)) {
        rs.push({ code: 'transport_not_listed', severity: 'block', field: 'transport' });
        st = 'undocumented';
      } else if (d.scope === 'sd' && q.anc.sd === false) {
        rs.push({ code: 'scope_sd_only', severity: 'block' });
        st = 'out_of_profile';
      } else if (d.scope === 'hd' && q.anc.sd === true) {
        rs.push({ code: 'scope_hd_only', severity: 'block' });
        st = 'out_of_profile';
      } else st = proofStatus(p.proof, rs);
      const ev: Evidence = { rule: `anc:${d.id}`, profile: profile.document, doc: p?.doc ?? 'CONTRACT', ref: p?.ref ?? '', proof: p?.proof ?? 'to_confirm' };
      if (!best || DOC_RANK[st] < DOC_RANK[best.doc]) best = { doc: st, reasons: rs, ev, id: d.id };
    }
    if (best) {
      doc = best.doc;
      reasons.push(...best.reasons);
      if (best.ev.ref) evidence.push(best.ev);
      gate = { codec: `anc:${best.id}` };
    }
  } else {
    const media = reqMedia(q);
    const candidates = c.rules.filter((r) => r.profile === profile.document && r.operation === q.operation && r.transports.includes(q.transport) && (r.media === 'any' || media === undefined || r.media === media));
    if (!candidates.length) reasons.push({ code: 'no_rule', severity: 'block' });
    else {
      const outcomes = candidates.map((r) => ({ r, o: checkRule(r, q, c, frame) }));
      const bestRank = Math.min(...outcomes.map((x) => DOC_RANK[x.o.doc]));
      const best = outcomes.filter((x) => DOC_RANK[x.o.doc] === bestRank);
      doc = best[0].o.doc;
      const seen = new Set<string>();
      for (const x of best) {
        evidence.push(evidenceOf(x.r));
        for (const rs of x.o.reasons) {
          const k = `${rs.code}|${rs.field ?? ''}`;
          if (!seen.has(k)) {
            reasons.push(rs);
            seen.add(k);
          }
        }
      }
      const r = best[0].r;
      gate = { option: r.option, requires: r.requires, dependsOn: r.dependsOn, codec: codecKey(q) };
    }
  }

  // Disponibilité effective : options, matériel, implémentation.
  let status: Status = doc;
  if ((doc === 'admissible' || doc === 'to_confirm') && gate) {
    const blocks: Status[] = [];
    if (gate.option) {
      if (!profile.options.includes(gate.option)) {
        reasons.push({ code: 'option_missing', severity: 'block', detail: gate.option });
        blocks.push('option_missing');
      } else if (runtime.provenance === 'LIVE' && runtime.options && !runtime.options.includes(gate.option)) {
        reasons.push({ code: 'option_not_declared', severity: 'block', detail: gate.option });
        blocks.push('option_missing');
      }
    }
    if (gate.requires?.length) {
      if (!runtime.features) reasons.push({ code: 'hardware_not_declared', severity: 'info' });
      else for (const f of gate.requires) if (!runtime.features.includes(f)) {
        reasons.push({ code: 'hardware_missing', severity: 'block', detail: f });
        blocks.push('hardware_missing');
      }
    }
    if (!runtime.implemented) reasons.push({ code: 'implementation_not_declared', severity: 'info' });
    else {
      if (!implementedHas(runtime, q.operation, q.transport, gate.codec)) {
        reasons.push({ code: 'not_implemented', severity: 'block', detail: q.operation });
        blocks.push('not_implemented');
      }
      for (const d of gate.dependsOn ?? []) if (!implementedHas(runtime, d, q.transport, gate.codec)) {
        reasons.push({ code: 'dependency_not_implemented', severity: 'block', detail: d });
        blocks.push('not_implemented');
      }
    }
    for (const s of ['option_missing', 'hardware_missing', 'not_implemented'] as Status[]) if (blocks.includes(s)) {
      status = s;
      break;
    }
  }

  // Provenance : aucun succès LIVE sans backend connecté et frais.
  let availability: Availability;
  if (runtime.provenance === 'LIVE') {
    if (!runtime.connected) reasons.push({ code: 'backend_disconnected', severity: 'warn' });
    else if (!runtime.fresh) reasons.push({ code: 'stale', severity: 'warn' });
  } else reasons.push({ code: runtime.provenance === 'DEMO' ? 'provenance_demo' : runtime.provenance === 'REPLAY' ? 'provenance_replay' : 'no_source', severity: 'info' });
  if (status !== 'admissible') availability = 'unavailable';
  else if (runtime.provenance === 'LIVE') availability = !runtime.connected ? 'offline' : !runtime.fresh ? 'stale' : 'live';
  else availability = runtime.provenance === 'DEMO' ? 'demo' : runtime.provenance === 'REPLAY' ? 'replay' : 'offline';

  const observable = c.rules.some((r) => r.profile === profile.document && r.operation === 'detection' && r.transports.includes(q.transport));
  const observeOnly = status === 'undocumented' && !invalid && q.operation !== 'generate' && q.operation !== 'detection' && q.operation !== 'mix' && observable;
  if (observeOnly) reasons.push({ code: 'observe_only', severity: 'info' });

  return { status, documentary: doc, availability, live: availability === 'live', observeOnly, reasons, evidence };
}
