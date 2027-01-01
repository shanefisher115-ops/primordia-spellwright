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
3. **Validation** — The build and hosted checks below must pass.
   New behavior ships with tests. Kernel-semantics changes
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

## GitHub Actions and owner checks

[CI](.github/workflows/ci.yml) runs four jobs on pull requests targeting
`main` and pushes to `main`. The hosted jobs use read-only repository access.

| Check | What it verifies |
| --- | --- |
| DCO | Every incoming commit has a Git `Signed-off-by` trailer matching its author name and email. |
| Rust tests | Locked build of all targets, library and binary tests, Loop A and doc tests. Shader compilation uses `glslc` without a GPU. |
| Kernel conformance | Node golden vectors and both checked-in Lane 7 receipt chains. |
| CPU cast ring | Release CTest for listener history and ring conformance with `CAST_VULKAN=OFF`. |

### Sign off before pushing

Use `git commit -s`. To repair your own latest commit, use
`git commit --amend --no-edit -s`. Verify with Python 3.10+ in a full clone.

```sh
git fetch origin main
python3 .github/scripts/dco.py "$(git rev-parse origin/main)" "$(git rev-parse HEAD)"
python3 -B .github/scripts/test_dco.py
```

The PR check uses the actual head and excludes GitHub's temporary merge.
The push check covers every new commit, including the final merge or squash.
When merging on GitHub, include a sign-off matching the author identity
GitHub will record. A local `git merge --no-ff --signoff` uses your configured
Git identity. Only sign for contributions you can certify.

### Reproduce hosted tests

Use a stable Rust toolchain, `glslc`, Node 24, CMake 3.21+, C++20 and OpenSSL
development headers. Run from the repo root.

```sh
cargo build --locked --all-targets
SPELLWRIGHT_CPU_ONLY=1 cargo test --locked --lib --bins --test loop_a
cargo test --locked --doc
node --test kernel-contract/test/*.test.mjs
node realm-bridge/gpu/cast/verify.mjs evidence/lane-7/witness.jsonl
node realm-bridge/gpu/cast/verify.mjs evidence/lane-7/pressure.jsonl
cmake -S realm-bridge/gpu/cast -B build-cpu -DCAST_VULKAN=OFF -DCMAKE_BUILD_TYPE=Release
cmake --build build-cpu --parallel 2
ctest --test-dir build-cpu --no-tests=error --output-on-failure
```

### Owner machine

Run `cargo test --locked` with `SPELLWRIGHT_CPU_ONLY` unset to exercise the
GPU civilization, LZ4 and optional cache paths. Follow the
[Lane 7 proof instructions](realm-bridge/gpu/cast/README.md#reproduce)
for the AMD Vulkan comparison and the live Unreal Executor, LiveCast and
CastPressure tests. Attach fresh results for changes to those paths. Hosted
CI verifies saved receipts only. It never schedules owner hardware or runs
Unreal. Keep the owner machine off the public PR runner pool.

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
