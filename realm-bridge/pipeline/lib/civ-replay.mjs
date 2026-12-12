// Loop B (Replay) helpers for the CIV-0 settlement run.
//
// The claim: the same seed and the same inputs replay to the identical world
// hash, and any changed input changes it. These helpers name the inputs,
// hash them canonically (Loop A style: the hash of the canonical parsed
// input, not of a file), and check the audit chain. They read
// civilization.mjs; they never change how it runs, so the owner's
// cross-machine settlement hash (d2474e09…) stays the golden.

import { createHash } from 'node:crypto';
import { canonical } from './living-tick.mjs';

export const SETTLEMENT_INPUT_SCHEMA = 'primordia.civ.settlement-input/1';

/** The complete input of a settlement run. Nothing else feeds the simulation. */
export function settlementInputs({ seed = 1234, agents = 64, ticks = 1000, learning = true } = {}) {
  return { schema: SETTLEMENT_INPUT_SCHEMA, seed, agents, ticks, learning };
}

export function inputSha256(inputs) {
  return createHash('sha256').update(canonical(inputs)).digest('hex');
}

/** Recomputes every chain link exactly as civilization.mjs computes it. */
export function verifyAuditChain(audit) {
  let prev = 'genesis';
  for (let i = 0; i < audit.length; i++) {
    const rec = audit[i];
    if (rec.seq !== i + 1) return { ok: false, at: i, why: `seq ${rec.seq} at position ${i + 1}` };
    if (rec.prev !== prev) return { ok: false, at: i, why: `prev link broken at seq ${rec.seq}` };
    const want = createHash('sha256').update(JSON.stringify({ ...rec, chain: undefined })).digest('hex');
    if (rec.chain !== want) return { ok: false, at: i, why: `chain hash wrong at seq ${rec.seq}` };
    prev = rec.chain;
  }
  return { ok: true, head: prev, length: audit.length };
}

/**
 * Completeness: every state change the stats counted has exactly one audit
 * record, and every refusal too. A skipped append shows up here even when a
 * replay skips the same append and the chain still links.
 */
export function auditCompleteness(world) {
  const count = (pred) => world.audit.filter(pred).length;
  const lifeKinds = new Set(['civ.death', 'civ.birth', 'civ.ruin']);
  const got = {
    proposalCommits: count((r) => r.outcome === 'committed' && !lifeKinds.has(r.kind)),
    rejections: count((r) => r.outcome === 'rejected'),
    trades: count((r) => r.outcome === 'committed' && r.kind === 'civ.trade'),
    births: count((r) => r.kind === 'civ.birth'),
    deaths: count((r) => r.kind === 'civ.death'),
  };
  const want = {
    proposalCommits: world.stats.commits,
    rejections: world.stats.rejections,
    trades: world.stats.trades,
    births: world.stats.births,
    deaths: world.stats.deaths,
  };
  const gaps = Object.keys(want).filter((k) => got[k] !== want[k]).map((k) => `${k}: audit ${got[k]} vs state ${want[k]}`);
  return { ok: gaps.length === 0, got, want, gaps };
}
