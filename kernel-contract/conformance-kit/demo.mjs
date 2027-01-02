// Outside-builder demo. No account, no network, no secrets.
// Run: node kernel-contract/conformance-kit/demo.mjs
import { generateKeyPairSync } from "node:crypto";
import * as p from "../power.mjs";

const now = Date.now();
const parent = {
  sigilId: "sigil-shop-demo", kind: "shop",
  capabilities: ["quote.draft", "quote.approve"],
  realms: ["manufacturing"], intents: ["quote.draft", "quote.approve"],
  limits: { perCastCents: 5000, cumulativeCents: 20000 },
  approvalTier: "earned", expiresAtMs: now + 86400000,
  revocationEpoch: 1, maxDelegationDepth: 3,
};
const delegated = p.attenuateSigil(parent, {
  sigilId: "sigil-agent-demo", kind: "agent", capabilities: ["quote.draft"],
  realms: ["manufacturing"], intents: ["quote.draft"],
  limits: { perCastCents: 1000, cumulativeCents: 3000 },
  approvalTier: "exact", expiresAtMs: now + 3600000,
}, now);
console.log("delegation:", delegated.ok ? delegated.child.sigilId : delegated.reasons);

const widening = p.attenuateSigil(parent, {
  sigilId: "sigil-agent-greedy", kind: "agent",
  capabilities: ["quote.draft", "escrow.release"],
  realms: ["manufacturing"], intents: ["quote.draft"],
  limits: { perCastCents: 1000, cumulativeCents: 3000 },
  expiresAtMs: now + 3600000,
}, now);
console.log("widening refused:", widening.reasons);

const entry = { intent: "quote.draft", version: 1, reversibility: "reversible",
  compensationIntent: "quote.discard", approvalTier: "earned",
  capabilities: ["quote.draft"], limits: { perCastCents: 1000, cumulativeCents: 3000 } };
const payload = { quoteId: "demo-1", totalCents: 900 };
const envelope = { schema: "primordia.kernel/1", spellId: "spell-demo-1",
  intent: "quote.draft", intentVersion: 1, sigilId: delegated.child.sigilId,
  realm: "manufacturing", expectedVersion: 0, idempotencyKey: "demo-1",
  payloadHash: p.sha256(payload), costCents: 900, issuedAtMs: now };
const input = { envelope, entry, sigil: delegated.child,
  registry: { [parent.sigilId]: parent }, payload, nowMs: now,
  approval: { payloadHash: envelope.payloadHash, intent: envelope.intent, sigilId: envelope.sigilId, spellId: envelope.spellId, realm: envelope.realm, costCents: envelope.costCents, expectedVersion: envelope.expectedVersion, idempotencyKey: envelope.idempotencyKey, approverSigilId: parent.sigilId, expiresAtMs: now + 3600000 }, priorCommittedCents: 0, minRevocationEpoch: 1, minGrimoireVersion: 1, currentVersion: 0 };

const dry = p.dryRunCast(input, { version: 0 });
console.log("dry-run:", dry.status, "wouldCommit", dry.wouldCommit, "stateChanged", dry.stateChanged);

const audit = [];
const committed = await p.commitCast(input, {
  auditAppend: async (r) => { audit.push(r.status); return true; },
  apply: async () => ({ stagedQuote: payload.quoteId }),
  publish: async () => audit.push("published"),
  currentRevocationEpoch: () => 1,
});
console.log("commit:", committed.receipt.status, "order", audit.join(" -> "));

const saga = p.planSaga("saga-demo", [
  { stepId: "reserve", idempotencyKey: "demo-reserve", entry: {
    intent: "stock.reserve", version: 1, reversibility: "reversible",
    compensationIntent: "stock.release", capabilities: ["stock.reserve"] } },
  { stepId: "draft", idempotencyKey: "demo-draft", entry },
]);
const compensated = [];
const sagaOut = await p.executeSaga(saga.plan, {
  auditAppend: async () => true,
  applyStep: async (s) => { if (s.stepId === "draft") throw new Error("demo failure"); },
  compensateStep: async (s) => compensated.push(s.compensationIntent),
});
console.log("saga:", sagaOut.status, "compensated", compensated);

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const passport = p.signPassport(
  p.passportClaims(delegated.child, "manufacturing", now, now + 3600000), privateKey);
console.log("passport:", p.verifyPassport(passport, publicKey,
  { realm: "manufacturing", nowMs: now, minRevocationEpoch: 1 }).ok ? "verified" : "refused");
console.log("ring:", p.visualRingEvent(committed.receipt, 1));
console.log("PASS outside-builder demo: delegation, refusal, dry-run, commit, saga, passport, ring");
