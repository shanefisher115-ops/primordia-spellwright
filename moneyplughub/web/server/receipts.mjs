// Achievement receipts and the hash-chained event log (content/docs/achievement-proofs.md).
// The log is a Chronicle (primordia-spellwright/chronicle): it numbers each event and keeps who did
// it, what caused it and what it approves, which is how receiptStory answers where a receipt came from.
import { createHash, randomBytes } from "node:crypto";
import { canonicalize } from "../public/js/seal.js";
import { createChronicle, story } from "../../../chronicle/chronicle.mjs";

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");

// The event chain: h_i = sha256(h_{i-1} + ":" + JCS(event without h)), starting from sha256("mph-events-v1").
// Round-trip through JSON first so undefined fields hash the same before and after the event is stored.
export const journal = createChronicle({
  genesis: sha256("mph-events-v1"),
  hash: (prev, body) => sha256(`${prev}:${body}`),
  canonical: body => canonicalize(JSON.parse(JSON.stringify(body))),
});

// Links every event that hasn't been chained yet and returns the head.
// Rewriting or removing an earlier event changes every later hash.
export const chainEvents = state => "sha256:" + journal.seal(state.events);

// Recomputes the whole chain and reports the first broken link, if any.
export function auditEvents(state) {
  const audit = journal.audit(state.events);
  return audit.intact ? { ...audit, head: "sha256:" + audit.head } : audit;
}

// Where a receipt came from, read from the event log: who issued it, why, what caused it, who approved
// it and what it became. A receipt pins the log at its own unlock event (eventLogHead is that event's
// hash), so the link from receipt to history is the signed one. Events recorded before the log kept
// causes answer who and why only (recorded: false).
export function receiptStory({ state, userRef, achievementId, content }) {
  const receipt = state.receipts?.[achievementId];
  if (!receipt) return null;
  const p = receipt.payload, events = state.events, owner = "player:" + userRef;
  const pinned = events.findIndex(e => p.eventLogHead === "sha256:" + e.h && e.type === "achievement.unlocked" && e.id === achievementId);
  const s = pinned < 0 ? null : story(events, events[pinned].seq ?? pinned + 1, { owner });
  const line = ({ h, why, ...e }) => e;
  const issued = s?.effects.find(e => e.type === "receipt.issued" && e.receiptId === p.receiptId);
  const ach = content.achById[achievementId];
  return {
    receiptId: p.receiptId,
    achievementId,
    title: ach?.title ?? null,
    recorded: Boolean(issued),
    who: { issuedBy: issued?.actor ?? "server:" + p.keyId, issuedTo: owner, at: p.issuedAt },
    why: { condition: s?.why?.condition ?? ach?.unlockCondition ?? null, read: p.bindings, evidenceLevel: p.evidenceLevel },
    causedBy: (s?.causes ?? []).map(line),
    approvedBy: (s?.approvals ?? []).map(line),
    became: (s?.effects ?? []).filter(e => e !== issued).map(line),
    chain: auditEvents(state),
  };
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
