// Governed infrastructure wedge. Local only: no network, no secrets, no cloud.
// Every mutation is a spell cast: sigil capability + expiry + cumulative cap,
// recorded in a hash-chained receipt ledger. Refusals are recorded too.
import { createHash } from 'node:crypto';
import vm from 'node:vm';

export const sha256 = (v) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
const now = () => Date.now();

export class Governor {
  constructor() { this.receipts = []; this.spent = new Map(); }
  cast({ sigil, intent, costCents = 0, payload = {}, apply }) {
    const refuse = (code) => { const r = this.#record({ intent, sigilId: sigil?.id ?? null, status: 'refused', code, payloadHash: sha256(payload) }); return { ok: false, code, receipt: r }; };
    if (!sigil || !Array.isArray(sigil.capabilities)) return refuse('no_earned_sigil');
    if (sigil.revoked) return refuse('sigil_revoked');
    if (sigil.expiresAt && sigil.expiresAt <= now()) return refuse('sigil_expired');
    if (!sigil.capabilities.includes(intent)) return refuse('capability_not_earned');
    const spent = this.spent.get(sigil.id) ?? 0;
    if (sigil.cumulativeCapCents != null && spent + costCents > sigil.cumulativeCapCents) return refuse('cumulative_limit');
    let result;
    try { result = apply ? apply() : undefined; } catch (e) { return refuse('apply_failed:' + (e.code ?? e.message)); }
    if (result && result.refuse) return refuse(result.refuse);
    this.spent.set(sigil.id, spent + costCents);
    const receipt = this.#record({ intent, sigilId: sigil.id, status: 'committed', costCents, payloadHash: sha256(payload) });
    return { ok: true, result, receipt };
  }
  #record(entry) {
    const prev = this.receipts.length ? this.receipts[this.receipts.length - 1].hash : 'genesis';
    const body = { seq: this.receipts.length, at: now(), prev, ...entry };
    const receipt = { ...body, hash: sha256(body) };
    this.receipts.push(receipt); return receipt;
  }
  verifyChain() {
    let prev = 'genesis';
    for (const r of this.receipts) { const { hash, ...body } = r; if (r.prev !== prev || sha256(body) !== hash) return false; prev = hash; }
    return true;
  }
}

