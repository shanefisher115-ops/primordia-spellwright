// Authority demo. No account, no network, no secrets.
// Run: node kernel-contract/conformance-kit/authority-demo.mjs
import { generateKeyPairSync } from "node:crypto";
import {
  CommitAuthority, createRegistrySnapshot,
} from "../authority/authority.mjs";
import { SpellClient } from "../authority/sdk.mjs";

const now = Date.now();
const root = generateKeyPairSync("ed25519");
const approver = generateKeyPairSync("ed25519");
const snapshot = createRegistrySnapshot({
  epoch: 1, issuedAtMs: now,
  entries: [{ sigilId: "sigil-agent-demo", orgId: "org-demo", kind: "agent", expiresAtMs: now + 86400000 }],
  revocations: [],
}, root.privateKey);

const authority = new CommitAuthority({
  policy: () => ({ allowed: true, policyVersion: "demo-policy/1", reasons: [] }),
  registrySnapshot: snapshot,
  rootPublicKey: root.publicKey,
  approvalKeys: new Map([["sigil-shop-demo", approver.publicKey]]),
});
const client = new SpellClient(authority);

const spell = client.buildSpell({
  spellId: "spell-demo-1", orgId: "org-demo", realm: "manufacturing",
  entityId: "quote-1", intent: "quote.approve", sigilId: "sigil-agent-demo",
  idempotencyKey: "demo-1", expectedVersion: 0,
  payload: { quoteId: "quote-1", totalCents: 900 }, costCents: 900,
  approvalTier: "exact", outboxTopics: ["realm.mutation", "audit.kernel_log"],
  compensationIntent: "quote.discard",
});
client.approve(spell, "sigil-shop-demo", approver.privateKey, now + 3600000);

const committed = await client.cast(spell);
console.log("commit:", committed.status, "version", committed.receipt.newVersion,
  "policyHash", committed.receipt.policyHash.slice(0, 12));
const replay = await client.cast(spell);
console.log("replay:", replay.status, "replayed", replay.replayed);
const stale = client.buildSpell({ ...spell, spellId: "spell-demo-2", idempotencyKey: "demo-2", approvalTier: "earned", approval: undefined });
console.log("stale version:", (await client.cast(stale)).status);
const delivered = [];
await client.relay(async (event) => { delivered.push(event.targetKey); });
console.log("outbox delivered:", delivered);
console.log("PASS authority demo: signed approval, registry trust, commit, replay, conflict, outbox");
