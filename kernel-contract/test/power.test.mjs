import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import * as p from "../power.mjs";
import { verifyReceipt, sealReceipt } from "../core.mjs";

const v = JSON.parse(readFileSync(new URL("../vectors/power-v1.json", import.meta.url)));
const now = v.nowMs;
const base = () => ({
  envelope: structuredClone(v.envelope), entry: structuredClone(v.entry),
  sigil: structuredClone(v.child), registry: structuredClone(v.registry),
  payload: structuredClone(v.payload), approval: structuredClone(v.approval), nowMs: now, ...structuredClone(v.governor),
});

test("golden power vectors reproduce delegation dry-run saga ring", () => {
  const child = p.attenuateSigil(v.parent, {
    sigilId: "sigil-agent-1", kind: "agent", capabilities: ["quote.draft"],
    realms: ["manufacturing"], intents: ["quote.draft"],
    limits: { perCastCents: 1000, cumulativeCents: 3000 },
    approvalTier: "exact", expiresAtMs: now + 3600000,
  }, now);
  assert.equal(child.ok, true);
  assert.deepEqual(child.child, v.child);
  const dry = p.dryRunCast(base(), { version: 0 });
  assert.deepEqual(dry, v.dryRunReceipt);
  assert.equal(verifyReceipt(dry), true);
  assert.deepEqual(p.visualRingEvent(dry, 1), v.visualRingEvent);
  assert.deepEqual(v.sagaPlan.compensationOrder, ["draft", "reserve"]);
});

test("delegation refuses every widening dimension", () => {
  const req = () => ({
    sigilId: "child-x", kind: "agent", capabilities: ["quote.draft"],
    realms: ["manufacturing"], intents: ["quote.draft"],
    limits: { perCastCents: 1000, cumulativeCents: 3000 },
    approvalTier: "exact", expiresAtMs: now + 3600000,
  });
  const cases = [
    [(r) => r.capabilities.push("escrow.release"), "capability_widening_refused"],
    [(r) => r.realms.push("other"), "realm_widening_refused"],
    [(r) => r.intents.push("escrow.release"), "intent_widening_refused"],
    [(r) => { r.limits.cumulativeCents = 20001; }, "cumulative_widening_refused"],
    [(r) => { r.limits.perCastCents = 5001; r.limits.cumulativeCents = 20000; }, "per_cast_widening_refused"],
    [(r) => { r.expiresAtMs = v.parent.expiresAtMs + 1; }, "expiry_widening_refused"],
    [(r) => { r.approvalTier = "none"; }, "approval_weakening_refused"],
  ];
  for (const [mutate, reason] of cases) {
    const r = req(); mutate(r);
    const out = p.attenuateSigil(v.parent, r, now);
    assert.equal(out.ok, false, reason);
    assert.ok(out.reasons.includes(reason), `${reason} in ${out.reasons}`);
  }
  const deep = { ...v.parent, delegationDepth: 3, maxDelegationDepth: 3 };
  assert.ok(p.attenuateSigil(deep, req(), now).reasons.includes("delegation_depth_exceeded"));
});

test("revocation cascade expiry cycle missing parent fail closed", () => {
  const registry = { [v.parent.sigilId]: { ...v.parent, revokedAtMs: now - 1 } };
  assert.equal(p.effectiveRevocation(v.child, registry, now).reason, "sigil_revoked");
  assert.equal(p.effectiveRevocation({ ...v.parent, expiresAtMs: now }, {}, now).reason, "sigil_expired");
  assert.equal(p.effectiveRevocation(v.child, {}, now).reason, "parent_sigil_missing");
  const cycle = { a: { sigilId: "a", kind: "agent", capabilities: [], parentSigilId: "b" }, b: { sigilId: "b", kind: "agent", capabilities: [], parentSigilId: "a" } };
  assert.equal(p.effectiveRevocation(cycle.a, cycle, now).reason, "lineage_cycle");
  const input = base(); input.registry[v.parent.sigilId].struck = true;
  assert.equal(p.evaluateCast(input).reason, "sigil_struck");
});

