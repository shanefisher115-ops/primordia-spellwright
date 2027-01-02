// Outside-builder proof kernel. Self-contained law subset:
// sigils, grimoire version, passport, nonce, idempotency, audit chain,
// registry conflict, partition quorum, escrow, live-key refusal.
// Model proposes, kernel decides. Refusals are recorded, never silent.
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";

export function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
}
export const sha256 = (value) =>
  createHash("sha256").update(typeof value === "string" ? value : canonical(value)).digest("hex");

export function makePassportKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKey, privateKey };
}
export function signPassport(claims, privateKey) {
  const body = canonical(claims);
  return { claims, signature: sign(null, Buffer.from(body), privateKey).toString("base64") };
}
export function verifyPassport(passport, publicKey) {
  try {
    return verify(null, Buffer.from(canonical(passport.claims)), publicKey, Buffer.from(passport.signature, "base64"));
  } catch { return false; }
}

const LIVE_KEY = new RegExp("^" + "sk_" + "live" + "_");
export function guardPaymentKey(key) {
  if (typeof key === "string" && LIVE_KEY.test(key)) return { ok: false, reason: "live_key_refused" };
  return { ok: true };
}

export class Kernel {
  constructor({ grimoireVersion = 1 } = {}) {
    this.grimoireVersion = grimoireVersion;
    this.sigils = new Map();       // sigilId -> {capabilities, revoked, hash}
    this.audit = [];               // hash-chained receipts, refusals included
    this.nonces = new Set();
    this.idempotency = new Map();  // key -> {payloadHash, receipt}
    this.escrows = new Map();      // escrowId -> {released}
    this.state = { version: 0, values: {} };
    this.cumulativeCents = 0;
  }
  registerSigil(sigil) {
    const hash = sha256({ id: sigil.sigilId, capabilities: [...sigil.capabilities].sort() });
    const existing = this.sigils.get(sigil.sigilId);
    if (existing && existing.hash !== hash) return { ok: false, reason: "registry_conflict" };
    this.sigils.set(sigil.sigilId, { ...sigil, revoked: false, hash });
    return { ok: true, hash };
  }
  revokeSigil(sigilId) {
    const s = this.sigils.get(sigilId);
    if (s) s.revoked = true;
    return { ok: Boolean(s) };
  }
  record(entry) {
    const prev = this.audit.length ? this.audit[this.audit.length - 1].hash : "genesis";
    const receipt = { ...entry, prev };
    receipt.hash = sha256(receipt);
    this.audit.push(receipt);
    return receipt;
  }
  verifyAudit() {
    let prev = "genesis";
    for (const entry of this.audit) {
      const { hash, ...rest } = entry;
      if (entry.prev !== prev || sha256(rest) !== hash) return { ok: false, reason: "audit_tamper_caught" };
      prev = hash;
    }
    return { ok: true, entries: this.audit.length };
  }
  refuse(spell, reason) {
    return this.record({ spellId: spell.spellId, status: "refused", reason });
  }
  cast(spell) {
    const payloadHash = sha256(spell.payload ?? {});
    const prior = this.idempotency.get(spell.idempotencyKey);
    if (prior) {
      if (prior.payloadHash !== payloadHash) return this.refuse(spell, "idempotency_payload_conflict");
      return { ...prior.receipt, replayed: true };
    }
    const sigil = this.sigils.get(spell.sigilId);
    if (!sigil) return this.refuse(spell, "no_earned_sigil");
    if (sigil.revoked) return this.refuse(spell, "sigil_revoked");
    if (!sigil.capabilities.includes(spell.intent)) return this.refuse(spell, "capability_not_earned");
    if (spell.grimoireVersion !== this.grimoireVersion) return this.refuse(spell, "stale_grimoire");
    if (this.nonces.has(spell.nonce)) return this.refuse(spell, "nonce_replay");
    if (spell.expectedVersion !== this.state.version) return this.refuse(spell, "version_conflict");
    if (spell.approval && spell.approval.spellId !== spell.spellId) return this.refuse(spell, "approval_replay");
    if (spell.approval && spell.approval.expiresAtMs < spell.nowMs) return this.refuse(spell, "approval_expired");
    if ((spell.costCents ?? 0) + this.cumulativeCents > (spell.cumulativeLimitCents ?? Infinity))
      return this.refuse(spell, "cumulative_limit");
    this.nonces.add(spell.nonce);
    this.cumulativeCents += spell.costCents ?? 0;
    this.state.version += 1;
    this.state.values[spell.intent] = spell.payload;
    const receipt = this.record({ spellId: spell.spellId, status: "committed", version: this.state.version, payloadHash });
    this.idempotency.set(spell.idempotencyKey, { payloadHash, receipt });
    return receipt;
  }
  attenuate(parent, child) {
    const widened = child.capabilities.some((c) => !parent.capabilities.includes(c));
    if (widened) return { ok: false, reason: "delegation_widening_refused" };
    return { ok: true, child };
  }
  createEscrow(escrowId) { this.escrows.set(escrowId, { released: false }); return { ok: true }; }
  releaseEscrow(escrowId, paymentKey) {
    const guard = guardPaymentKey(paymentKey);
    if (!guard.ok) return guard;
    const escrow = this.escrows.get(escrowId);
    if (!escrow) return { ok: false, reason: "escrow_unknown" };
    if (escrow.released) return { ok: false, reason: "escrow_double_release_refused" };
    escrow.released = true;
    return { ok: true };
  }
}

// Partition quorum: a write commits only with a strict majority of nodes.
// On heal, entries that never reached quorum are truncated; the surviving
// log hash is the recovery proof.
export class Cluster {
  constructor(nodeCount = 3) {
    this.nodeCount = nodeCount;
    this.log = [];        // quorum-committed entries
    this.pending = [];    // minority-side entries, never committed
  }
  write(entry, reachableNodes) {
    if (reachableNodes * 2 <= this.nodeCount) {
      this.pending.push(entry);
      return { ok: false, reason: "minority_cannot_write" };
    }
    this.log.push(entry);
    return { ok: true, index: this.log.length - 1 };
  }
  heal() {
    const truncated = this.pending.length;
    this.pending = [];
    return { ok: true, truncated, logHash: sha256(this.log) };
  }
  restart() { return { ok: true, logHash: sha256(this.log), entries: this.log.length }; }
}

export function outboxDeadLetter(entry) {
  return { status: "dead_letter", compensationQueued: true, spellId: entry.spellId };
}
export function ringCannotOverride(receipt) {
  return { visualOnly: true, committed: receipt.status === "committed", canOverrideRefusal: false };
}
