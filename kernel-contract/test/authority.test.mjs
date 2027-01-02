import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  CommitAuthority, createRegistrySnapshot, verifyRegistrySnapshot,
  signApproval, verifyApproval, sha256Hex,
} from "../authority/authority.mjs";
import { SpellClient } from "../authority/sdk.mjs";

function fixture(overrides = {}) {
  const now = 1_800_000_000_000;
  const root = generateKeyPairSync("ed25519");
  const approver = generateKeyPairSync("ed25519");
  const snapshot = createRegistrySnapshot({
    epoch: 2, issuedAtMs: now,
    entries: [
      { sigilId: "sigil-agent", orgId: "org-1", kind: "agent", expiresAtMs: now + 86400000 },
      { sigilId: "sigil-revoked", orgId: "org-1", kind: "agent", expiresAtMs: now + 86400000 },
    ],
    revocations: [{ sigilId: "sigil-revoked", epoch: 2 }],
  }, root.privateKey);
  const authority = new CommitAuthority({
    policy: overrides.policy || (() => ({ allowed: true, policyVersion: "policy/1", reasons: [] })),
    registrySnapshot: overrides.snapshot || snapshot,
    rootPublicKey: root.publicKey,
    approvalKeys: new Map([["sigil-shop", approver.publicKey]]),
    minRegistryEpoch: overrides.minRegistryEpoch ?? 2,
    maxOutboxAttempts: overrides.maxOutboxAttempts ?? 3,
    now: () => now,
  });
  const client = new SpellClient(authority);
  const spell = (fields = {}) => client.buildSpell({
    spellId: "spell-1", orgId: "org-1", realm: "manufacturing", entityId: "quote-1",
    intent: "quote.draft", sigilId: "sigil-agent", idempotencyKey: "key-1",
    expectedVersion: 0, payload: { totalCents: 500 }, costCents: 500, ...fields,
  });
  return { now, root, approver, snapshot, authority, client, spell };
}

test("commit pins policy hash and receipt chain", async () => {
  const { client, spell } = fixture();
  const out = await client.cast(spell());
  assert.equal(out.status, "committed");
  assert.equal(out.receipt.newVersion, 1);
  assert.match(out.receipt.policyHash, /^[0-9a-f]{64}$/);
  assert.equal(out.receipt.prevReceiptHash, "genesis");
});

test("idempotent replay returns stored receipt, no second outbox", async () => {
  const { client, spell, authority } = fixture();
  await client.cast(spell());
  const replay = await client.cast(spell());
  assert.equal(replay.replayed, true);
  assert.equal(authority.outbox.length, 1);
});

test("same idempotency key with different payload conflicts", async () => {
  const { client, spell } = fixture();
  await client.cast(spell());
  const out = await client.cast(spell({ spellId: "spell-2", payload: { totalCents: 999 } }));
  assert.equal(out.status, "conflict");
  assert.deepEqual(out.reasons, ["idempotency_payload_conflict"]);
});

test("version conflict returns rebase hint and does not consume the key", async () => {
  const { client, spell } = fixture();
  await client.cast(spell());
  const stale = spell({ spellId: "spell-2", idempotencyKey: "key-2", expectedVersion: 0 });
  const conflict = await client.cast(stale);
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.currentVersion, 1);
  assert.match(conflict.rebaseHint, /same idempotencyKey/);
  const rebased = spell({ spellId: "spell-2", idempotencyKey: "key-2", expectedVersion: 1 });
  assert.equal((await client.cast(rebased)).status, "committed");
});

test("concurrent casts on one entity serialize, one wins", async () => {
  const { client, spell } = fixture();
  const [a, b] = await Promise.all([
    client.cast(spell()),
    client.cast(spell({ spellId: "spell-2", idempotencyKey: "key-2" })),
  ]);
  assert.deepEqual([a.status, b.status].sort(), ["committed", "conflict"]);
});

test("different entities do not block each other", async () => {
  const { client, spell } = fixture();
  const [a, b] = await Promise.all([
    client.cast(spell()),
    client.cast(spell({ spellId: "spell-2", idempotencyKey: "key-2", entityId: "quote-2" })),
  ]);
  assert.equal(a.status, "committed");
  assert.equal(b.status, "committed");
});