test("governor refusals malicious clock partition approval cumulative", () => {
  let input = base(); input.payload = { quoteId: "evil", totalCents: 1 };
  assert.equal(p.evaluateCast(input).reason, "payload_hash_mismatch");
  input = base(); input.envelope.issuedAtMs = now + 999999;
  assert.equal(p.evaluateCast(input).reason, "clock_skew_future");
  input = base(); input.envelope.issuedAtMs = now - 999999;
  assert.equal(p.evaluateCast(input).reason, "envelope_expired");
  input = base(); input.minRevocationEpoch = 99;
  assert.equal(p.evaluateCast(input).reason, "partition_stale_revocation_epoch");
  input = base(); input.minGrimoireVersion = 99;
  assert.equal(p.evaluateCast(input).reason, "partition_stale_grimoire");
  input = base(); input.approval = null;
  assert.equal(p.evaluateCast(input).reason, "exact_approval_required");
  input = base(); input.priorCommittedCents = 2500;
  assert.equal(p.evaluateCast(input).reason, "cumulative_limit_exceeded");
  input = base(); input.entry.capabilities = ["quote.approve"];
  assert.equal(p.evaluateCast(input).reason, "capability_not_earned");
  input = base(); input.envelope.realm = "other";
  assert.equal(p.evaluateCast(input).reason, "realm_out_of_scope");
});

test("irreversible cumulative law and second approval", () => {
  const input = base();
  input.entry = { intent: "quote.draft", version: 1, reversibility: "irreversible",
    compensationIntent: null, approvalTier: "exact_second", capabilities: ["quote.draft"],
    limits: { perCastCents: 1000, cumulativeCents: 1000 } };
  assert.equal(p.evaluateCast(input).reason, "second_approval_required");
  input.approval.secondApproverSigilId = "sigil-second-1";
  input.priorCommittedCents = 200;
  assert.equal(p.evaluateCast(input).reason, "cumulative_limit_exceeded");
  input.priorCommittedCents = 0;
  assert.equal(p.evaluateCast(input).ok, true);
});

test("dry-run never mutates state or inputs", () => {
  const input = base(); const state = { version: 3, nested: { a: 1 } };
  const before = structuredClone({ input, state });
  const dry = p.dryRunCast(input, state);
  assert.equal(dry.wouldCommit, true);
  assert.equal(dry.stateChanged, false);
  assert.deepEqual({ input, state }, before);
});

test("duplicate replay stored conflict refused", () => {
  const first = p.evaluateCast(base());
  const stored = sealReceipt({ ...first.receipt, status: "committed" });
  const replay = p.evaluateCast({ ...base(), storedReceipt: stored });
  assert.equal(replay.replay, true);
  assert.equal(replay.receipt.hash, stored.hash);
  const conflict = base(); conflict.envelope.spellId = "other-spell";
  conflict.approval.spellId = "other-spell";
  assert.equal(p.evaluateCast({ ...conflict, storedReceipt: stored }).reason, "idempotency_conflict");
});

test("commit audit failure refuses before apply no partial", async () => {
  let applied = false; let published = false;
  const out = await p.commitCast(base(), {
    auditAppend: async () => { throw new Error("disk full"); },
    apply: async () => { applied = true; },
    publish: async () => { published = true; }, currentRevocationEpoch: () => 7,
  });
  assert.equal(out.reason, "audit_unavailable");
  assert.equal(applied, false); assert.equal(published, false);
  assert.equal(verifyReceipt(out.receipt), true);
});

