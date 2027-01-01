// Canonical Primordia kernel contract v1. Zero domain code, zero dependencies.
// Clients: Manufactor (manufacturing intents), Spellwright realms (world
// intents), local spell server. Optional modules (registry, consensus,
// payments, hsm) live outside core and are not imported here.
import { createHash } from "node:crypto";

export const KERNEL_SCHEMA = "primordia.kernel/1";
export const SIGIL_KINDS = ["person", "agent", "shop", "estimator", "machine", "god", "part"];
export const REVERSIBILITY = ["reversible", "irreversible"];
export const APPROVAL_TIERS = ["none", "earned", "exact", "exact_second"];

export function stable(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
}
export const sha256 = (v) => createHash("sha256").update(typeof v === "string" ? v : stable(v)).digest("hex");

const isStr = (v) => typeof v === "string" && v.length > 0;
const isInt = (v) => Number.isInteger(v) && v >= 0;

export function validateGrimoireEntry(e) {
  const errs = [];
  if (!e || typeof e !== "object") return ["entry_not_object"];
  if (!isStr(e.intent)) errs.push("intent_required");
  if (!isInt(e.version) || e.version < 1) errs.push("version_required");
  if (!REVERSIBILITY.includes(e.reversibility)) errs.push("reversibility_required");
  if (e.reversibility === "reversible" && !isStr(e.compensationIntent)) errs.push("reversible_needs_compensation");
  if (e.reversibility === "irreversible") {
    if (e.compensationIntent) errs.push("irreversible_has_no_compensation");
    if (!["exact", "exact_second"].includes(e.approvalTier)) errs.push("irreversible_needs_exact_approval");
    if (!e.limits || !isInt(e.limits.cumulativeCents)) errs.push("irreversible_needs_cumulative_limit");
  }
  if (e.approvalTier && !APPROVAL_TIERS.includes(e.approvalTier)) errs.push("approval_tier_unknown");
  if (e.limits) {
    if (e.limits.perCastCents !== undefined && !isInt(e.limits.perCastCents)) errs.push("per_cast_limit_invalid");
    if (e.limits.cumulativeCents !== undefined && !isInt(e.limits.cumulativeCents)) errs.push("cumulative_limit_invalid");
    if (isInt(e.limits.perCastCents) && isInt(e.limits.cumulativeCents) && e.limits.perCastCents > e.limits.cumulativeCents)
      errs.push("per_cast_exceeds_cumulative");
  }
  if (!Array.isArray(e.capabilities)) errs.push("capabilities_required");
  return errs;
}

export function validateEnvelope(env) {
  const errs = [];
  if (!env || typeof env !== "object") return ["envelope_not_object"];
  if (env.schema !== KERNEL_SCHEMA) errs.push("schema_mismatch");
  for (const f of ["spellId", "intent", "sigilId", "realm", "idempotencyKey"]) if (!isStr(env[f])) errs.push(`${f}_required`);
  if (!isInt(env.intentVersion) || env.intentVersion < 1) errs.push("intentVersion_required");
  if (!isInt(env.expectedVersion)) errs.push("expectedVersion_required");
  if (!isStr(env.payloadHash)) errs.push("payloadHash_required");
  if (env.costCents !== undefined && !isInt(env.costCents)) errs.push("costCents_invalid");
  return errs;
}

export function validateSigil(s) {
  const errs = [];
  if (!s || typeof s !== "object") return ["sigil_not_object"];
  if (!isStr(s.sigilId)) errs.push("sigilId_required");
  if (!SIGIL_KINDS.includes(s.kind)) errs.push("kind_unknown");
  if (!Array.isArray(s.capabilities)) errs.push("capabilities_required");
  if (s.struck !== undefined && typeof s.struck !== "boolean") errs.push("struck_invalid");
  return errs;
}

// Cumulative law: repetition under a per-cast cap must still refuse.
export function checkLimits(entry, costCents, priorCommittedCents) {
  const cost = costCents ?? 0;
  if (entry.limits?.perCastCents !== undefined && cost > entry.limits.perCastCents) return "per_cast_limit_exceeded";
  if (entry.limits?.cumulativeCents !== undefined && priorCommittedCents + cost > entry.limits.cumulativeCents)
    return "cumulative_limit_exceeded";
  return null;
}

export function receiptHash(receipt) {
  const { hash, ...rest } = receipt;
  return sha256(rest);
}
export function sealReceipt(receipt) {
  return { ...receipt, schema: KERNEL_SCHEMA, hash: receiptHash({ ...receipt, schema: KERNEL_SCHEMA }) };
}
export function verifyReceipt(receipt) {
  return receipt?.schema === KERNEL_SCHEMA && receipt.hash === receiptHash(receipt);
}
// Exact replay: same idempotency key + same payload hash returns stored
// receipt; same key + different payload is a conflict refusal.
export function replayDecision(stored, envelope) {
  if (!stored) return "execute";
  return stored.payloadHash === envelope.payloadHash ? "replay_stored" : "idempotency_conflict";
}
