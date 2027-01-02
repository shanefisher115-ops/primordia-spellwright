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
3. **Validation** — The local checks below must pass before pushing.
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

## Local validation

Install the Git pre-push hook once per clone, then reinstall after changing
the validator. Use Python 3.10+ (`py -3` on Windows, `python3` elsewhere).

```sh
python3 scripts/validate.py install
git fetch origin main
python3 scripts/validate.py check
```

`check` compares `origin/main` to committed `HEAD` by default. Use
`--base <revision> --head <revision>` to check a different range. The hook
reads Git's actual ref updates, including pushes from another branch. It
checks every incoming commit for DCO first, then builds and tests each
distinct pushed tip from a temporary checkout. Your working files, untracked
files and staging area stay out of the test. Only push revisions you trust
to build and execute locally.

| Required check | Scope |
| --- | --- |
| DCO | Git trailer matching the exact author name and email on every incoming commit |
| Rust | Locked build of all targets, library, binaries, Loop A and doc tests with optional GPU discovery disabled |
| Kernel | Node conformance vectors and verification of the saved witness and pressure receipt chains |
| CPU cast ring | Release CTest for listener history and ring conformance with `CAST_VULKAN=OFF` |

Use a stable Rust toolchain, `glslc` for the Rust build, Node 22+, CMake 3.21+,
C++20 and OpenSSL development files. On Windows the validator detects the
standard UE 5.4 bundled OpenSSL path. Set `UE_OPENSSL` to a different Unreal
OpenSSL root if needed. CMake can also use a standalone OpenSSL installation.
The required checks need neither a GPU nor an Unreal editor. The initial
build may download packages.

### Push behavior and troubleshooting

- Sign with `git commit -s`. To fix your own latest commit, use
  `git commit --amend --no-edit -s`. Only sign contributions you can certify.
- Existing refs use the remote's advertised old tip. Fetch and retry if that
  object is missing. Topic pushes also exclude commits already on the
  remote-tracking `main`, including after a refresh. A push to `main` uses
  only its advertised old tip. Without a baseline, all history is checked. Deletions
  have no new code to test. Push through a named remote in a full clone.
- Failed checks block the push. The shared Git directory printed by
  `git rev-parse --git-common-dir` contains `spellwright-validation/runs.log`
  with UTC times, commit IDs and suite results, plus the reusable Rust build
  cache. DCO failures print offending IDs before tests start.
- The installer copies the runner and launcher into the clone's shared
  hooks directory. It leaves unrelated hooks alone and refuses to replace
  an existing custom pre-push hook. With custom hooks, pass Git's first
  argument and unconsumed ref lines to
  `python3 scripts/validate.py pre-push "$1"` and propagate failures.
  Run `python3 -B scripts/test_validate.py` to exercise the hook in scratch repos.
- This is a local check. A fresh clone, a web merge or a push with
  `--no-verify` can bypass it. Record the tested commit and results on the PR.

### Optional owner checks

Run `cargo test --locked` with `SPELLWRIGHT_CPU_ONLY` unset to include the
Vulkan civilization, LZ4 and cache paths. Follow the
[Lane 7 instructions](realm-bridge/gpu/cast/README.md#reproduce) for
AMD Vulkan measurements and the live Unreal Executor, LiveCast and
CastPressure tests. Attach fresh results for changes to those paths.
Verifying saved receipts does not rerun the hardware or live editor proofs.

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
