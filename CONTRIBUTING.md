# Contributing to PrimordiaOS

Contributions here are governed mutations. A pull request is a
proposed mutation to governed state, and it lands the same way a
spell lands in the kernel: intent stated, identity stamped,
validation passed, audit recorded, ratification explicit. Rejection
is a governed outcome, never a silent one.

## The five steps

1. **Intent** — your PR description states what changes and why.
   The PR template asks for this in spell shape: intent, target,
   base commit (expected version), evidence, claim check.
2. **Identity** — every commit carries a Developer Certificate of
   Origin sign-off: `Signed-off-by: Your Name <you@example.com>`
   (use `git commit -s`). No CLA; inbound contributions are
   Apache-2.0, same as outbound.
3. **Validation** — CI must be green: build plus the full test
   suite. New behavior ships with tests. Kernel-semantics changes
   (claim, audit ordering, idempotency, routing) ship with a
   failing-then-passing test or a replayable demonstration.
4. **Audit** — maintainer review is recorded on the PR before any
   merge. Audit before visibility: review first, merge second,
   never the reverse.
5. **Ratification** — the maintainer's merge is the governed
   landing. If a PR is closed without merging, it carries a
   recorded reason: wrong layer, unproven claim, duplicate, out of
   scope, or superseded. Closed-with-reason is a final answer you
   can build on, not a shrug.

## Spec changes

The spell format, claim semantics, and audit ordering are spec, not
implementation detail. Changing them requires:

- a spec version bump in `docs/spec/` (semver; breaking changes
  bump major),
- a migration note for existing realms and tools,
- replay validation: the Loop A evidence pack must still verify
  (`cargo test --test loop_a` and
  `cargo run --example loop_a_proof`), or the change must explain
  exactly which proven property moves and why.

Rules here learn the way the kernel's do: proposed,
replay-validated, ratified. No silent drift.

## Claims discipline

Say what your change proves and what it does not. "Faster" names a
benchmark; "correct" names a test that fails without the change.
Overclaims get corrected in review with evidence links. This is the
project's brand and its moat: refusal to overclaim, in code and in
prose.

## Getting started

- Build your first realm: `docs/build-your-first-realm.md`
- Add a grimoire tool: `docs/grimoire-tools.md`
- The primitive: `docs/spec/governed-mutation.md`
- The proof: `docs/loop-a.md` and `evidence/loop-a/`

This is a solo-maintained, proof-stage kernel. Response times are
best-effort. A small, evidence-carrying PR gets reviewed faster
than a large one, every time.
