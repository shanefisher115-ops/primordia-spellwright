# Build your first realm

A realm is an agent with an isolated workspace that can claim
spells, execute grimoire tools, and land results under governance.
Loop A's two realms — Agent and Data — are the template. This guide
walks the same path they take, so your first governed landing
should take under an hour.

## 1. Replay the proof first

```bash
cargo test --test loop_a
cargo run --example loop_a_proof
```

Eight named tests pass; the evidence pack in `evidence/loop-a/`
regenerates. Read `docs/loop-a.md` for what each test proves. If
the hashes don't match the committed pack, stop and file an issue
with your output — that mismatch is exactly the kind of evidence
this project runs on.

## 2. Read the template

- `src/loop_a/kernel.rs` — routing, the claim race, the audit
  sequencer, audit-gated shared memory, the kill switch.
- `src/loop_a/validate.rs` — `mcp.manufactor.validate`, the worked
  grimoire tool: deterministic checks V1–V6, a canonical core
  report, no model calls inside.
- `src/loop_a/canonical.rs` — canonical JSON and SHA-256, the
  reason hashes reproduce across machines.
- `tests/loop_a.rs` — the eight checks, each written to fail when
  its property breaks.

## 3. Register your realm

A realm has an identity (`spellwright.agent`, `spellwright.data`)
and a private workspace no other realm can read. Your realm
receives spells it is eligible for, races the atomic claim, and —
if it wins — executes in its own workspace. If it loses, it
receives a recorded rejection naming the winner. Both outcomes are
normal; design for both.

## 4. Execute and land

On a won claim your realm:

1. Runs the spell's tool against the input in its workspace.
2. Lets the kernel record `audit_committed` and stage the result
   unreadable.
3. Lands: version advances, `landed` records, result becomes
   readable — in that order, always.

If your realm is revoked mid-flight, it discards staged state and
records `aborted`. Partial state is never readable, including by
you. That is the property your realm inherits for free and must
not work around.

## 5. Prove it

Ship your realm with a test that would fail if governance broke:
a race your realm sometimes loses, a revocation during execution,
a replayed idempotency key. Run the full suite; candidate-only
failures must be zero. Then open a PR using the template — intent,
target, base commit, evidence, claim check. Rejection with a
recorded reason is a governed outcome; use it to iterate.

Good first realms: a file-watcher realm that validates changed
files, an HTTP-webhook realm that lands signed receipts. Small,
real, governed.