test("policy denial rejects before lock and pins policy hash", async () => {
  const { client, spell, authority } = fixture({
    policy: () => ({ allowed: false, policyVersion: "policy/9", reasons: ["quota"] }),
  });
  const out = await client.cast(spell());
  assert.equal(out.status, "rejected");
  assert.match(out.policyHash, /^[0-9a-f]{64}$/);
  assert.equal(authority.state.size, 0);
});

test("exact approval requires a valid bound signature", async () => {
  const { client, spell, approver, now } = fixture();
  const unsigned = spell({ approvalTier: "exact" });
  assert.equal((await client.cast(unsigned)).status, "rejected");
  const signed = spell({ approvalTier: "exact" });
  client.approve(signed, "sigil-shop", approver.privateKey, now + 3600000);
  assert.equal((await client.cast(signed)).status, "committed");
});

test("approval signature cannot be replayed onto another spell", async () => {
  const { client, spell, approver, now } = fixture();
  const first = spell({ approvalTier: "exact" });
  client.approve(first, "sigil-shop", approver.privateKey, now + 3600000);
  const second = spell({ spellId: "spell-2", idempotencyKey: "key-2", approvalTier: "exact" });
  second.approval = first.approval;
  const out = await client.cast(second);
  assert.equal(out.status, "rejected");
  assert.ok(out.reasons.some((r) => r.startsWith("approval_binding_")));
});

test("expired approval refuses", () => {
  const { approver, now } = fixture();
  const approval = signApproval({
    spellId: "s", intent: "i", sigilId: "a", approverSigilId: "sigil-shop",
    orgId: "org-1", realm: "r", entityId: "e", payloadHash: sha256Hex({}),
    costCents: 1, expectedVersion: 0, idempotencyKey: "k", expiresAtMs: now - 1,
  }, approver.privateKey);
  const check = verifyApproval(approval, approver.publicKey, {}, now);
  assert.equal(check.ok, false);
  assert.ok(check.reasons.includes("approval_expired"));
});

test("registry snapshot tamper and stale epoch refuse", async () => {
  const { snapshot, root, client, spell } = fixture();
  const tampered = structuredClone(snapshot);
  tampered.entries[0].orgId = "org-evil";
  assert.equal(verifyRegistrySnapshot(tampered, root.publicKey).ok, false);
  const stale = fixture({ minRegistryEpoch: 3 });
  assert.equal((await stale.client.cast(stale.spell())).status, "rejected");
  assert.equal((await client.cast(spell())).status, "committed");
});

test("revoked and cross-org sigils refuse", async () => {
  const { client, spell } = fixture();
  assert.deepEqual((await client.cast(spell({ sigilId: "sigil-revoked" }))).reasons, ["sigil_revoked"]);
  assert.deepEqual((await client.cast(spell({ orgId: "org-2" }))).reasons, ["sigil_org_mismatch"]);
});

test("payload hash mismatch refuses", async () => {
  const { client, spell } = fixture();
  const bad = spell();
  bad.payload = { totalCents: 1 };
  assert.deepEqual((await client.cast(bad)).reasons, ["payload_hash_mismatch"]);
});

test("outbox relay delivers target keys and retries with backoff", async () => {
  const { client, spell, authority } = fixture();
  await client.cast(spell({ outboxTopics: ["realm.mutation", "audit.kernel_log"] }));
  let calls = 0;
  const first = await client.relay(async () => { calls += 1; if (calls === 1) throw new Error("down"); });
  assert.deepEqual(first.map((r) => r.status).sort(), ["dispatched", "retry_scheduled"]);
  assert.equal(authority.outbox[0].attempts, 1);
  assert.ok(authority.outbox[0].availableAtMs > authority.now());
});

test("terminal outbox failure dead-letters and queues compensation", async () => {
  const { client, spell, authority } = fixture({ maxOutboxAttempts: 1 });
  await client.cast(spell({ compensationIntent: "quote.discard" }));
  const out = await client.relay(async () => { throw new Error("down"); });
  assert.equal(out[0].status, "dead_letter");
  assert.equal(authority.outbox.at(-1).topic, "spell.compensate");
  assert.equal(authority.outbox.at(-1).payload.compensationIntent, "quote.discard");
});
