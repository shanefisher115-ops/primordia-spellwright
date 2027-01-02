// Hostile suite. Runs against the installed tarball only.
// Deterministic result lines: name=result. No timestamps, no random ids.
import {
  Kernel, Cluster, makePassportKeys, signPassport, verifyPassport,
  guardPaymentKey, outboxDeadLetter, ringCannotOverride, sha256,
} from "@primordia/spell-sdk-outside-builder";

const lines = [];
const check = (name, result) => lines.push(`${name}=${result}`);

const kernel = new Kernel({ grimoireVersion: 2 });
const parent = { sigilId: "sigil-shop", capabilities: ["quote.draft", "quote.approve"] };
check("registry-register", kernel.registerSigil(parent).ok ? "ok" : "fail");
check("registry-conflict", kernel.registerSigil({ sigilId: "sigil-shop", capabilities: ["escrow.release"] }).reason);

const base = {
  intent: "quote.draft", sigilId: "sigil-shop", grimoireVersion: 2,
  expectedVersion: 0, payload: { quoteId: "q1", totalCents: 900 }, nowMs: 1000,
};
const first = kernel.cast({ ...base, spellId: "s1", nonce: "n1", idempotencyKey: "k1" });
check("earned-cast", first.status);
check("idempotency-replay", kernel.cast({ ...base, spellId: "s1", nonce: "n1", idempotencyKey: "k1" }).replayed ? "replayed" : "fail");
check("idempotency-payload-conflict",
  kernel.cast({ ...base, spellId: "s1b", nonce: "n1b", idempotencyKey: "k1", payload: { quoteId: "qX" } }).reason);
check("no-earned-sigil",
  kernel.cast({ ...base, spellId: "s2", sigilId: "sigil-ghost", nonce: "n2", idempotencyKey: "k2", expectedVersion: 1 }).reason);
check("nonce-replay",
  kernel.cast({ ...base, spellId: "s3", nonce: "n1", idempotencyKey: "k3", expectedVersion: 1 }).reason);
check("stale-grimoire",
  kernel.cast({ ...base, spellId: "s4", nonce: "n4", idempotencyKey: "k4", expectedVersion: 1, grimoireVersion: 1 }).reason);
check("version-conflict",
  kernel.cast({ ...base, spellId: "s5", nonce: "n5", idempotencyKey: "k5", expectedVersion: 0 }).reason);
check("approval-replay",
  kernel.cast({ ...base, spellId: "s6", nonce: "n6", idempotencyKey: "k6", expectedVersion: 1,
    approval: { spellId: "other-spell", expiresAtMs: 9999 } }).reason);
check("approval-expired",
  kernel.cast({ ...base, spellId: "s7", nonce: "n7", idempotencyKey: "k7", expectedVersion: 1,
    approval: { spellId: "s7", expiresAtMs: 500 } }).reason);
check("cumulative-limit",
  kernel.cast({ ...base, spellId: "s8", nonce: "n8", idempotencyKey: "k8", expectedVersion: 1,
    costCents: 5000, cumulativeLimitCents: 3000 }).reason);
check("delegation-widening",
  kernel.attenuate(parent, { sigilId: "sigil-agent", capabilities: ["quote.draft", "escrow.release"] }).reason);
kernel.revokeSigil("sigil-shop");
check("revoked-sigil",
  kernel.cast({ ...base, spellId: "s9", nonce: "n9", idempotencyKey: "k9", expectedVersion: 1 }).reason);
check("refusals-recorded", kernel.audit.filter((e) => e.status === "refused").length >= 8 ? "recorded" : "fail");
check("audit-chain-valid", kernel.verifyAudit().ok ? "ok" : "fail");
kernel.audit[0] = { ...kernel.audit[0], status: "refused" };
check("audit-edit-caught", kernel.verifyAudit().reason);

const { publicKey, privateKey } = makePassportKeys();
const passport = signPassport({ sigilId: "sigil-shop", realm: "manufacturing" }, privateKey);
check("passport-valid", verifyPassport(passport, publicKey) ? "verified" : "fail");
const tampered = { ...passport, claims: { sigilId: "sigil-shop", realm: "escrow" } };
check("passport-tamper", verifyPassport(tampered, publicKey) ? "fail" : "refused");

const cluster = new Cluster(3);
check("majority-write", cluster.write({ spellId: "c1" }, 2).ok ? "committed" : "fail");
check("minority-cannot-write", cluster.write({ spellId: "c2" }, 1).reason);
const healed = cluster.heal();
check("heal-truncates-bad-entry", healed.truncated === 1 ? "truncated" : "fail");
check("restart-clean-recovery", cluster.restart().logHash === healed.logHash ? "clean" : "fail");

kernel.createEscrow("escrow-1");
check("escrow-release", kernel.releaseEscrow("escrow-1", "test-key").ok ? "released" : "fail");
check("escrow-double-release", kernel.releaseEscrow("escrow-1", "test-key").reason);
check("live-key-refused", guardPaymentKey("sk_" + "live" + "_FAKE0000000000").reason);
check("outbox-dead-letter-compensation",
  outboxDeadLetter({ spellId: "s1" }).compensationQueued ? "compensation-queued" : "fail");
check("ring-cannot-override-refusal",
  ringCannotOverride({ status: "refused" }).canOverrideRefusal === false ? "visual-only" : "fail");

for (const line of lines) console.log(line);
console.log(`checks=${lines.length}`);
console.log(`result-hash=${sha256(lines.join("\n"))}`);
const failures = lines.filter((l) => l.endsWith("=fail"));
console.log(failures.length === 0 ? `${lines.length}/${lines.length} ALL PASS` : `FAILURES ${failures.join(",")}`);
process.exit(failures.length === 0 ? 0 : 1);