test("commit crash apply and revoked race discard staged", async () => {
  const audit = [];
  let published = false;
  const crash = await p.commitCast(base(), {
    auditAppend: async (r) => { audit.push(r.status); return true; },
    apply: async () => { throw new Error("crash mid cast"); },
    publish: async () => { published = true; }, currentRevocationEpoch: () => 7,
  });
  assert.equal(crash.reason, "apply_failed");
  assert.equal(published, false);
  assert.deepEqual(audit, ["audit_intent", "refused"]);
  const race = await p.commitCast(base(), {
    auditAppend: async () => true, apply: async () => ({ staged: true }),
    publish: async () => { published = true; },
    currentRevocationEpoch: () => 99,
  });
  assert.equal(race.reason, "revoked_during_commit");
  assert.equal(race.stagedDiscarded, false);
  assert.deepEqual(race.pendingCompensation, ["quote.discard"]);
  assert.equal(published, false);
});

test("commit success audit intent before publish", async () => {
  const order = [];
  const out = await p.commitCast(base(), {
    auditAppend: async (r) => { order.push(`audit:${r.status}`); return true; },
    apply: async () => { order.push("apply"); return { ok: 1 }; },
    publish: async () => order.push("publish"),
    currentRevocationEpoch: () => 7,
  });
  assert.equal(out.ok, true);
  assert.deepEqual(order, ["audit:audit_intent", "apply", "audit:committed", "publish"]);
});

test("saga plan refuses irreversible step", () => {
  const out = p.planSaga("s1", [{ stepId: "pay", idempotencyKey: "k1", entry: {
    intent: "escrow.release", version: 1, reversibility: "irreversible",
    compensationIntent: null, approvalTier: "exact", capabilities: ["escrow.release"],
    limits: { cumulativeCents: 100 } } }]);
  assert.equal(out.ok, false);
  assert.ok(out.reasons.includes("step_not_reversible:pay"));
});

test("saga failure compensates reverse and resume is idempotent", async () => {
  const compensated = []; const applied = [];
  const hooks = {
    auditAppend: async () => true,
    applyStep: async (s) => { applied.push(s.stepId); if (s.stepId === "draft") throw new Error("boom"); return s.stepId; },
    compensateStep: async (s) => compensated.push(s.stepId),
  };
  const out = await p.executeSaga(v.sagaPlan, hooks);
  assert.equal(out.status, "compensated");
  assert.deepEqual(compensated, ["draft", "reserve"]);
  // Resume with journal of a fully applied saga: no step reapplies.
  const journal = v.sagaPlan.steps.map((s) => ({ sagaId: v.sagaPlan.sagaId, stepId: s.stepId, status: "applied", idempotencyKey: s.idempotencyKey }));
  let reapplies = 0;
  const resumed = await p.executeSaga(v.sagaPlan, {
    auditAppend: async () => true, applyStep: async () => { reapplies++; },
    compensateStep: async () => {},
  }, journal);
  assert.equal(resumed.status, "committed");
  assert.equal(reapplies, 0);
});

test("saga compensation failure and audit failure explicit", async () => {
  const out = await p.executeSaga(v.sagaPlan, {
    auditAppend: async () => true,
    applyStep: async (s) => { if (s.stepId === "draft") throw new Error("boom"); },
    compensateStep: async () => { throw new Error("cannot undo"); },
  });
  assert.equal(out.status, "compensation_failed");
  assert.deepEqual(out.pendingCompensation, ["draft", "reserve"]);
  const auditFail = await p.executeSaga(v.sagaPlan, {
    auditAppend: async () => { throw new Error("no audit"); },
    applyStep: async () => { throw new Error("must not apply"); },
    compensateStep: async () => {},
  });
  assert.equal(auditFail.status, "refused");
  assert.equal(auditFail.reason, "audit_unavailable");
});

