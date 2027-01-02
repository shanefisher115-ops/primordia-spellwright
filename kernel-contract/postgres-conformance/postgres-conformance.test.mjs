// Live Postgres conformance for kernel-contract/authority/schema.sql.
//
// Skips cleanly when DATABASE_URL is absent. When it is set, every test runs
// against that real server; point it at a disposable database only. Tests
// isolate themselves with a fresh org_id each, so the suite is repeatable
// against the same database without dropping tables.
//
//   cd kernel-contract/postgres-conformance
//   npm install
//   DATABASE_URL=postgres://user:pass@127.0.0.1:5432/spell_conformance npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  loadPg, connect, applySchema, spellParams, commitSpell,
  claimOutbox, deadLetterWithCompensation,
} from "./harness.mjs";

const DATABASE_URL = process.env.DATABASE_URL;
const live = DATABASE_URL ? {} : { skip: "DATABASE_URL not set; live Postgres conformance skipped" };

let pg;
let admin;
const openClients = [];

async function client() {
  const c = await connect(pg, DATABASE_URL);
  openClients.push(c);
  return c;
}

before(async () => {
  if (!DATABASE_URL) return;
  pg = await loadPg();
  admin = await client();
  await applySchema(admin);
});

after(async () => {
  for (const c of openClients) await c.end().catch(() => {});
});

async function counts(orgId) {
  const { rows } = await admin.query(
    `select
       (select count(*)::int from realm_state  where org_id = $1) as state,
       (select count(*)::int from spell_ledger where org_id = $1) as ledger,
       (select count(*)::int from spell_outbox where org_id = $1) as outbox,
       (select count(*)::int from spell_attempts where org_id = $1) as attempts`,
    [orgId]);
  return rows[0];
}

test("schema executes on a real server and is idempotent", live, async () => {
  await applySchema(admin); // second run must not error
  const { rows } = await admin.query(
    `select version() as version,
            to_regclass('realm_state') is not null as state_table,
            to_regclass('spell_ledger') is not null as ledger_table,
            to_regclass('spell_attempts') is not null as attempts_table,
            to_regclass('spell_outbox') is not null as outbox_table,
            to_regclass('sigil_registry_snapshots') is not null as registry_table,
            exists (select 1 from pg_proc where proname = 'commit_spell') as fn`);
  assert.match(rows[0].version, /^PostgreSQL /);
  for (const key of ["state_table", "ledger_table", "attempts_table",
                     "outbox_table", "registry_table", "fn"]) {
    assert.equal(rows[0][key], true, key);
  }
  console.log(`server: ${rows[0].version}`);
});

test("commit_spell writes state, ledger and outbox atomically", live, async () => {
  const orgId = `org-${randomUUID()}`;
  const out = await commitSpell(admin, spellParams({
    orgId, outboxTopics: ["realm.mutation", "audit.line"],
  }));
  assert.equal(out.status, "committed");
  assert.equal(out.replayed, false);
  assert.deepEqual(await counts(orgId),
    { state: 1, ledger: 1, outbox: 2, attempts: 0 });
  const { rows } = await admin.query(
    `select version, state from realm_state where org_id = $1`, [orgId]);
  assert.equal(Number(rows[0].version), 1);
  assert.equal(rows[0].state.status, "draft");
});

test("a failing commit rolls back state, ledger and outbox together", live, async () => {
  const orgId = `org-${randomUUID()}`;
  // Duplicate outbox topic violates unique (spell_id, topic) after the state
  // and ledger inserts inside commit_spell. Nothing may survive.
  await assert.rejects(
    commitSpell(admin, spellParams({
      orgId, outboxTopics: ["realm.mutation", "realm.mutation"],
    })),
    /duplicate key|unique/i);
  assert.deepEqual(await counts(orgId),
    { state: 0, ledger: 0, outbox: 0, attempts: 0 });
});

test("idempotent replay returns the stored receipt, no second commit", live, async () => {
  const orgId = `org-${randomUUID()}`;
  const params = spellParams({ orgId });
  const first = await commitSpell(admin, params);
  const replay = await commitSpell(admin, params);
  assert.equal(first.replayed, false);
  assert.equal(replay.status, "committed");
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, first.receipt);
  assert.deepEqual(await counts(orgId),
    { state: 1, ledger: 1, outbox: 1, attempts: 0 });
});

test("same idempotency key with a different payload conflicts", live, async () => {
  const orgId = `org-${randomUUID()}`;
  const params = spellParams({ orgId });
  await commitSpell(admin, params);
  const out = await commitSpell(admin, spellParams({
    orgId, idempotencyKey: params.idempotencyKey,
    payload: { totalCents: 999 }, expectedVersion: 1,
  }));
  assert.equal(out.status, "conflict");
  assert.deepEqual(out.reasons, ["idempotency_payload_conflict"]);
  assert.deepEqual(await counts(orgId),
    { state: 1, ledger: 1, outbox: 1, attempts: 0 });
  // Known gap, asserted so it cannot change silently: unlike a version
  // conflict, an idempotency payload conflict is returned to the caller but
  // not recorded in spell_attempts.
});

