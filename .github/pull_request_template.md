<!-- A PR is a proposed governed mutation. Fill in the spell. -->

## Intent
<!-- What changes, and why. One paragraph. -->

## Target
<!-- Files / realm / spec section this touches. -->

## Expected version
<!-- Base commit this was built and tested on. -->

## Evidence
<!-- Tests added or changed, hashes, replay commands. New behavior
     needs a test; kernel-semantics changes need a
     failing-then-passing test or a replayable demonstration. -->

## Claim check
<!-- What this proves. What it does not prove. Name the test that
     would fail if the claim were false. -->

## Sign-off
<!-- Every commit carries: Signed-off-by: Your Name <you@example.com> -->
- [ ] Commits are DCO signed-off (`git commit -s`)
- [ ] Local pre-push checks passed for the stated head (DCO, Rust, kernel conformance and CPU cast ring)
- [ ] Optional AMD Vulkan and live Unreal results are attached if run, or marked not run
- [ ] If spec changed: version bump + migration note + Loop A replay re-verified