// --- 1. Self-maintaining API contracts: local source scan + schema diff ---
// Source never leaves the machine; scan is AST-shaped (call/property extraction).
export function scanLocalUsage(source) {
  const endpoints = [...source.matchAll(/fetch\(\s*['"`]([^'"`]+)['"`]/g)].map(m => m[1]);
  const fields = [...source.matchAll(/\b(?:data|res|response|body|json)\.([A-Za-z_$][\w$]*)/g)].map(m => m[1]);
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]);
  return { endpoints: [...new Set(endpoints)], fields: [...new Set(fields)], imports: [...new Set(imports)], sourceHash: sha256(source) };
}
export function diffSchema(oldS, newS) {
  const changes = [];
  for (const [path, oldOp] of Object.entries(oldS.paths ?? {})) {
    const newOp = newS.paths?.[path];
    if (!newOp) { changes.push({ kind: 'endpoint_removed', path, breaking: true }); continue; }
    for (const [field, type] of Object.entries(oldOp.response ?? {})) {
      const nt = newOp.response?.[field];
      if (nt === undefined) changes.push({ kind: 'field_removed', path, field, breaking: true, replacement: newOp.renames?.[field] ?? null });
      else if (nt !== type) changes.push({ kind: 'field_type_changed', path, field, from: type, to: nt, breaking: true, ambiguous: !(oldOp.coercions?.[field]) });
    }
    for (const field of Object.keys(newOp.response ?? {})) if (!(field in (oldOp.response ?? {}))) changes.push({ kind: 'field_added', path, field, breaking: false });
  }
  for (const path of Object.keys(newS.paths ?? {})) if (!(path in (oldS.paths ?? {}))) changes.push({ kind: 'endpoint_added', path, breaking: false });
  return changes;
}
export function migrationPack(governor, sigil, { source, oldSchema, newSchema }) {
  return governor.cast({ sigil, intent: 'api.migrate', payload: { old: sha256(oldSchema), next: sha256(newSchema) }, apply: () => {
    const usage = scanLocalUsage(source);
    const changes = diffSchema(oldSchema, newSchema);
    const relevant = changes.filter(c => !c.field || usage.fields.includes(c.field) || c.kind.startsWith('endpoint'));
    const ambiguous = relevant.filter(c => c.ambiguous || (c.kind === 'field_removed' && !c.replacement && usage.fields.includes(c.field)));
    if (ambiguous.length) return { refuse: 'ambiguous_drift:' + ambiguous.map(c => c.kind + ':' + (c.field ?? c.path)).join(',') };
    const patches = relevant.filter(c => c.kind === 'field_removed' && c.replacement)
      .map(c => ({ file: 'local', find: '.' + c.field, replace: '.' + c.replacement, evidence: c.path }));
    return { usage, changes: relevant, patches, egress: 'none', contractHash: sha256(newSchema) };
  }});
}

// --- 2. Stateful memory: evidence-gated writes, temporal invalidation ---
export class Memory {
  constructor(governor) { this.governor = governor; this.nodes = []; }
  write(sigil, { subject, predicate, value, evidence, validFrom = now() }) {
    return this.governor.cast({ sigil, intent: 'memory.write', payload: { subject, predicate, value }, apply: () => {
      if (!evidence?.source || !evidence?.quote) return { refuse: 'evidence_required' };
      const prior = this.nodes.find(n => n.subject === subject && n.predicate === predicate && n.validTo == null);
      if (prior && prior.value === value) return { node: prior, deduplicated: true };
      if (prior) prior.validTo = validFrom; // invalidate, never delete history
      const node = { id: sha256({ subject, predicate, value, validFrom }).slice(0, 16), subject, predicate, value, validFrom, validTo: null, evidence: { source: evidence.source, quoteHash: sha256(evidence.quote) }, supersedes: prior?.id ?? null };
      this.nodes.push(node); return { node };
    }});
  }
  query(subject, predicate, asOf = now()) {
    return this.nodes.find(n => n.subject === subject && n.predicate === predicate && n.validFrom <= asOf && (n.validTo == null || asOf < n.validTo)) ?? null;
  }
}

// --- 3. WebGPU local model probe with honest fallback tiers ---
export async function probeLocalCompute(nav, { modelBytes = 700_000_000 } = {}) {
  const tiers = [];
  if (nav?.gpu?.requestAdapter) {
    try {
      const adapter = await nav.gpu.requestAdapter();
      if (adapter) {
        const device = adapter.requestDevice ? await adapter.requestDevice().catch(() => null) : null;
        const maxBuffer = adapter.limits?.maxBufferSize ?? null;
        tiers.push({ tier: 'webgpu', available: !!device, maxBuffer, fitsModel: maxBuffer == null ? null : modelBytes <= maxBuffer * 4 });
      }
    } catch { tiers.push({ tier: 'webgpu', available: false }); }
  }
  tiers.push({ tier: 'wasm-cpu', available: typeof WebAssembly !== 'undefined' });
  tiers.push({ tier: 'rules-only', available: true });
  const chosen = tiers.find(t => t.available && t.fitsModel !== false) ?? tiers[tiers.length - 1];
  return { chosen: chosen.tier, tiers, cloud: 'never', note: 'probe only; no model shipped or downloaded' };
}

// --- 4. Small-software sandbox: permission manifest + receipt ---
export function runSmallSoftware(governor, sigil, { manifest, code, input }) {
  return governor.cast({ sigil, intent: 'sandbox.run', payload: { name: manifest?.name, codeHash: sha256(code ?? '') }, apply: () => {
    const perms = manifest?.permissions ?? [];
    const forbidden = perms.filter(p => ['network', 'filesystem', 'secrets', 'process'].includes(p));
    if (forbidden.length) return { refuse: 'permission_denied:' + forbidden.join(',') };
    if (/\b(require|process|fetch|import)\b/.test(code)) return { refuse: 'ambient_authority_in_code' };
    const sandbox = { input, Math, JSON };
    const output = vm.runInNewContext(`(${code})(input)`, sandbox, { timeout: 250 });
    return { output, permissions: perms, egress: 'none' };
  }});
}

// --- 5. Outcome pricing ledger: charge only verified outcomes, once ---
export class OutcomeLedger {
  constructor(governor) { this.governor = governor; this.outcomes = new Map(); }
  define(sigil, { id, definition, priceCents }) {
    return this.governor.cast({ sigil, intent: 'outcome.define', payload: { id }, apply: () => {
      if (this.outcomes.has(id)) return { refuse: 'outcome_exists' };
      this.outcomes.set(id, { id, definition, priceCents, status: 'open' }); return { id };
    }});
  }
  settle(sigil, { id, evidence }) {
    const o = this.outcomes.get(id);
    return this.governor.cast({ sigil, intent: 'outcome.settle', costCents: o?.priceCents ?? 0, payload: { id }, apply: () => {
      if (!o) return { refuse: 'outcome_unknown' };
      if (o.status === 'settled') return { refuse: 'double_charge' };
      if (!evidence?.receiptHash || !evidence?.verifier) return { refuse: 'outcome_unverified' };
      o.status = 'settled'; o.evidence = evidence; return { chargedCents: o.priceCents };
    }});
  }
}
