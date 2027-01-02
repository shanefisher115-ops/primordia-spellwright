# Spell commit authority

Postgres is the single commit authority. The kernel stays stateless:
authenticate, verify the signed registry snapshot, verify the approval
signature, evaluate policy, then call `commit_spell`. State, ledger and
outbox change in one ACID transaction under a lock scoped to
`(org_id, realm, entity_id)`.

## Files

- `schema.sql` — `realm_state`, `spell_ledger`, `spell_attempts`,
  `spell_outbox`, `sigil_registry_snapshots`, and the `commit_spell`
  function. Relay claim query is documented at the end of the file.
- `authority.mjs` — reference implementation of the same semantics for
  conformance testing without a database: canonical hashing, Ed25519
  approval signatures bound to spell, payload, cost, version and
  idempotency key, root-signed hash-chained registry snapshots with
  revocation epochs, policy hash pinning, scoped locking, idempotent
  replay, version conflict with rebase hint, at-least-once outbox relay
  with backoff, dead letter and compensation queueing.
- `sdk.mjs` — outside-builder client surface. Keys are caller-held
  parameters; nothing is persisted.
- `../conformance-kit/authority-demo.mjs` — runnable demo, no account,
  no network, no secrets.
- `../test/authority.test.mjs` — conformance tests.

## Law

- Policy and signatures are evaluated before any lock is taken. The
  policy version and hash are pinned into the committed receipt.
- Only a committed spell consumes its idempotency key. A version
  conflict is recorded in `spell_attempts` and the caller rebases and
  retries with the same key. Same key with a different payload is a
  conflict, never a silent second commit.
- A sigil belongs to one org. Cross-org casts refuse before policy.
- Registry trust comes from the root signature and entry hash chain,
  never from the storage table. Epochs are monotonic; stale snapshots
  refuse. Revoked and expired sigils refuse.
- Approval signatures bind spell id, intent, sigil, approver, org,
  realm, entity, payload hash, cost, expected version, idempotency key
  and expiry. A signature cannot be replayed onto another spell.
- The outbox is at-least-once. Every target receives a stable
  `target_key` and must dedupe on it. Exactly-once is never claimed.
  Terminal failure dead-letters and queues a compensation spell; the
  relay never mutates realm state out of band.
- Receipts are hash-chained. Audit lines derive from the outbox so logs
  cannot diverge from committed ledger rows.
- Hot reads serve from replicas or materialized views, never through
  the commit path.

## Limits

- The local harness proves contract semantics, not Postgres behavior.
  `schema.sql` still needs a live Postgres run: concurrent commits,
  advisory lock contention, skip-locked relay under parallel workers.
- Root key custody, snapshot distribution and epoch witnessing are
  deployment decisions, not solved here. A compromised root key can
  sign a hostile registry; hardware custody and transparency logging
  are the next trust step.
- Policy itself is a caller-supplied function. OPA or Cedar wiring,
  policy bundle signing and quota accounting remain integration work.
