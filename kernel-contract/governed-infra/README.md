# Governed infrastructure wedge

One local module, five lanes, every mutation a spell cast through `Governor`
(sigil capability, expiry, revocation, cumulative cap, hash-chained receipts,
refusals recorded). No network, no secrets, no cloud.

1. **Self-maintaining API contracts** — `scanLocalUsage` extracts endpoints and
   response fields from local source (source never leaves the machine),
   `diffSchema` classifies drift, `migrationPack` emits rename patches with
   evidence or refuses `ambiguous_drift` when a used field vanishes without a
   replacement or changes type without a declared coercion.
2. **Stateful memory** — evidence-gated writes (source + quote hash required),
   temporal invalidation supersedes without deleting history, as-of queries.
3. **WebGPU probe** — adapter/device/limits probe, honest fallback tiers
   webgpu → wasm-cpu → rules-only. Probe only; no model shipped or downloaded.
4. **Small-software sandbox** — permission manifest, network/filesystem/secrets/
   process denied, ambient authority in code refused, vm timeout, receipt.
5. **Outcome ledger** — define outcome + price, settle only with verifier
   evidence, double charge refused, cumulative cap enforced by the governor.

Run: `node test.mjs` → `PASS governed-infra 15/15`.

Limits: source scan is AST-shaped extraction, not a full parser; sandbox is
node `vm` isolation for pure functions, not an OS sandbox for untrusted code;
memory is in-process (persistence belongs in the authority/Postgres lane);
WebGPU probe does not benchmark a real model. Integration with the merged
authority module (Postgres commit/outbox) is the next wiring step, not done here.
