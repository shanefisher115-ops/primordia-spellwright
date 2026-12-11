# Loop B (Replay) and Loop C (Rejection)

Loop A proved one governed validation loop end to end (`docs/loop-a.md`).
Loops B and C prove two more properties in the same style: each claim
names the test that would fail if it were false, and each claim is backed
by a deliberate break that fails that test.

Both loops build on the Living Tick v1 branch (`feature/living-tick-v1`,
`0d0b3af` for the tick and `e65daad` for the CIV-0 settlement run). That
branch is merged into this one unchanged, as the first commit.

Code: `realm-bridge/pipeline/lib/civ-replay.mjs` (Loop B helpers) and
`realm-bridge/pipeline/lib/living-tick.mjs` (Loop C policy registry and
identity). Proof: `test/loop-b.test.mjs`, `test/loop-c.test.mjs`.
Evidence: `evidence/loop-b/`, `evidence/loop-bc/`.

## Replay

From `realm-bridge/pipeline`:

```bash
node --test test/loop-b.test.mjs test/loop-c.test.mjs   # the 11 named tests
node scripts/loop-b-golden.mjs                          # recompute the golden (prints; --write rewrites it)
node scripts/loop-bc-breaks.mjs                         # apply each break to a temp copy, run its loop's tests
```

The break runner never edits `lib/`. It copies `lib/`, `test/` and
`evidence/` to a temp directory, applies one patch, and runs the loop's
named tests there. Each patch anchor must match exactly once or the runner
stops. It runs an unpatched control first. `--write` saves the result to
`evidence/loop-bc/breaks.json`.

## Loop B: same seed and same inputs give the same world hash

The run is the CIV-0 Settlement Run (`runCivilization`). Its whole input
is `{schema: "primordia.civ.settlement-input/1", seed: 1234, agents: 64,
ticks: 1000, learning: true}`. `inputSha256` is the SHA-256 of that
object's canonical JSON (sorted keys, compact), so it is the same on
every platform. `evidence/loop-b/golden.json` pins it at `2ffe2658…`.
It also pins the world hash `d2474e09…`, the owner's cross-machine
settlement hash (160 alive, 133 complete structures, 83 trades), along
with the audit chain head `1b45471f…` and 159,343 audit records.

- `replay_same_seed_same_hash`: two fresh runs from the same inputs
  give the same world hash and the same proposal log, and replaying the
  log gives that hash too. It checks a second, smaller world (seed 7,
  32 agents, 300 ticks) as well.
- `replay_golden_hash_pinned`: the inputs hash to the pinned
  `inputSha256`. The live run and the replay both give the pinned world
  hash, which must start with the owner's `d2474e09`. The audit head,
  the record count, the population, the structures and the trades all
  match the golden.
- `replay_input_change_changes_hash`: changing any one of `agents`,
  `ticks` or `learning` changes both `inputSha256` and the world hash.
  So does changing one proposal in the log (a gather at tick ≥ 500
  becomes a rest), or dropping tick 700 from the log.
- `replay_seed_change_changes_hash`: seeds 1235, 1233, 0 and 4321 each
  give a different `inputSha256` and five distinct world hashes.
- `replay_audit_chain_matches`: every chain link is recomputed on both
  the live run and the replay. The replay's records match the live
  records one for one, and the head matches the golden. Completeness:
  each committed proposal, trade, birth, death and refusal that the
  world's stats counted has exactly one audit record.

| Break | Patch | Fails |
|---|---|---|
| B1 | `decide()`: `hungry` threshold adds `hrtime % 2` | same_seed, golden, audit_chain |
| B2 | gather re-inserts the cell at the end of the resource index (insertion order follows history) | golden, audit_chain |
| B3 | `decide()`: `Math.random() < 0.02` → rest | same_seed, golden, audit_chain |
| B4 | `commit()` skips the audit append for trades | golden (chain head), audit_chain (completeness: trades audit 0 vs state 83) |

**Finding on B2.** JavaScript objects and Maps iterate in insertion order
by specification, and nothing in the engine uses a hash-seeded container.
So iteration that depends on insertion order is still deterministic: two
runs on one machine and the replay all agree with each other.
`replay_same_seed_same_hash` therefore cannot catch B2, and doesn't.
B2 changes behaviour, and only the pinned golden catches that. The
golden is what makes this break fail, which is why it is pinned in the
repo and not recomputed by the test. The engine does not sort every
iteration (for example, `stateHash` lists cells in genesis insertion
order). Making it do so would change the owner's settlement hash, so this
branch leaves that alone.

## Loop C: a violation is refused, recorded, and changes nothing

