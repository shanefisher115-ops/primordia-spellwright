// Live Postgres conformance harness for kernel-contract/authority/schema.sql.
//
// This talks to a real Postgres server over separate connections. It is not
// an in-process fake: advisory locks, row locks and SKIP LOCKED only mean
// anything when parallel sessions contend on one server.
//
// The `pg` driver is imported lazily so the test file can skip cleanly when
// DATABASE_URL is absent, even before `npm install` has run in this folder.
import { readFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));

export function schemaPath() {
  return process.env.SPELL_SCHEMA_PATH
    || path.join(here, "..", "authority", "schema.sql");
}

export async function loadPg() {
  try {
    return (await import("pg")).default;
  } catch {
    throw new Error(
      "DATABASE_URL is set but the `pg` driver is not installed. " +
      "Run `npm install` in kernel-contract/postgres-conformance first.");
  }
}

export async function connect(pg, databaseUrl) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  return client;
}

export async function applySchema(client) {
  const sql = await readFile(schemaPath(), "utf8");
  await client.query(sql);
}

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

// One spell commit through the real commit_spell function. Defaults describe
// a first commit (expectedVersion 0) on a fresh entity; tests override the
// fields under test. Hashes are deterministic stand-ins: policy evaluation
// and signature verification happen in the kernel before this call, and the
// schema only pins their hashes into the receipt.
export function spellParams(overrides = {}) {
  const spellId = overrides.spellId || randomUUID();
  const payload = overrides.payload || { totalCents: 500 };
  return {
    spellId,
    orgId: overrides.orgId || `org-${randomUUID()}`,
    realm: overrides.realm || "manufacturing",
    entityId: overrides.entityId || "quote-1",
    intent: overrides.intent || "quote.draft",
    sigilId: overrides.sigilId || "sigil-agent",
    idempotencyKey: overrides.idempotencyKey || `key-${randomUUID()}`,
    expectedVersion: overrides.expectedVersion ?? 0,
    payload,
    payloadHash: overrides.payloadHash || sha256Hex(JSON.stringify(payload)),
    nextState: overrides.nextState || { status: "draft", totalCents: 500 },
    policyVersion: overrides.policyVersion || "policy/1",
    policyHash: overrides.policyHash || sha256Hex("policy/1"),
    registryEpoch: overrides.registryEpoch ?? 2,
    grimoireVersion: overrides.grimoireVersion ?? 1,
    prevReceiptHash: overrides.prevReceiptHash || "genesis",
    receiptHash: overrides.receiptHash || sha256Hex(`receipt:${spellId}`),
    receipt: overrides.receipt || { spellId, status: "committed" },
    outboxTopics: overrides.outboxTopics || ["realm.mutation"],
    compensationIntent: overrides.compensationIntent ?? "quote.void",
  };
}

const COMMIT_SQL = `select commit_spell(
  $1::uuid, $2, $3, $4, $5, $6, $7, $8::bigint, $9::jsonb, $10,
  $11::jsonb, $12, $13, $14::bigint, $15::bigint, $16, $17, $18::jsonb,
  $19::text[], $20) as result`;

export async function commitSpell(client, params) {
  const { rows } = await client.query(COMMIT_SQL, [
    params.spellId, params.orgId, params.realm, params.entityId,
    params.intent, params.sigilId, params.idempotencyKey,
    params.expectedVersion, JSON.stringify(params.payload),
    params.payloadHash, JSON.stringify(params.nextState),
    params.policyVersion, params.policyHash, params.registryEpoch,
    params.grimoireVersion, params.prevReceiptHash, params.receiptHash,
    JSON.stringify(params.receipt), params.outboxTopics,
    params.compensationIntent,
  ]);
  return rows[0].result;
}

// Relay claim, exactly the query documented at the end of schema.sql, plus
// an org filter so conformance runs sharing one database stay isolated.
// Run inside an explicit transaction to hold the row locks, as a real relay
// would between claiming and dispatching.
export async function claimOutbox(client, orgId, limit) {
  const { rows } = await client.query(
    `update spell_outbox
        set status = 'dispatched', dispatched_at = now()
      where outbox_id in (
        select outbox_id from spell_outbox
         where status = 'pending' and available_at <= now() and org_id = $1
         order by available_at, outbox_id
         for update skip locked
         limit $2)
      returning outbox_id, spell_id, topic, target_key`,
    [orgId, limit]);
  return rows;
}

// Terminal-failure step documented in schema.sql's relay comment. The schema
// stores the states (dead_letter / compensated, compensation_intent) but
// ships no function for this transition, so the relay owns it. This harness
// SQL is the reference shape; it never mutates realm_state out of band.
export async function deadLetterWithCompensation(client, outboxId) {
  const { rows } = await client.query(
    `with dead as (
       update spell_outbox
          set status = 'dead_letter', attempts = attempts + 1
        where outbox_id = $1 and status = 'pending'
        returning spell_id, org_id, compensation_intent, payload)
     insert into spell_outbox (spell_id, org_id, topic, payload, target_key)
     select spell_id, org_id, 'spell.compensate', payload,
            spell_id::text || ':spell.compensate'
       from dead
      where compensation_intent is not null
     returning outbox_id, spell_id, topic, target_key, status`,
    [outboxId]);
  return rows;
}