test("version conflict lands in attempts and the same key rebases", live, async () => {
  const orgId = `org-${randomUUID()}`;
  await commitSpell(admin, spellParams({ orgId }));
  const stale = spellParams({ orgId, expectedVersion: 0 });
  const conflict = await commitSpell(admin, stale);
  assert.equal(conflict.status, "conflict");
  assert.deepEqual(conflict.reasons, ["version_conflict"]);
  assert.equal(Number(conflict.currentVersion), 1);
  const { rows } = await admin.query(
    `select status, reasons from spell_attempts where org_id = $1`, [orgId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "conflict");
  assert.deepEqual(rows[0].reasons, ["version_conflict"]);
  // Only committed spells consume the key: rebase and retry with it.
  const rebased = await commitSpell(admin,
    { ...stale, expectedVersion: 1, nextState: { status: "rebased" } });
  assert.equal(rebased.status, "committed");
  assert.deepEqual(await counts(orgId),
    { state: 1, ledger: 2, outbox: 2, attempts: 1 });
});

test("advisory lock serializes one entity; unrelated entity proceeds", live, async () => {
  const orgId = `org-${randomUUID()}`;
  const a = await client();
  const b = await client();
  const c = await client();
  await a.query("begin");
  const first = await commitSpell(a, spellParams({ orgId, entityId: "quote-1" }));
  assert.equal(first.status, "committed"); // lock held until A commits

  await b.query("begin");
  let bSettled = false;
  const bPromise = commitSpell(b, spellParams({
    orgId, entityId: "quote-1", expectedVersion: 0,
  })).then((r) => { bSettled = true; return r; });

  // Unrelated entity on a third connection must not stall behind A.
  const other = await commitSpell(c, spellParams({ orgId, entityId: "quote-2" }));
  assert.equal(other.status, "committed");

  await new Promise((r) => setTimeout(r, 500));
  assert.equal(bSettled, false, "same-entity commit must wait on the advisory lock");

  await a.query("commit");
  const bOut = await bPromise;
  await b.query("commit");
  assert.equal(bOut.status, "conflict");
  assert.deepEqual(bOut.reasons, ["version_conflict"]);
  assert.equal(Number(bOut.currentVersion), 1);
});

test("parallel same-entity race: exactly one commit wins", live, async () => {
  const orgId = `org-${randomUUID()}`;
  const workers = await Promise.all(Array.from({ length: 8 }, () => client()));
  const results = await Promise.all(workers.map((w) =>
    commitSpell(w, spellParams({ orgId, expectedVersion: 0 }))));
  assert.equal(results.filter((r) => r.status === "committed").length, 1);
  assert.equal(results.filter((r) =>
    r.status === "conflict" && r.reasons.includes("version_conflict")).length, 7);
  assert.deepEqual(await counts(orgId),
    { state: 1, ledger: 1, outbox: 1, attempts: 7 });
});

test("parallel replay of one key commits once, replays the rest", live, async () => {
  const orgId = `org-${randomUUID()}`;
  const params = spellParams({ orgId });
  const workers = await Promise.all(Array.from({ length: 6 }, () => client()));
  const results = await Promise.all(workers.map((w) => commitSpell(w, params)));
  assert.equal(results.filter((r) => r.status === "committed" && !r.replayed).length, 1);
  assert.equal(results.filter((r) => r.status === "committed" && r.replayed).length, 5);
  assert.deepEqual(await counts(orgId),
    { state: 1, ledger: 1, outbox: 1, attempts: 0 });
});

test("outbox SKIP LOCKED: parallel workers claim disjoint rows", live, async () => {
  const orgId = `org-${randomUUID()}`;
  const topics = Array.from({ length: 20 }, (_, i) => `topic.${i}`);
  await commitSpell(admin, spellParams({ orgId, outboxTopics: topics }));

  const workers = await Promise.all(Array.from({ length: 4 }, () => client()));
  for (const w of workers) await w.query("begin");
  const claims = await Promise.all(workers.map((w) => claimOutbox(w, orgId, 5)));
  const claimedIds = claims.flat().map((r) => Number(r.outbox_id));
  assert.equal(claimedIds.length, 20);
  assert.equal(new Set(claimedIds).size, 20, "no row claimed twice");
  for (const w of workers) await w.query("commit");

  const { rows } = await admin.query(
    `select status, count(*)::int as n from spell_outbox
      where org_id = $1 group by status`, [orgId]);
  assert.deepEqual(rows, [{ status: "dispatched", n: 20 }]);
  assert.deepEqual(await claimOutbox(admin, orgId, 5), []);
});

test("dead letter queues compensation and never touches realm state", live, async () => {
  const orgId = `org-${randomUUID()}`;
  const params = spellParams({ orgId, compensationIntent: "quote.void" });
  await commitSpell(admin, params);
  const { rows: pending } = await admin.query(
    `select outbox_id from spell_outbox where org_id = $1 and status = 'pending'`,
    [orgId]);
  assert.equal(pending.length, 1);

  const queued = await deadLetterWithCompensation(admin, pending[0].outbox_id);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].topic, "spell.compensate");
  assert.equal(queued[0].status, "pending");

  const { rows } = await admin.query(
    `select topic, status, attempts from spell_outbox
      where org_id = $1 order by outbox_id`, [orgId]);
  assert.deepEqual(rows, [
    { topic: "realm.mutation", status: "dead_letter", attempts: 1 },
    { topic: "spell.compensate", status: "pending", attempts: 0 },
  ]);
  const { rows: state } = await admin.query(
    `select version from realm_state where org_id = $1`, [orgId]);
  assert.equal(Number(state[0].version), 1, "relay must not mutate realm state");

  // The status vocabulary is enforced even though transitions are relay-owned.
  await assert.rejects(
    admin.query(
      `update spell_outbox set status = 'bogus' where org_id = $1`, [orgId]),
    /check constraint/i);
});
