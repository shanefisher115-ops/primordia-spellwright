// Achievement receipts and the hash-chained event log (content/docs/achievement-proofs.md).
import { createHash, randomBytes } from "node:crypto";
import { canonicalize } from "../public/js/seal.js";

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");
const GENESIS = sha256("mph-events-v1");
// Round-trip through JSON first so undefined fields hash the same before and after the event is stored.
const eventBody = ({ h, ...body }) => canonicalize(JSON.parse(JSON.stringify(body)));

// Links every event that hasn't been chained yet: h_i = sha256(h_{i-1} + ":" + JCS(event without h)).
// Returns the head. Rewriting or removing an earlier event changes every later hash.
export function chainEvents(state) {
  let prev = GENESIS;
  for (const e of state.events) {
    if (!e.h) e.h = sha256(`${prev}:${eventBody(e)}`);
    prev = e.h;
  }
  return "sha256:" + prev;
}

// Recomputes the whole chain and reports the first broken link, if any.
export function auditEvents(state) {
  let prev = GENESIS;
  for (let i = 0; i < state.events.length; i++) {
    const expected = sha256(`${prev}:${eventBody(state.events[i])}`);
    if (state.events[i].h !== expected) return { intact: false, brokenAt: i };
    prev = expected;
  }
  return { intact: true, head: "sha256:" + prev, length: state.events.length };
}

const message = digest => `mph-receipt-v1\n${digest}`;

export function issueReceipt({ keys, userRef, achievement, bindings, state, environment }) {
  const payload = {
    format: "mph.achievement-receipt/1",
    receiptId: "rcpt_" + randomBytes(12).toString("hex"),
    userRef,
    achievementId: achievement.id,
    rarity: achievement.rarity,
    evidenceLevel: achievement.evidence,
    conditionHash: "sha256:" + sha256(achievement.unlockCondition),
    bindings,
    eventLogHead: chainEvents(state),
    issuedAt: new Date().toISOString(),
    environment,
    keyId: keys.keyId,
  };
  const payloadDigest = "sha256:" + sha256(canonicalize(payload));
  return { payload, seal: { alg: "Ed25519", canonicalization: "JCS-RFC8785", payloadDigest, signature: keys.sign(message(payloadDigest)) } };
}

// Verifies a receipt without trusting anything in it except what it can recompute.
export function verifyReceipt(receipt, { keys, revoked, content }) {
  const p = receipt?.payload, s = receipt?.seal;
  const failures = [];
  const shape = Boolean(p && s && p.format === "mph.achievement-receipt/1" && s.alg === "Ed25519" && typeof s.signature === "string");
  if (!shape) return { valid: false, checks: { shape: false }, failures: ["Not an achievement receipt."] };
  const digest = "sha256:" + sha256(canonicalize(p));
  const ach = content.achById[p.achievementId];
  const checks = {
    shape,
    digest: digest === s.payloadDigest,
    signature: keys.verify(message(digest), s.signature),
    keyTrusted: p.keyId === keys.keyId,
    notRevoked: !revoked.has(p.receiptId),
    achievementExists: Boolean(ach),
    conditionCurrent: Boolean(ach) && "sha256:" + sha256(ach.unlockCondition) === p.conditionHash,
    production: p.environment === "production",
  };
  if (!checks.digest) failures.push("The receipt was changed after it was signed.");
  if (!checks.signature) failures.push("The signature doesn't match this server's receipt key.");
  if (!checks.keyTrusted) failures.push(`Unknown signing key ${p.keyId}.`);
  if (!checks.notRevoked) failures.push("This receipt has been revoked.");
  if (!checks.achievementExists) failures.push("The achievement no longer exists.");
  if (!checks.production) failures.push("Issued by a development server. Not valid as production proof.");
  // conditionCurrent is informational: content can change after issue without invalidating old receipts.
  const valid = checks.digest && checks.signature && checks.keyTrusted && checks.notRevoked && checks.achievementExists;
  return { valid, productionValid: valid && checks.production, checks, failures, receiptId: p.receiptId, achievementId: p.achievementId, userRef: p.userRef };
}
