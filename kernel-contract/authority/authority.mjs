// Primordia spell commit authority, reference implementation.
//
// Law: policy and signatures are evaluated before any lock is taken.
// Postgres (schema.sql) is the single commit authority in production;
// CommitAuthority below is a local harness with the same semantics so the
// contract can be conformance-tested without a database. State, ledger and
// outbox change in one atomic step. Only a committed spell consumes its
// idempotency key, so a 409 conflict can be rebased and retried with the
// same key. Exactly-once delivery is never claimed: the outbox is
// at-least-once and every target receives a stable idempotency key.
import { createHash, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";

export function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(value[k])).join(",") + "}";
}

export function sha256Hex(value) {
  const text = typeof value === "string" ? value : canonicalize(value);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const APPROVAL_FIELDS = [
  "spellId", "intent", "sigilId", "approverSigilId", "orgId", "realm",
  "entityId", "payloadHash", "costCents", "expectedVersion",
  "idempotencyKey", "expiresAtMs",
];

export function signApproval(claims, privateKey) {
  for (const field of APPROVAL_FIELDS) {
    if (claims[field] === undefined) throw new Error("approval_missing_" + field);
  }
  const body = {};
  for (const field of APPROVAL_FIELDS) body[field] = claims[field];
  const signature = cryptoSign(null, Buffer.from(canonicalize(body), "utf8"), privateKey);
  return { ...body, signatureB64: signature.toString("base64") };
}

export function verifyApproval(approval, publicKey, expected, nowMs) {
  const reasons = [];
  if (!approval || typeof approval !== "object") return { ok: false, reasons: ["approval_missing"] };
  const body = {};
  for (const field of APPROVAL_FIELDS) {
    body[field] = approval[field];
    if (expected && expected[field] !== undefined && approval[field] !== expected[field]) {
      reasons.push("approval_binding_" + field);
    }
  }
  if (typeof approval.expiresAtMs !== "number" || approval.expiresAtMs <= nowMs) {
    reasons.push("approval_expired");
  }
  let signatureOk = false;
  try {
    signatureOk = cryptoVerify(
      null,
      Buffer.from(canonicalize(body), "utf8"),
      publicKey,
      Buffer.from(String(approval.signatureB64 || ""), "base64"),
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) reasons.push("approval_signature_invalid");
  return { ok: reasons.length === 0, reasons };
}

// Canonical registry: a root-signed snapshot. Entries are hash-chained so a
// hostile registry cannot quietly rewrite a root sigil, and revocations ride
// inside the signed snapshot under a monotonic epoch.
export function createRegistrySnapshot({ epoch, entries, revocations = [], issuedAtMs }, rootPrivateKey) {
  let prevHash = "genesis";
  const chained = entries.map((entry) => {
    const entryHash = sha256Hex({ prevHash, entry });
    const out = { ...entry, prevHash, entryHash };
    prevHash = entryHash;
    return out;
  });
  const body = { epoch, issuedAtMs, entries: chained, revocations, headHash: prevHash };
  const signature = cryptoSign(null, Buffer.from(canonicalize(body), "utf8"), rootPrivateKey);
  return { ...body, signatureB64: signature.toString("base64") };
}

export function verifyRegistrySnapshot(snapshot, rootPublicKey, { minEpoch = 0 } = {}) {
  const reasons = [];
  if (!snapshot || typeof snapshot !== "object") return { ok: false, reasons: ["registry_missing"] };
  const { signatureB64, ...body } = snapshot;
  let signatureOk = false;
  try {
    signatureOk = cryptoVerify(
      null,
      Buffer.from(canonicalize(body), "utf8"),
      rootPublicKey,
      Buffer.from(String(signatureB64 || ""), "base64"),
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) reasons.push("registry_signature_invalid");
  if (typeof snapshot.epoch !== "number" || snapshot.epoch < minEpoch) {
    reasons.push("registry_epoch_stale");
  }
  let prevHash = "genesis";
  for (const entry of snapshot.entries || []) {
    const { prevHash: claimedPrev, entryHash, ...rest } = entry;
    if (claimedPrev !== prevHash) reasons.push("registry_chain_broken");
    if (sha256Hex({ prevHash, entry: rest }) !== entryHash) reasons.push("registry_entry_tampered");
    prevHash = entryHash;
  }
  if (snapshot.headHash !== prevHash) reasons.push("registry_head_mismatch");
  return { ok: reasons.length === 0, reasons };
}

export function lookupSigil(snapshot, sigilId, nowMs) {
  const entry = (snapshot.entries || []).find((e) => e.sigilId === sigilId);
  if (!entry) return { ok: false, reasons: ["sigil_unknown"] };
  if ((snapshot.revocations || []).some((r) => r.sigilId === sigilId)) {
    return { ok: false, reasons: ["sigil_revoked"] };
  }
  if (typeof entry.expiresAtMs === "number" && entry.expiresAtMs <= nowMs) {
    return { ok: false, reasons: ["sigil_expired"] };
  }
  return { ok: true, entry };
}

export function evaluatePolicy(spell, policy) {
  const decision = policy(spell);
  const allowed = decision.allowed === true;
  const policyHash = sha256Hex({
    policyVersion: decision.policyVersion,
    spellDigest: sha256Hex({
      orgId: spell.orgId, realm: spell.realm, entityId: spell.entityId,
      intent: spell.intent, sigilId: spell.sigilId, payloadHash: spell.payloadHash,
      costCents: spell.costCents, expectedVersion: spell.expectedVersion,
    }),
    allowed,
    reasons: decision.reasons || [],
  });
  return { allowed, policyVersion: decision.policyVersion, policyHash, reasons: decision.reasons || [] };
}

const REQUIRED = ["spellId", "orgId", "realm", "entityId", "intent", "sigilId",
  "idempotencyKey", "expectedVersion", "payload", "payloadHash", "costCents"];

export class CommitAuthority {
  constructor({ policy, registrySnapshot, rootPublicKey, approvalKeys = new Map(),
    minRegistryEpoch = 0, maxOutboxAttempts = 5, now = () => Date.now() }) {
    this.policy = policy;
    this.registrySnapshot = registrySnapshot;
    this.rootPublicKey = rootPublicKey;
    this.approvalKeys = approvalKeys;
    this.minRegistryEpoch = minRegistryEpoch;
    this.maxOutboxAttempts = maxOutboxAttempts;
    this.now = now;
    this.state = new Map();
    this.ledger = new Map();
    this.attempts = [];
    this.outbox = [];
    this.locks = new Map();
    this.lastReceiptHash = "genesis";
    this.outboxSeq = 0;
  }

  scopedKey(spell) {
    return [spell.orgId, spell.realm, spell.entityId].join("\u0000");
  }

  async withScopedLock(key, fn) {
    const prior = this.locks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    this.locks.set(key, prior.then(() => current));
    await prior;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  reject(spell, status, reasons, extra = {}) {
    const attempt = { spellId: spell.spellId, status, reasons, atMs: this.now(), ...extra };
    this.attempts.push(attempt);
    return { status, reasons, ...extra };
  }

  async commit(spell) {
    for (const field of REQUIRED) {
      if (spell[field] === undefined) return this.reject(spell, "rejected", ["missing_" + field]);
    }
    if (sha256Hex(spell.payload) !== spell.payloadHash) {
      return this.reject(spell, "rejected", ["payload_hash_mismatch"]);
    }
    const nowMs = this.now();
    const registryCheck = verifyRegistrySnapshot(this.registrySnapshot, this.rootPublicKey,
      { minEpoch: this.minRegistryEpoch });
    if (!registryCheck.ok) return this.reject(spell, "rejected", registryCheck.reasons);
    const sigil = lookupSigil(this.registrySnapshot, spell.sigilId, nowMs);
    if (!sigil.ok) return this.reject(spell, "rejected", sigil.reasons);
    if (sigil.entry.orgId !== spell.orgId) {
      return this.reject(spell, "rejected", ["sigil_org_mismatch"]);
    }
    if (spell.approvalTier === "exact" || spell.approvalTier === "exact_plus_second") {
      const approverKey = this.approvalKeys.get(spell.approval?.approverSigilId);
      if (!approverKey) return this.reject(spell, "rejected", ["approver_key_unknown"]);
      const check = verifyApproval(spell.approval, approverKey, {
        spellId: spell.spellId, intent: spell.intent, sigilId: spell.sigilId,
        orgId: spell.orgId, realm: spell.realm, entityId: spell.entityId,
        payloadHash: spell.payloadHash, costCents: spell.costCents,
        expectedVersion: spell.expectedVersion, idempotencyKey: spell.idempotencyKey,
      }, nowMs);
      if (!check.ok) return this.reject(spell, "rejected", check.reasons);
    }
    const policy = evaluatePolicy(spell, this.policy);
    if (!policy.allowed) {
      return this.reject(spell, "rejected", ["policy_denied", ...policy.reasons],
        { policyHash: policy.policyHash, policyVersion: policy.policyVersion });
    }

    return this.withScopedLock(this.scopedKey(spell), async () => {
      const ledgerKey = spell.orgId + "\u0000" + spell.idempotencyKey;
      const prior = this.ledger.get(ledgerKey);
      if (prior) {
        if (prior.payloadHash !== spell.payloadHash) {
          return this.reject(spell, "conflict", ["idempotency_payload_conflict"],
            { currentVersion: prior.newVersion });
        }
        return { status: "committed", replayed: true, receipt: prior.receipt };
      }
      const stateKey = this.scopedKey(spell);
      const current = this.state.get(stateKey) || { version: 0, state: null };
      if (current.version !== spell.expectedVersion) {
        return this.reject(spell, "conflict", ["version_conflict"], {
          currentVersion: current.version,
          currentState: current.state,
          rebaseHint: "re-read state at version " + current.version +
            ", rebase the spell, retry with expectedVersion " + current.version +
            " and the same idempotencyKey",
        });
      }
      const newVersion = current.version + 1;
      const receiptBody = {
        spellId: spell.spellId, orgId: spell.orgId, realm: spell.realm,
        entityId: spell.entityId, intent: spell.intent, sigilId: spell.sigilId,
        idempotencyKey: spell.idempotencyKey, payloadHash: spell.payloadHash,
        baseVersion: current.version, newVersion,
        policyVersion: policy.policyVersion, policyHash: policy.policyHash,
        registryEpoch: this.registrySnapshot.epoch,
        grimoireVersion: spell.grimoireVersion ?? null,
        prevReceiptHash: this.lastReceiptHash, committedAtMs: this.now(),
      };
      const receipt = { ...receiptBody, receiptHash: sha256Hex(receiptBody) };
      this.state.set(stateKey, { version: newVersion, state: spell.nextState ?? spell.payload });
      this.ledger.set(ledgerKey, { payloadHash: spell.payloadHash, newVersion, receipt });
      for (const topic of spell.outboxTopics || ["realm.mutation"]) {
        this.outbox.push({
          outboxId: ++this.outboxSeq, spellId: spell.spellId, orgId: spell.orgId,
          topic, payload: spell.payload, status: "pending", attempts: 0,
          availableAtMs: this.now(), targetKey: spell.spellId + ":" + topic,
          compensationIntent: spell.compensationIntent || null,
        });
      }
      this.lastReceiptHash = receipt.receiptHash;
      return { status: "committed", replayed: false, receipt };
    });
  }

  // At-least-once relay. Claiming mirrors FOR UPDATE SKIP LOCKED: a claimed
  // row is invisible to other relay passes until it resolves.
  async relayOnce(handler, { limit = 10 } = {}) {
    const nowMs = this.now();
    const claimed = [];
    for (const row of this.outbox) {
      if (claimed.length >= limit) break;
      if (row.status === "pending" && row.availableAtMs <= nowMs && !row.claimedBy) {
        row.claimedBy = "relay";
        claimed.push(row);
      }
    }
    const results = [];
    for (const row of claimed) {
      try {
        await handler({ topic: row.topic, payload: row.payload, targetKey: row.targetKey, spellId: row.spellId });
        row.status = "dispatched";
        row.dispatchedAtMs = this.now();
        results.push({ outboxId: row.outboxId, status: "dispatched" });
      } catch {
        row.attempts += 1;
        if (row.attempts >= this.maxOutboxAttempts) {
          row.status = "dead_letter";
          if (row.compensationIntent) {
            this.outbox.push({
              outboxId: ++this.outboxSeq, spellId: row.spellId, orgId: row.orgId,
              topic: "spell.compensate", payload: { compensationIntent: row.compensationIntent, failedTopic: row.topic },
              status: "pending", attempts: 0, availableAtMs: this.now(),
              targetKey: row.spellId + ":spell.compensate:" + row.topic,
              compensationIntent: null,
            });
          }
          results.push({ outboxId: row.outboxId, status: "dead_letter" });
        } else {
          row.availableAtMs = this.now() + Math.min(60000, 1000 * 2 ** row.attempts);
          results.push({ outboxId: row.outboxId, status: "retry_scheduled", attempts: row.attempts });
        }
      } finally {
        delete row.claimedBy;
      }
    }
    return results;
  }
}
