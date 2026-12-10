# Governed Mutation — specification v1

Status: v1, as proven by Loop A (`docs/loop-a.md`,
`evidence/loop-a/`). Breaking changes bump the major version and
ship migration notes.

## The primitive

Most systems compute `input → output`. PrimordiaOS computes:

```
State + Governed Mutation = Next State
```

A governed mutation is a state change that carries its own
governance with it. It is the only way state changes.

## Layers

- **L0 — State.** The governed data: entities, versions, memory.
- **L1 — Mutation.** A proposed change to state.
- **L2 — Governed Mutation.** A mutation admitted only through five
  recorded steps:
  1. **Intent** — what change is proposed, in a spell envelope
     (see `spell-format.md`).
  2. **Identity** — who proposes and who executes, stamped on every
     record (realm agent identity, proposer identity).
  3. **Validation** — deterministic checks decide admissibility.
     Models may advise; validation decides. A malformed or stale
     proposal is rejected fail-closed.
  4. **Mutation** — the change is applied atomically: exactly one
     claimant wins, exactly one landing occurs.
  5. **Audit** — the audit record is written *before* the new state
     becomes visible. A read returns state only when its audit
     record exists and matches it.
- **L3 — Kernelization.** Governed mutations composed into kernels:
  routing, claim races, kill switches, idempotency tables,
  audit-gated shared memory.

## Invariants (each names its Loop A test)

1. **Fail-closed routing.** Unknown spells, missing idempotency
   keys, unknown entities, wrong proposers, and stale expected
   versions are rejected with a recorded rejection and no state
   change. (`malformed_spell_rejected`)
2. **Single winner.** Concurrent claims resolve to exactly one
   winner by atomic compare-and-swap; every loser receives a
   recorded rejection. (`single_winner`, 50 barrier-released
   iterations)
3. **Audit before visibility.** The audit sequence number of a
   landing precedes the first read that can observe it.
   (`audit_before_visibility`)
4. **Kill switch cleanliness.** Revoking a winner at any point —
   after claim, after validation, after audit commit with the
   result staged — leaves no partial state readable, records the
   abort, and lets another realm complete the work.
   (`kill_switch_no_partial_state`)
5. **Idempotency.** A repeated idempotency key returns the first
   recorded outcome and executes nothing again.
   (`idempotent_replay_no_double_land`)
6. **Determinism.** The same governed input lands byte-identical
   output as the direct, ungoverned computation.
   (`golden_hash_matches`, `deterministic_repeat`)

Rejection is a governed outcome: it is recorded with its reason,
changes no state, and is a first-class result a caller can rely on.

## Roles

- **Realms** execute work in isolated workspaces; no realm reads
  another's workspace.
- **The kernel** routes, arbitrates claims, sequences audit, and
  gates visibility. The kernel decides; models advise.
- **Humans** hold intent, authority, approvals, and exceptions.
  Rule changes are proposed, replay-validated against history, and
  ratified — never silent model drift.

## Not yet specified (roadmap, not claimed)

Persistence and crash recovery, multi-tenant scale, cross-host
claims, and quantized local proposers. Loop A proves correctness of
one loop in memory; these are later loops with their own evidence
packs.
