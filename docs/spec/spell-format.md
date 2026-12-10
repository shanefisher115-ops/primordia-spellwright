# Spell format — specification v1

Status: v1, as exercised by Loop A. The format is versioned with
semver; breaking changes bump major and ship migration notes.

## The envelope

A spell is a JSON object:

```json
{
  "spellName": "validate_bracket",
  "fixtureId": "BENCH-BRACKET-001",
  "targetEntity": "BENCH-BRACKET-001",
  "expectedVersion": 0,
  "idempotencyKey": "loop-a-proof-1",
  "proposer": "direct"
}
```

| Field | Meaning |
|---|---|
| `spellName` | Registered spell name. Unknown names are rejected fail-closed. |
| `fixtureId` | Input identity the spell acts on. Unknown inputs are rejected. |
| `targetEntity` | The governed entity whose state the landing will advance. |
| `expectedVersion` | The entity version the proposer saw. A mismatch is a stale proposal and is rejected; nothing executes. |
| `idempotencyKey` | Caller-chosen unique key. Replays return the first recorded outcome without re-executing. Missing or blank keys are rejected. |
| `proposer` | Who proposes. Loop A admits `"direct"`; model proposers are a later loop with their own proof. |

## Lifecycle

1. `spell_received` is recorded for every submission.
2. Routing validates the envelope. Any defect records
   `rejection_recorded` and changes no state.
3. Eligible realms race one atomic claim. `claim_won` for the
   winner, `claim_rejected` for each loser, with the winner named.
4. The winner executes the spell's grimoire tool in its private
   workspace (`validated`).
5. `audit_committed` is recorded; the result is staged unreadable.
6. The claim transitions to landing, the entity version advances,
   `landed` is recorded, and only then is the result readable.
7. Revocation at any point before landing records `revoked` and
   `aborted`, discards staged state, and reopens the claim at the
   next generation.

Audit records carry monotonic sequence numbers, never wall-clock
time: order is proven by sequence, not by clocks.

## Results

A landed result is an envelope: the canonical core report, its
SHA-256, the input hash, the executing realm's identity, the input
version, and the audit sequence number that authorized visibility.
Canonical JSON (sorted keys, compact separators) makes hashes
reproducible across implementations and line-ending conventions.

## Versioning

- Minor: additive fields or new registered spells.
- Major: envelope field changes, claim/audit semantics changes, or
  canonicalization changes. Requires replay validation against the
  Loop A evidence pack before ratification.