`POLICIES` in `living-tick.mjs` is the registry. Each refusal returns
`{policyId, reason}`, and the reason starts with the policy id. The
validator throws if it ever uses an id that isn't in the registry. The
tests import the same `POLICIES` and `POLICY` constants, so no test
contains a reason string of its own.

Identity: each kernel holds a private 32-byte key. `Kernel.sign()`
stamps a proposal with an HMAC-SHA256 over the canonical JSON of
`proposer, kind, payload, expectedVersion, idempotencyKey, provenance`.
The validator checks identity first: missing, unknown sigil,
sigil/proposer mismatch, a stamp that doesn't verify, then a dead kernel.
Only after that do policies read the world. `advice` (an advisor's
`confidence` and `rationale`) rides on the proposal and in the audit
record. It is not signed, and the validator never reads it.

- `reject_policy_violation_refused_with_reason`: it submits 11
  violations from a correctly signed live kernel, one past genesis.
  Each is refused without an exception, with the expected registry id,
  a reason that starts with that id, and exactly one new audit record.
  `null`, `42` and a bare string are refused as `P-MALFORMED`, again
  without throwing.
- `reject_state_hash_unchanged`: a trap on `rt.world` records every
  assignment. For each refusal the test checks that there were zero
  assignments and zero `onVisible` calls. The world hash, the recomputed
  content hash, the canonical bytes and the version must all be
  unchanged, with `prevHash == newHash` on the record.
- `reject_audit_record_exists`: the refusal record has the policy id and
  the identity stamp `{sigil, stamp, verified: true}`. Its `seq` is the
  previous record's plus one, and its tick and hashes are the world's. A
  forged stamp is recorded with `verified: false`. Sequence numbers have
  no gaps across commits and refusals.
- `reject_then_accept_still_lands`: a refusal uses up no version. A
  proposal at the same version then lands, and the world goes on running
  (lantern, then light, then the dragon wakes). The replay matches.
- `reject_identity_required`: nine identity attacks are each tried
  twice, once plain and once with a 0.95-confidence advisor attached.
  The attacks are a missing stamp (legal and illegal payloads), a stamp
  without a sigil, an unknown sigil, a proposer swap, a payload tampered
  after signing, another kernel's stamp, a random stamp and a non-hex
  stamp. Each is refused with its identity-stage id. Through a read
  trace, the test checks that the validator read nothing from the world
  and never read `advice`. A dead kernel's genuine stamp is refused as
  `P-KERNEL-DEAD`.
- `reject_advisor_confidence_irrelevant`: an owner intent carrying
  0.98-confidence advice to wake the dragon before the lantern is lit is
  refused as `P-WAKE-NEEDS-LANTERN`, with the advice recorded. The
  verdict is byte-identical at confidence none, 0, 0.5, 0.9, 0.98 and 1.
  A forged proposal at 0.98 is refused at identity. A legal proposal
  with 0.01-confidence advice still lands.

| Break | Patch | Fails |
|---|---|---|
| C1 | `reject()` returns ok for every law-stage policy | 5 of 6 (all but identity_required) |
| C2 | rejection path skips `#record` | all 6 |
| C3 | `submit()` applies and shows the mutation, validates, then restores the previous world on refusal | state_hash_unchanged (world-write trap: 2 assignments during a refusal) |
| C4 | identity checks skipped when `advice.confidence >= 0.9` | identity_required (`missing + advice 0.95: accepted`), advisor_confidence_irrelevant (forged 0.98 committed) |

**C3 needed the stronger test.** After a rollback, the final world is
byte-identical, so every check that compares the end state passes. The
other five Loop C tests do pass under C3. Only the world-write trap in
`reject_state_hash_unchanged` catches it, because it records the
tentative state becoming visible. The trap was added for this break.

## What Loops B and C do NOT prove

- **Cross-machine replay in CI.** `d2474e09…` matches the owner's machine
  and this Linux container (Node 22). Other Node versions and platforms
  are checked only by that match.
- **Bit-exact replay of the Living Tick world hash.** `replay()` applies
  mutations without ticks and compares `contentHash`, as on the Living
  Tick branch. Loop B's hash claim is about the settlement run.
- **Identity against in-process code.** A kernel's key lives in a private
  field. Code that holds the `Kernel` object can still call `sign()`. The
  stamp proves the proposal came through that kernel. It does not prove
  which process or person was behind it.
- **Replay protection for signed proposals.** The stamp covers
  `expectedVersion`, so a stale replay is refused as `P-STALE-VERSION`.
  Idempotency keys are not enforced in the Living Tick.
- **Rejection in the settlement run.** Loop C covers the Living Tick
  validator. The CIV-0 validator (`julesApply`) still refuses with free
  text under a rule name, and it mutates the world in place.
- Out of scope, as briefed: crash recovery, persistence, multi-node,
  Unreal visuals and a policy UI.
