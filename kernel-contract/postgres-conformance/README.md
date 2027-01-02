# Live Postgres conformance

Proves `../authority/schema.sql` against a real Postgres server with
parallel connections. The in-process harness in `../authority/` proves
contract semantics; only a real server proves advisory locks, row locks
and `FOR UPDATE SKIP LOCKED` under contention. This folder closes that
gap. It changes no schema and no authority code.

## Run it

Point `DATABASE_URL` at a disposable database only. The suite applies the
schema and writes test rows (isolated under a fresh `org_id` per test, so
it is repeatable against the same database), but it must never run
against production data.

```sh
cd kernel-contract/postgres-conformance
npm install
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/spell_conformance npm run run-live
```

Without `DATABASE_URL`, `npm test` skips all 11 tests cleanly and exits 0,
so the suite is safe in environments with no database. `run-live.mjs`
refuses to guess a database and exits 2 when `DATABASE_URL` is unset.

Any disposable Postgres works, for example a throwaway local cluster or:

```sh
docker run --rm -e POSTGRES_PASSWORD=local-only -p 5432:5432 postgres:17
```

## What is proven

11 tests, each against the live server:

- Schema executes and re-executes idempotently; all five tables and
  `commit_spell` exist.
- `commit_spell` writes `realm_state`, `spell_ledger` and `spell_outbox`
  in one transaction.
- A commit that fails mid-function (duplicate outbox topic) rolls back
  state, ledger and outbox together. Nothing partial survives.
- Idempotent replay returns the stored receipt and commits nothing twice.
- Same idempotency key with a different payload returns
  `idempotency_payload_conflict` and commits nothing.
- A version conflict is recorded in `spell_attempts`, does not consume
  the idempotency key, and the same key rebases and commits.
- The scoped advisory lock serializes one entity: a second connection's
  commit on the same entity blocks until the first transaction commits,
  then returns `version_conflict`; an unrelated entity on a third
  connection commits while the first still holds its lock.
- Eight parallel commits racing one entity at the same expected version:
  exactly one commits, seven get `version_conflict`, seven attempts rows.
- Six parallel casts of one idempotency key: one commits, five replay,
  one ledger row.
- Outbox relay claim (`FOR UPDATE SKIP LOCKED`, the query documented in
  `schema.sql`): four parallel workers claim 20 rows disjointly, no row
  claimed twice, nothing left pending.
- Dead letter: the documented terminal-failure step marks the row
  `dead_letter`, queues a pending `spell.compensate` outbox row, and does
  not touch `realm_state`. The status vocabulary is check-constrained.

## Gaps found, documented not hidden

- Dead-letter and compensation transitions are relay-owned SQL, not a
  database function. The schema stores the states and
  `compensation_intent`, and its comment describes the step; nothing in
  the database enforces max attempts, backoff, or legal status
  transitions (for example `dispatched` back to `pending`). The harness
  SQL in `harness.mjs` is the reference shape until a relay function
  ships.
- An idempotency payload conflict is returned to the caller but, unlike a
  version conflict, is not recorded in `spell_attempts`. The test asserts
  the current behavior so it cannot change silently.
- The relay claim is at-least-once. Handlers must dedupe on `target_key`;
  exactly-once is not claimed, here or in the schema.

## Limits

- One server, one database, loopback connections. This proves lock and
  transaction semantics, not failover, replication lag, connection
  pooling behavior (advisory transaction locks are pooler-safe; session
  locks would not be), or performance under load.
- Policy evaluation and approval signature verification happen in the
  kernel before `commit_spell`; the harness pins stand-in hashes, as the
  schema expects.
- No production data, credentials, or deployment are involved. The
  database used for the first live run was a disposable local cluster,
  deleted after the run.
