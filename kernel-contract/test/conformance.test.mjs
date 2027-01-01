import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as k from "../core.mjs";

const v = JSON.parse(readFileSync(new URL("../vectors/golden-v1.json", import.meta.url)));

test("golden envelope and receipts verify exact hash", () => {
  assert.deepEqual(k.validateEnvelope(v.envelope), []);
  for (const r of v.receipts) assert.equal(k.verifyReceipt(r), true);
  assert.equal(v.receipts[1].prevHash, v.receipts[0].hash);
  const tampered = { ...v.receipts[0], charge: 99 };
  assert.equal(k.verifyReceipt(tampered), false);
});

test("grimoire reversibility law", () => {
  for (const e of v.grimoireEntries) assert.deepEqual(k.validateGrimoireEntry(e), []);
  assert.ok(k.validateGrimoireEntry({ intent: "x", version: 1, reversibility: "reversible", capabilities: [] })
    .includes("reversible_needs_compensation"));
  assert.ok(k.validateGrimoireEntry({ intent: "x", version: 1, reversibility: "irreversible", capabilities: [], approvalTier: "earned", limits: { cumulativeCents: 1 } })
    .includes("irreversible_needs_exact_approval"));
  assert.ok(k.validateGrimoireEntry({ intent: "x", version: 1, reversibility: "irreversible", capabilities: [], approvalTier: "exact" })
    .includes("irreversible_needs_cumulative_limit"));
});

test("cumulative limit refuses repetition under per-cast cap", () => {
  const escrow = v.grimoireEntries[1];
  assert.equal(k.checkLimits(escrow, 10000, 0), null);
  assert.equal(k.checkLimits(escrow, 10000, 20000), "cumulative_limit_exceeded");
  assert.equal(k.checkLimits(escrow, 10001, 0), "per_cast_limit_exceeded");
});

test("sigil kinds union and replay decision", () => {
  for (const s of v.sigils) assert.deepEqual(k.validateSigil(s), []);
  assert.ok(k.validateSigil({ sigilId: "a", kind: "robot", capabilities: [] }).includes("kind_unknown"));
  assert.equal(k.replayDecision(null, v.envelope), "execute");
  assert.equal(k.replayDecision(v.receipts[0], v.envelope), "replay_stored");
  assert.equal(k.replayDecision(v.receipts[0], { ...v.envelope, payloadHash: "other" }), "idempotency_conflict");
});