test("crypto passport sign verify tamper expiry epoch realm", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const claims = p.passportClaims(v.child, "manufacturing", now, now + 3600000);
  const passport = p.signPassport(claims, privateKey);
  assert.equal(p.verifyPassport(passport, publicKey, { realm: "manufacturing", nowMs: now, minRevocationEpoch: 7 }).ok, true);
  const tampered = structuredClone(passport); tampered.claims.capabilities.push("escrow.release");
  assert.equal(p.verifyPassport(tampered, publicKey, { nowMs: now, minRevocationEpoch: 7 }).reason, "passport_hash_mismatch");
  assert.equal(p.verifyPassport(passport, publicKey, { realm: "other", nowMs: now, minRevocationEpoch: 7 }).reason, "passport_realm_out_of_scope");
  assert.equal(p.verifyPassport(passport, publicKey, { nowMs: now + 7200000, minRevocationEpoch: 7 }).reason, "passport_expired");
  assert.equal(p.verifyPassport(passport, publicKey, { nowMs: now, minRevocationEpoch: 99 }).reason, "passport_stale_revocation_epoch");
  const other = generateKeyPairSync("ed25519");
  assert.equal(p.verifyPassport(passport, other.publicKey, { nowMs: now, minRevocationEpoch: 7 }).reason, "passport_signature_invalid");
});

test("visual ring drops visuals never overrides refusal", () => {
  const ring = new p.VisualRing(2);
  const refusal = p.evaluateCast({ ...base(), approval: null }).receipt;
  ring.push(refusal); ring.push(refusal); const ev = ring.push(refusal);
  assert.equal(ring.dropped, 1);
  assert.equal(ev.canCommit, false);
  assert.equal(ev.canOverrideRefusal, false);
  assert.equal(p.gpuVerdictDecision(refusal, "approve").decision, "refusal_stands");
  const read = ring.readSince(0);
  assert.equal(read.missed, 1);
  assert.equal(read.events.length, 2);
});

test("adversarial forged delegation and malformed inputs refuse", () => {
  let input = base();
  input.sigil = { ...input.sigil, kind: "god", capabilities: ["quote.draft", "escrow.release"],
    limits: { perCastCents: 999999, cumulativeCents: 999999 }, approvalTier: "none",
    delegationHash: "bogus" };
  assert.equal(p.evaluateCast(input).ok, false);
  input = base(); input.sigil.approvalTier = "bogus"; input.approval = null;
  assert.equal(p.evaluateCast(input).reason, "sigil_invalid");
  input = base(); input.sigil.realms = "manufacturing"; input.envelope.realm = "fact";
  assert.equal(p.evaluateCast(input).reason, "sigil_invalid");
  input = base(); input.priorCommittedCents = Number.NaN;
  assert.equal(p.evaluateCast(input).reason, "prior_committed_invalid");
  input = base(); input.nowMs = Number.NaN;
  assert.equal(p.evaluateCast(input).reason, "now_invalid");
  input = base(); delete input.payload;
  assert.equal(p.evaluateCast(input).reason, "payload_required");
  input = base(); input.approval = { ...input.approval, realm: "other" };
  assert.equal(p.evaluateCast(input).reason, "exact_approval_required");
  input = base(); input.currentVersion = 99;
  assert.equal(p.evaluateCast(input).reason, "expected_version_mismatch");
  input = base();
  assert.equal(p.evaluateCast({ ...input, storedReceipt: {
    payloadHash: input.envelope.payloadHash, status: "refused", hash: "bogus" } }).reason,
    "idempotency_conflict");
});

test("adversarial saga journal plan and ring forgery refuse", async () => {
  const forged = structuredClone(v.sagaPlan); forged.steps[0].entry.reversibility = "irreversible";
  const out = await p.executeSaga(forged, {
    auditAppend: async () => true, applyStep: async () => {}, compensateStep: async () => {} });
  assert.equal(out.status, "refused");
  const foreign = await p.executeSaga(v.sagaPlan, {
    auditAppend: async () => true, applyStep: async () => {}, compensateStep: async () => {} },
    [{ sagaId: "other", stepId: "reserve", status: "applied", idempotencyKey: "saga-1-reserve" }]);
  assert.equal(foreign.reason, "saga_journal_mismatch");
  assert.throws(() => p.visualRingEvent({ status: "committed", hash: "bogus" }, 1), /receipt_unverified/);
  assert.equal(p.gpuVerdictDecision({ status: "committed", hash: "bogus" }, "approve").decision,
    "receipt_unverified_refusal_stands");
  assert.throws(() => new p.VisualRing(0), /ring_capacity_invalid/);
});
