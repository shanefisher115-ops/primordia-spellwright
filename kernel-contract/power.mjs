// Primordia kernel power layer v1. Imports core; core never imports this.
// Law only: delegation, saga, dry-run, passport, visual ring boundary.
// Fail closed: malformed input is a named refusal, never a silent pass.
import { sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import {
  KERNEL_SCHEMA, SIGIL_KINDS, APPROVAL_TIERS,
  validateEnvelope, validateGrimoireEntry, validateSigil,
  checkLimits, sealReceipt, verifyReceipt, sha256, stable,
} from "./core.mjs";

export const POWER_SCHEMA = "primordia.kernel.power/1";
const APPROVAL_RANK = { none: 0, earned: 1, exact: 2, exact_second: 3 };
const isStr = (v) => typeof v === "string" && v.length > 0;
const isInt = (v) => Number.isInteger(v) && v >= 0;
const isStrArr = (v) => Array.isArray(v) && v.every(isStr);
const subset = (child, parent) => child.every((x) => parent.includes(x));
const clone = (v) => JSON.parse(JSON.stringify(v));
const MAX_ENVELOPE_AGE_MS = 86400000;

function refusal(spellId, intent, sigilId, reason, extra = {}) {
  return sealReceipt({
    spellId: spellId ?? "unknown", intent: intent ?? "unknown",
    status: "refused", reason, sigilId: sigilId ?? "unknown",
    charge: 0, powerSchema: POWER_SCHEMA, ...extra,
  });
}

export function validatePowerSigil(s) {
  const errs = [...validateSigil(s)];
  if (!s || typeof s !== "object") return errs;
  if (!isStrArr(s.capabilities)) errs.push("capabilities_invalid");
  if (s.realms !== undefined && !isStrArr(s.realms)) errs.push("realms_invalid");
  if (s.intents !== undefined && !isStrArr(s.intents)) errs.push("intents_invalid");
  if (s.approvalTier !== undefined && !APPROVAL_TIERS.includes(s.approvalTier)) errs.push("approval_tier_unknown");
  if (s.expiresAtMs !== undefined && !isInt(s.expiresAtMs)) errs.push("expires_at_invalid");
  if (s.revokedAtMs !== undefined && !isInt(s.revokedAtMs)) errs.push("revoked_at_invalid");
  if (s.revocationEpoch !== undefined && !isInt(s.revocationEpoch)) errs.push("revocation_epoch_invalid");
  if (s.delegationDepth !== undefined && !isInt(s.delegationDepth)) errs.push("delegation_depth_invalid");
  if (s.maxDelegationDepth !== undefined && !isInt(s.maxDelegationDepth)) errs.push("max_delegation_depth_invalid");
  if (s.parentSigilId !== undefined && s.parentSigilId !== null && !isStr(s.parentSigilId)) errs.push("parent_sigil_invalid");
  if (s.limits !== undefined) {
    if (!s.limits || typeof s.limits !== "object" || Array.isArray(s.limits)) errs.push("limits_invalid");
    else {
      for (const k of Object.keys(s.limits))
        if (!["perCastCents", "cumulativeCents", "window"].includes(k)) errs.push(`limits_field_unknown:${k}`);
      if (s.limits.perCastCents !== undefined && !isInt(s.limits.perCastCents)) errs.push("per_cast_limit_invalid");
      if (s.limits.cumulativeCents !== undefined && !isInt(s.limits.cumulativeCents)) errs.push("cumulative_limit_invalid");
      if (isInt(s.limits.perCastCents) && isInt(s.limits.cumulativeCents) &&
          s.limits.perCastCents > s.limits.cumulativeCents) errs.push("per_cast_exceeds_cumulative");
    }
  }
  return [...new Set(errs)];
}

function delegationHash(parentId, child) {
  const { delegationHash: _drop, ...rest } = child;
  return sha256({ parent: parentId, child: rest });
}

// ---------- Delegation attenuation ----------
export function attenuateSigil(parent, request, nowMs = Date.now()) {
  const errs = [];
  if (!isInt(nowMs)) errs.push("now_invalid");
  if (validatePowerSigil(parent).length) errs.push("parent_sigil_invalid");
  if (parent?.struck) errs.push("parent_struck");
  if (isInt(parent?.revokedAtMs) && parent.revokedAtMs <= nowMs) errs.push("parent_revoked");
  if (isInt(parent?.expiresAtMs) && parent.expiresAtMs <= nowMs) errs.push("parent_expired");
  if (!request || typeof request !== "object") errs.push("request_invalid");
  if (!isStr(request?.sigilId)) errs.push("child_sigilId_required");
  if (request?.sigilId === parent?.sigilId) errs.push("child_same_as_parent");
  if (!SIGIL_KINDS.includes(request?.kind)) errs.push("child_kind_unknown");
  if (request?.kind === "god" && parent?.kind !== "god") errs.push("kind_widening_refused");
  if (!isStrArr(request?.capabilities)) errs.push("capabilities_invalid");
  else if (isStrArr(parent?.capabilities) && !subset(request.capabilities, parent.capabilities))
    errs.push("capability_widening_refused");
  for (const field of ["realms", "intents"]) {
    if (request?.[field] !== undefined && !isStrArr(request[field])) errs.push(`${field}_invalid`);
    else if (parent?.[field] && !request?.[field]) errs.push(`${field.slice(0, -1)}_scope_required`);
    else if (parent?.[field] && request?.[field] && !subset(request[field], parent[field]))
      errs.push(`${field.slice(0, -1)}_widening_refused`);
  }
  const reqLimits = request?.limits;
  if (reqLimits !== undefined && (!reqLimits || typeof reqLimits !== "object" || Array.isArray(reqLimits)))
    errs.push("limits_invalid");
  if (reqLimits && typeof reqLimits === "object")
    for (const k of Object.keys(reqLimits))
      if (!["perCastCents", "cumulativeCents", "window"].includes(k)) errs.push(`limits_field_unknown:${k}`);
  const pCum = parent?.limits?.cumulativeCents, cCum = reqLimits?.cumulativeCents;
  const pPer = parent?.limits?.perCastCents, cPer = reqLimits?.perCastCents;
  if (cCum !== undefined && !isInt(cCum)) errs.push("cumulative_limit_invalid");
  if (cPer !== undefined && !isInt(cPer)) errs.push("per_cast_limit_invalid");
  if (pCum !== undefined && (!isInt(cCum) || cCum > pCum)) errs.push("cumulative_widening_refused");
  if (pPer !== undefined && (!isInt(cPer) || cPer > pPer)) errs.push("per_cast_widening_refused");
  if (isInt(cCum) && isInt(cPer) && cPer > cCum) errs.push("per_cast_exceeds_cumulative");
  if (!isInt(request?.expiresAtMs) || request.expiresAtMs <= nowMs) errs.push("child_expiry_required_future");
  if (isInt(parent?.expiresAtMs) && isInt(request?.expiresAtMs) && request.expiresAtMs > parent.expiresAtMs)
    errs.push("expiry_widening_refused");
  const parentTier = parent?.approvalTier ?? "none";
  const childTier = request?.approvalTier ?? parentTier;
  if (!APPROVAL_TIERS.includes(parentTier)) errs.push("parent_approval_tier_unknown");
  if (!APPROVAL_TIERS.includes(childTier)) errs.push("approval_tier_unknown");
  else if (APPROVAL_TIERS.includes(parentTier) && APPROVAL_RANK[childTier] < APPROVAL_RANK[parentTier])
    errs.push("approval_weakening_refused");
  const parentDepth = parent?.delegationDepth ?? 0;
  const maxDepth = parent?.maxDelegationDepth ?? 3;
  if (!isInt(parentDepth) || !isInt(maxDepth)) errs.push("delegation_depth_invalid");
  const depth = parentDepth + 1;
  if (isInt(parentDepth) && isInt(maxDepth) && depth > maxDepth) errs.push("delegation_depth_exceeded");
  if (errs.length) return { ok: false, reasons: [...new Set(errs)], child: null };
  const child = {
    sigilId: request.sigilId, kind: request.kind,
    capabilities: [...request.capabilities],
    ...(request.realms ? { realms: [...request.realms] } : {}),
    ...(request.intents ? { intents: [...request.intents] } : {}),
    ...(reqLimits ? { limits: { ...(isInt(cPer) ? { perCastCents: cPer } : {}),
      ...(isInt(cCum) ? { cumulativeCents: cCum } : {}),
      ...(isStr(reqLimits.window) ? { window: reqLimits.window } : {}) } } : {}),
    approvalTier: childTier, expiresAtMs: request.expiresAtMs,
    parentSigilId: parent.sigilId, delegationDepth: depth,
    maxDelegationDepth: maxDepth, struck: false,
    revocationEpoch: parent.revocationEpoch ?? 0,
  };
  child.delegationHash = delegationHash(parent.sigilId, child);
  return { ok: true, reasons: [], child };
}

// Lineage walk with identity match, attenuation re-check, epoch collection.
export function lineageCheck(sigil, registry, nowMs = Date.now()) {
  const seen = new Set(); const ancestors = [];
  { let probe = sigil; const probeSeen = new Set();
    while (probe?.parentSigilId) {
      if (probeSeen.has(probe.sigilId)) return { ok: false, reason: "lineage_cycle", ancestors, maxEpoch: 0 };
      probeSeen.add(probe.sigilId);
      probe = registry?.get ? registry.get(probe.parentSigilId) : registry?.[probe.parentSigilId];
      if (!probe) break;
    } }
  let cur = sigil; let maxEpoch = isInt(sigil?.revocationEpoch) ? sigil.revocationEpoch : 0;
  while (cur?.parentSigilId) {
    if (seen.has(cur.sigilId)) return { ok: false, reason: "lineage_cycle", ancestors, maxEpoch };
    seen.add(cur.sigilId);
    const parent = registry?.get ? registry.get(cur.parentSigilId) : registry?.[cur.parentSigilId];
    if (!parent) return { ok: false, reason: "parent_sigil_missing", ancestors, maxEpoch };
    if (parent.sigilId !== cur.parentSigilId) return { ok: false, reason: "parent_identity_mismatch", ancestors, maxEpoch };
    if (seen.has(parent.sigilId)) return { ok: false, reason: "lineage_cycle", ancestors, maxEpoch };
    if (validatePowerSigil(parent).length) return { ok: false, reason: "ancestor_sigil_invalid", ancestors, maxEpoch };
    if (cur.delegationHash !== delegationHash(parent.sigilId, cur))
      return { ok: false, reason: "delegation_hash_mismatch", ancestors, maxEpoch };
    if (cur.kind === "god" && parent.kind !== "god") return { ok: false, reason: "kind_widening_refused", ancestors, maxEpoch };
    if (!subset(cur.capabilities, parent.capabilities)) return { ok: false, reason: "capability_widening_refused", ancestors, maxEpoch };
    if (parent.realms && (!cur.realms || !subset(cur.realms, parent.realms))) return { ok: false, reason: "realm_widening_refused", ancestors, maxEpoch };
    if (parent.intents && (!cur.intents || !subset(cur.intents, parent.intents))) return { ok: false, reason: "intent_widening_refused", ancestors, maxEpoch };
    if (parent.limits?.cumulativeCents !== undefined &&
        (!isInt(cur.limits?.cumulativeCents) || cur.limits.cumulativeCents > parent.limits.cumulativeCents))
      return { ok: false, reason: "cumulative_widening_refused", ancestors, maxEpoch };
    if (parent.limits?.perCastCents !== undefined &&
        (!isInt(cur.limits?.perCastCents) || cur.limits.perCastCents > parent.limits.perCastCents))
      return { ok: false, reason: "per_cast_widening_refused", ancestors, maxEpoch };
    if (isInt(parent.expiresAtMs) && (!isInt(cur.expiresAtMs) || cur.expiresAtMs > parent.expiresAtMs))
      return { ok: false, reason: "expiry_widening_refused", ancestors, maxEpoch };
    if (APPROVAL_RANK[cur.approvalTier ?? "none"] < APPROVAL_RANK[parent.approvalTier ?? "none"])
      return { ok: false, reason: "approval_weakening_refused", ancestors, maxEpoch };
    if (cur.delegationDepth !== (parent.delegationDepth ?? 0) + 1)
      return { ok: false, reason: "delegation_depth_mismatch", ancestors, maxEpoch };
    ancestors.push(parent);
    maxEpoch = Math.max(maxEpoch, parent.revocationEpoch ?? 0);
    cur = parent;
  }
  return { ok: true, reason: null, ancestors, maxEpoch };
}

export function effectiveRevocation(sigil, registry, nowMs = Date.now()) {
  if (!isInt(nowMs)) return { revoked: true, reason: "now_invalid", at: sigil?.sigilId ?? null };
  const chain = [sigil];
  const lineage = lineageCheck(sigil, registry, nowMs);
  if (!lineage.ok) return { revoked: true, reason: lineage.reason, at: sigil?.sigilId ?? null };
  chain.push(...lineage.ancestors);
  for (const cur of chain) {
    if (validatePowerSigil(cur).length) return { revoked: true, reason: "sigil_invalid", at: cur?.sigilId ?? null };
    if (cur.struck) return { revoked: true, reason: "sigil_struck", at: cur.sigilId };
    if (isInt(cur.revokedAtMs) && cur.revokedAtMs <= nowMs) return { revoked: true, reason: "sigil_revoked", at: cur.sigilId };
    if (isInt(cur.expiresAtMs) && cur.expiresAtMs <= nowMs) return { revoked: true, reason: "sigil_expired", at: cur.sigilId };
  }
  return { revoked: false, reason: null, at: null, maxEpoch: lineage.maxEpoch };
}

// ---------- Cast governor ----------
export function evaluateCast(input) {
  const {
    envelope, entry, sigil, registry, payload, priorCommittedCents,
    storedReceipt = null, approval = null, nowMs,
    maxClockSkewMs = 120000, minRevocationEpoch, minGrimoireVersion, currentVersion,
  } = input ?? {};
  const binding = {
    payloadHash: envelope?.payloadHash ?? null, grimoireVersion: entry?.version ?? null,
    idempotencyKey: envelope?.idempotencyKey ?? null,
    expectedVersion: envelope?.expectedVersion ?? null, realm: envelope?.realm ?? null,
  };
  const refuse = (reason) => ({ ok: false, reason,
    receipt: refusal(envelope?.spellId, envelope?.intent, envelope?.sigilId, reason, binding) });
  if (!isInt(nowMs)) return refuse("now_invalid");
  if (!isInt(maxClockSkewMs)) return refuse("clock_skew_limit_invalid");
  if (!isInt(minRevocationEpoch)) return refuse("min_revocation_epoch_required");
  if (!isInt(minGrimoireVersion)) return refuse("min_grimoire_version_required");
  if (!isInt(currentVersion)) return refuse("current_version_required");
  if (!isInt(priorCommittedCents)) return refuse("prior_committed_invalid");
  const envErrs = validateEnvelope(envelope);
  if (envErrs.length) return refuse(`envelope_invalid:${envErrs[0]}`);
  if (!isInt(envelope.costCents)) return refuse("cost_required");
  if (envelope.expectedVersion !== currentVersion) return refuse("expected_version_mismatch");
  const entryErrs = validateGrimoireEntry(entry);
  if (entryErrs.length) return refuse(`grimoire_invalid:${entryErrs[0]}`);
  if (entry.limits !== undefined && (!entry.limits || typeof entry.limits !== "object" || Array.isArray(entry.limits)))
    return refuse("grimoire_limits_invalid");
  if (entry.capabilities !== undefined && !isStrArr(entry.capabilities)) return refuse("grimoire_capabilities_invalid");
  if (envelope.intent !== entry.intent) return refuse("intent_grimoire_mismatch");
  if (envelope.intentVersion !== entry.version) return refuse("intent_version_mismatch");
  if (entry.version < minGrimoireVersion) return refuse("partition_stale_grimoire");
  if (validatePowerSigil(sigil).length) return refuse("sigil_invalid");
  if (envelope.sigilId !== sigil.sigilId) return refuse("sigil_envelope_mismatch");
  const rev = effectiveRevocation(sigil, registry, nowMs);
  if (rev.revoked) return refuse(rev.reason);
  if (rev.maxEpoch < minRevocationEpoch) return refuse("partition_stale_revocation_epoch");
  if (sigil.realms && !sigil.realms.includes(envelope.realm)) return refuse("realm_out_of_scope");
  if (sigil.intents && !sigil.intents.includes(envelope.intent)) return refuse("intent_out_of_scope");
  const needed = entry.capabilities?.length ? entry.capabilities : [entry.intent];
  if (!subset(needed, sigil.capabilities)) return refuse("capability_not_earned");
  if (payload === undefined || payload === null || typeof payload !== "object") return refuse("payload_required");
  if (sha256(payload) !== envelope.payloadHash) return refuse("payload_hash_mismatch");
  if (payload.totalCents !== undefined && payload.totalCents !== envelope.costCents)
    return refuse("cost_payload_mismatch");
  if (!isInt(envelope.issuedAtMs)) return refuse("issued_at_required");
  if (envelope.issuedAtMs - nowMs > maxClockSkewMs) return refuse("clock_skew_future");
  const maxAge = envelope.maxAgeMs ?? maxClockSkewMs;
  if (!isInt(maxAge) || maxAge > MAX_ENVELOPE_AGE_MS) return refuse("max_age_invalid");
  if (nowMs - envelope.issuedAtMs > maxAge) return refuse("envelope_expired");
  if (storedReceipt) {
    const matches = verifyReceipt(storedReceipt) && storedReceipt.status === "committed" &&
      storedReceipt.spellId === envelope.spellId && storedReceipt.intent === envelope.intent &&
      storedReceipt.sigilId === envelope.sigilId && storedReceipt.payloadHash === envelope.payloadHash &&
      storedReceipt.idempotencyKey === envelope.idempotencyKey &&
      storedReceipt.expectedVersion === envelope.expectedVersion &&
      storedReceipt.realm === envelope.realm && storedReceipt.charge === envelope.costCents;
    if (matches) return { ok: true, reason: "replay_stored", receipt: storedReceipt, replay: true };
    return refuse("idempotency_conflict");
  }
  const tier = entry.approvalTier ?? "none";
  const sigilTier = sigil.approvalTier ?? "none";
  const requiredTier = APPROVAL_RANK[tier] >= APPROVAL_RANK[sigilTier] ? tier : sigilTier;
  if (requiredTier === "exact" || requiredTier === "exact_second") {
    const bound = approval && approval.payloadHash === envelope.payloadHash &&
      approval.intent === envelope.intent && approval.sigilId === envelope.sigilId &&
      approval.spellId === envelope.spellId && approval.realm === envelope.realm &&
      approval.costCents === envelope.costCents &&
      approval.expectedVersion === envelope.expectedVersion &&
      approval.idempotencyKey === envelope.idempotencyKey &&
      isStr(approval.approverSigilId) && approval.approverSigilId !== envelope.sigilId &&
      isInt(approval.expiresAtMs) && approval.expiresAtMs > nowMs;
    if (!bound) return refuse("exact_approval_required");
    if (requiredTier === "exact_second" &&
        (!isStr(approval.secondApproverSigilId) ||
         approval.secondApproverSigilId === envelope.sigilId ||
         approval.secondApproverSigilId === approval.approverSigilId))
      return refuse("second_approval_required");
  }
  const cost = envelope.costCents;
  const entryLimit = checkLimits(entry, cost, priorCommittedCents);
  if (entryLimit) return refuse(entryLimit);
  if (sigil.limits) {
    const sigilLimit = checkLimits({ limits: sigil.limits }, cost, priorCommittedCents);
    if (sigilLimit) return refuse(`sigil_${sigilLimit}`);
  }
  return { ok: true, reason: null, replay: false,
    receipt: sealReceipt({
      spellId: envelope.spellId, intent: envelope.intent, status: "approved_to_commit",
      reason: null, sigilId: envelope.sigilId, grimoireVersion: entry.version,
      payloadHash: envelope.payloadHash, charge: cost, powerSchema: POWER_SCHEMA,
      idempotencyKey: envelope.idempotencyKey, expectedVersion: envelope.expectedVersion,
      realm: envelope.realm, reversibility: entry.reversibility,
      compensationIntent: entry.compensationIntent ?? null,
    }) };
}

export function dryRunCast(input, state) {
  let before = null, after = null, hashError = false;
  try { before = sha256(state ?? null); } catch { hashError = true; }
  const decision = hashError ? { ok: false, reason: "state_unhashable", replay: false } : evaluateCast(input);
  try { after = sha256(state ?? null); } catch { hashError = true; }
  const stateChanged = before !== after;
  return sealReceipt({
    spellId: input?.envelope?.spellId ?? "unknown",
    intent: input?.envelope?.intent ?? "unknown",
    status: "dry_run", reason: stateChanged ? "state_changed_during_dry_run" : decision.reason,
    wouldCommit: Boolean(decision.ok && !decision.replay && !stateChanged && !hashError),
    wouldReplay: Boolean(decision.replay),
    predictedChargeCents: decision.ok && !decision.replay ? input.envelope.costCents : 0,
    sigilId: input?.envelope?.sigilId ?? "unknown",
    payloadHash: input?.envelope?.payloadHash ?? null,
    stateHashBefore: before, stateHashAfter: after, stateChanged,
    powerSchema: POWER_SCHEMA,
  });
}

// Commit: durable audit ack before apply, mandatory publish, mandatory
// pre-publish re-evaluation. Abort after apply runs compensation or names it pending.
export async function commitCast(input, hooks) {
  const decision = evaluateCast(input);
  if (!decision.ok || decision.replay) return decision;
  const { auditAppend, apply, publish, compensate, currentRevocationEpoch, nowMs } = hooks ?? {};
  const fail = (reason, extra = {}) => ({ ok: false, reason, ...extra,
    receipt: refusal(input.envelope.spellId, input.envelope.intent, input.envelope.sigilId, reason,
      { payloadHash: input.envelope.payloadHash, idempotencyKey: input.envelope.idempotencyKey,
        compensationIntent: input.entry.compensationIntent ?? null }) });
  if (typeof auditAppend !== "function" || typeof apply !== "function" ||
      typeof publish !== "function" || typeof currentRevocationEpoch !== "function")
    return fail("commit_hooks_required");
  const audit = async (receipt) => (await auditAppend(receipt)) === true;
  const intentReceipt = sealReceipt({ ...decision.receipt, status: "audit_intent" });
  try { if (!(await audit(intentReceipt))) return fail("audit_unavailable"); }
  catch { return fail("audit_unavailable"); }
  let staged;
  try { staged = await apply(clone(input.payload)); }
  catch {
    const out = fail("apply_failed");
    try { await audit(out.receipt); } catch { /* refusal stands */ }
    return out;
  }
  const abort = async (reason) => {
    let compensated = false;
    if (input.entry.reversibility === "reversible" && typeof compensate === "function") {
      try { await compensate(staged, input.entry.compensationIntent); compensated = true; } catch { /* pending below */ }
    }
    const out = fail(reason, { stagedDiscarded: compensated,
      pendingCompensation: compensated ? [] : [input.entry.compensationIntent].filter(Boolean) });
    try { await audit(out.receipt); } catch { /* refusal stands */ }
    return out;
  };
  const epoch = currentRevocationEpoch();
  if (!isInt(epoch) || epoch > (input.sigil.revocationEpoch ?? 0)) return abort("revoked_during_commit");
  const recheck = evaluateCast({ ...input, nowMs: isInt(nowMs) ? nowMs : input.nowMs,
    minRevocationEpoch: Math.max(input.minRevocationEpoch, epoch) });
  if (!recheck.ok) return abort(recheck.reason);
  const receipt = sealReceipt({ ...decision.receipt, status: "committed" });
  try { if (!(await audit(receipt))) return abort("audit_unavailable_after_apply"); }
  catch { return abort("audit_unavailable_after_apply"); }
  try { await publish(staged, receipt); }
  catch {
    const out = fail("publish_failed_replay_required", { receipt, publishPending: true });
    try { await audit(refusal(input.envelope.spellId, input.envelope.intent,
      input.envelope.sigilId, "publish_failed_replay_required")); } catch { /* named in result */ }
    return out;
  }
  return { ok: true, reason: null, receipt, staged };
}

// ---------- Saga compensation ----------
export function planSaga(sagaId, steps) {
  const errs = [];
  if (!isStr(sagaId)) errs.push("saga_id_required");
  if (!Array.isArray(steps) || !steps.length) errs.push("saga_steps_required");
  const ids = new Set(); const keys = new Set();
  for (const s of Array.isArray(steps) ? steps : []) {
    if (!isStr(s?.stepId) || ids.has(s.stepId)) errs.push("step_id_required_unique");
    ids.add(s?.stepId);
    if (!isStr(s?.idempotencyKey) || keys.has(s.idempotencyKey)) errs.push("step_idempotency_required_unique");
    keys.add(s?.idempotencyKey);
    const entryErrs = validateGrimoireEntry(s?.entry);
    if (entryErrs.length) errs.push(`step_entry_invalid:${s?.stepId}`);
    else if (s.entry.reversibility !== "reversible") errs.push(`step_not_reversible:${s.stepId}`);
  }
  if (errs.length) return { ok: false, reasons: [...new Set(errs)], plan: null };
  const plan = { sagaId, powerSchema: POWER_SCHEMA,
    steps: steps.map((s) => ({ stepId: s.stepId, intent: s.entry.intent,
      compensationIntent: s.entry.compensationIntent, idempotencyKey: s.idempotencyKey,
      entry: clone(s.entry) })),
    compensationOrder: [...steps].reverse().map((s) => s.stepId) };
  plan.planHash = sha256(plan);
  return { ok: true, reasons: [], plan };
}

function validateSagaPlan(plan) {
  if (!plan || typeof plan !== "object" || !isStr(plan.sagaId)) return "saga_plan_invalid";
  const { planHash, ...rest } = plan;
  if (planHash !== sha256(rest)) return "saga_plan_hash_mismatch";
  const replanned = planSaga(plan.sagaId, plan.steps.map((s) => ({
    stepId: s.stepId, idempotencyKey: s.idempotencyKey, entry: s.entry })));
  if (!replanned.ok) return "saga_plan_invalid";
  if (stable(replanned.plan.compensationOrder) !== stable(plan.compensationOrder))
    return "saga_compensation_order_mismatch";
  return null;
}

export async function executeSaga(plan, hooks, journal = []) {
  const planErr = validateSagaPlan(plan);
  if (planErr) return { ok: false, status: "refused", reason: planErr, journal: [],
    compensated: [], pendingCompensation: [] };
  const { auditAppend, applyStep, compensateStep } = hooks ?? {};
  if (typeof auditAppend !== "function" || typeof applyStep !== "function" ||
      typeof compensateStep !== "function")
    return { ok: false, status: "refused", reason: "saga_hooks_required", journal: [],
      compensated: [], pendingCompensation: [] };
  const stepById = new Map(plan.steps.map((s) => [s.stepId, s]));
  const done = new Map(); const compensated = new Set(); const log = [];
  for (const j of journal) {
    const step = stepById.get(j?.stepId);
    if (!step || j.sagaId !== plan.sagaId || j.idempotencyKey !== step.idempotencyKey ||
        !["applied", "compensated"].includes(j.status))
      return { ok: false, status: "refused", reason: "saga_journal_mismatch", journal: log,
        compensated: [], pendingCompensation: [] };
    if (j.status === "applied") done.set(j.stepId, j);
    if (j.status === "compensated") compensated.add(j.stepId);
    log.push(j);
  }
  const conflict = [...compensated].filter((id) => done.has(id));
  if (conflict.length)
    return { ok: false, status: "refused", reason: "saga_journal_compensated_conflict",
      journal: log, compensated: [...compensated], pendingCompensation: conflict };
  const record = async (entry) => {
    if ((await auditAppend(entry)) !== true) throw new Error("audit_unavailable");
    log.push(entry);
  };
  const compensateAll = async (extraStepId = null) => {
    const pending = [];
    const order = [...plan.compensationOrder];
    if (extraStepId && !order.includes(extraStepId)) order.unshift(extraStepId);
    else if (extraStepId) { order.splice(order.indexOf(extraStepId), 1); order.unshift(extraStepId); }
    for (const priorId of order) {
      if ((!done.has(priorId) && priorId !== extraStepId) || compensated.has(priorId)) continue;
      const prior = stepById.get(priorId);
      try {
        await compensateStep(prior);
        await record({ sagaId: plan.sagaId, stepId: priorId, status: "compensated",
          idempotencyKey: prior.idempotencyKey, compensationIntent: prior.compensationIntent });
        compensated.add(priorId);
      } catch { pending.push(priorId); }
    }
    return pending;
  };
  for (const step of plan.steps) {
    if (done.has(step.stepId)) continue;
    try {
      await record({ sagaId: plan.sagaId, stepId: step.stepId, status: "intent",
        idempotencyKey: step.idempotencyKey });
    } catch {
      return { ok: false, status: "refused", reason: "audit_unavailable", journal: log,
        compensated: [...compensated], pendingCompensation: [] };
    }
    let applied = false;
    try {
      const result = await applyStep(step);
      applied = true;
      const entry = { sagaId: plan.sagaId, stepId: step.stepId, status: "applied",
        idempotencyKey: step.idempotencyKey, resultHash: sha256(result ?? null) };
      await record(entry); done.set(step.stepId, entry);
    } catch {
      const pending = await compensateAll(applied ? step.stepId : step.stepId);
      return { ok: false, status: pending.length ? "compensation_failed" : "compensated",
        reason: `step_failed:${step.stepId}`, journal: log,
        compensated: [...compensated], pendingCompensation: pending };
    }
  }
  return { ok: true, status: "committed", reason: null, journal: log,
    compensated: [], pendingCompensation: [] };
}

// ---------- Crypto passport interface (Ed25519 pinned) ----------
export function passportClaims(sigil, realm, issuedAtMs, expiresAtMs, nowMs = issuedAtMs) {
  if (validatePowerSigil(sigil).length) throw new Error("sigil_invalid");
  if (sigil.struck || (isInt(sigil.revokedAtMs) && sigil.revokedAtMs <= nowMs))
    throw new Error("sigil_revoked");
  if (!isStr(realm) || (sigil.realms && !sigil.realms.includes(realm))) throw new Error("realm_out_of_scope");
  if (!isInt(issuedAtMs) || !isInt(expiresAtMs) || expiresAtMs <= issuedAtMs)
    throw new Error("passport_expiry_invalid");
  if (isInt(sigil.expiresAtMs) && expiresAtMs > sigil.expiresAtMs)
    throw new Error("passport_expiry_exceeds_sigil");
  return {
    schema: POWER_SCHEMA, kind: "sigil_passport", algorithm: "Ed25519",
    sigilId: sigil.sigilId, sigilKind: sigil.kind, realm,
    capabilities: [...sigil.capabilities],
    realms: sigil.realms ? [...sigil.realms] : [realm],
    intents: sigil.intents ? [...sigil.intents] : null,
    limits: sigil.limits ? { ...sigil.limits } : null,
    approvalTier: sigil.approvalTier ?? "none",
    parentSigilId: sigil.parentSigilId ?? null,
    revocationEpoch: sigil.revocationEpoch ?? 0,
    issuedAtMs, expiresAtMs,
  };
}
export function signPassport(claims, privateKey) {
  if (privateKey?.asymmetricKeyType !== "ed25519") throw new Error("ed25519_key_required");
  const body = stable(claims);
  return { claims, signature: cryptoSign(null, Buffer.from(body), privateKey).toString("base64url"),
    claimsHash: sha256(body) };
}
export function verifyPassport(passport, publicKey, opts = {}) {
  const { realm, nowMs, minRevocationEpoch, maxClockSkewMs = 120000 } = opts;
  if (!isInt(nowMs)) return { ok: false, reason: "now_invalid" };
  if (!isInt(minRevocationEpoch)) return { ok: false, reason: "min_revocation_epoch_required" };
  if (!isInt(maxClockSkewMs)) return { ok: false, reason: "clock_skew_limit_invalid" };
  if (publicKey?.asymmetricKeyType !== "ed25519") return { ok: false, reason: "ed25519_key_required" };
  const c = passport?.claims;
  if (!c || c.schema !== POWER_SCHEMA || c.kind !== "sigil_passport" || c.algorithm !== "Ed25519" ||
      !isStr(c.sigilId) || !SIGIL_KINDS.includes(c.sigilKind) || !isStr(c.realm) ||
      !isStrArr(c.capabilities) || !isStrArr(c.realms) || !c.realms.includes(c.realm) ||
      (c.intents !== null && !isStrArr(c.intents)) ||
      !APPROVAL_TIERS.includes(c.approvalTier) || !isInt(c.revocationEpoch) ||
      !isInt(c.issuedAtMs) || !isInt(c.expiresAtMs) || c.expiresAtMs <= c.issuedAtMs)
    return { ok: false, reason: "passport_claims_invalid" };
  if (sha256(stable(c)) !== passport.claimsHash) return { ok: false, reason: "passport_hash_mismatch" };
  let valid = false;
  try { valid = cryptoVerify(null, Buffer.from(stable(c)), publicKey,
    Buffer.from(passport.signature, "base64url")); } catch { valid = false; }
  if (!valid) return { ok: false, reason: "passport_signature_invalid" };
  if (realm && !c.realms.includes(realm)) return { ok: false, reason: "passport_realm_out_of_scope" };
  if (c.issuedAtMs - nowMs > maxClockSkewMs) return { ok: false, reason: "passport_clock_skew_future" };
  if (c.expiresAtMs <= nowMs) return { ok: false, reason: "passport_expired" };
  if (c.revocationEpoch < minRevocationEpoch) return { ok: false, reason: "passport_stale_revocation_epoch" };
  return { ok: true, reason: null, claims: c };
}
// Bind a verified passport to one cast envelope; mismatch refuses.
export function passportBindsCast(claims, envelope, entry) {
  if (!claims || claims.sigilId !== envelope?.sigilId) return "passport_sigil_mismatch";
  if (!claims.realms.includes(envelope.realm)) return "passport_realm_out_of_scope";
  if (claims.intents && !claims.intents.includes(envelope.intent)) return "passport_intent_out_of_scope";
  const needed = entry?.capabilities?.length ? entry.capabilities : [envelope.intent];
  if (!subset(needed, claims.capabilities)) return "passport_capability_missing";
  if (claims.limits?.perCastCents !== undefined && envelope.costCents > claims.limits.perCastCents)
    return "passport_per_cast_limit_exceeded";
  return null;
}

// ---------- GPU / visual ring boundary ----------
export function visualRingEvent(receipt, sequence) {
  if (!verifyReceipt(receipt)) throw new Error("receipt_unverified");
  if (!isInt(sequence) || sequence < 1) throw new Error("sequence_invalid");
  return Object.freeze({
    sequence, spellId: receipt.spellId, intent: receipt.intent,
    status: receipt.status, reason: receipt.reason ?? null,
    receiptHash: receipt.hash, authority: "cpu_kernel",
    advisory: true, canCommit: false, canOverrideRefusal: false,
    dropPolicy: "drop_visual_never_block_kernel",
  });
}
export class VisualRing {
  constructor(capacity = 256) {
    if (!isInt(capacity) || capacity < 1) throw new Error("ring_capacity_invalid");
    this.capacity = capacity; this.events = []; this.dropped = 0; this.seq = 0;
  }
  push(receipt) {
    const ev = visualRingEvent(receipt, ++this.seq);
    if (this.events.length >= this.capacity) { this.events.shift(); this.dropped++; }
    this.events.push(ev); return { ...ev };
  }
  readSince(sequence) {
    if (!isInt(sequence)) throw new Error("sequence_invalid");
    const missed = Math.max(0, this.seq - this.events.length - sequence);
    return { events: this.events.filter((e) => e.sequence > sequence).map((e) => ({ ...e })),
      missed, dropped: this.dropped };
  }
}
export function gpuVerdictDecision(receipt, gpuVerdict) {
  if (!verifyReceipt(receipt))
    return { decision: "receipt_unverified_refusal_stands", gpuVerdict: gpuVerdict ?? null, authority: "cpu_kernel" };
  if (receipt.status === "refused")
    return { decision: "refusal_stands", gpuVerdict: gpuVerdict ?? null, authority: "cpu_kernel" };
  return { decision: "kernel_receipt_stands", gpuVerdict: gpuVerdict ?? null, authority: "cpu_kernel" };
}

export { KERNEL_SCHEMA, stable, sha256 };
