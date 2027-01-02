# Primordia kernel contract v1

Canonical law, not runtimes. One contract; clients keep domain intents.

- Core (`core.mjs`, zero dependencies, zero domain code): envelope,
  receipt, replay, sigil, grimoire entry, reversibility law, cumulative
  limits. Schema id `primordia.kernel/1`.
- Schemas: `schemas/*.schema.json` (envelope, receipt, sigil, grimoire entry).
- Golden vectors: `vectors/golden-v1.json`. Every client must reproduce
  identical receipt hashes and replay decisions from these vectors.
- Conformance: `node --test kernel-contract/test/conformance.test.mjs`.

## Power layer (`power.mjs`, imports core)

Schema id `primordia.kernel.power/1`. Delegation attenuation (child sigils
only narrow scope, limits, expiry, depth; approval only strengthens),
revocation cascade, cast governor refusals (malicious payload, clock skew,
partition-stale epoch or grimoire, exact approval, cumulative limits),
dry-run sealed receipts with zero state change, audit-before-visible commit,
saga compensation in reverse order with idempotent resume, Ed25519 sigil
passport interface, and a visual-only GPU ring boundary that can never
commit or override a CPU kernel refusal.

- Schemas: `schemas/delegation.schema.json`, `passport.schema.json`,
  `saga.schema.json`, `dry-run-receipt.schema.json`.
- Vectors: `vectors/power-v1.json`.
- Tests: `node --test kernel-contract/test/power.test.mjs`.
- Outside builders: `conformance-kit/README.md` plus `demo.mjs`.

## Reversibility law

Reversible spells name a compensation intent. Irreversible spells have no
compensation, require exact (or exact + second) approval, and require a
cumulative limit, because repetition under a per-cast cap can still cause
large loss.

## Optional modules, outside core

Registry, consensus, payments, and HSM are SDK proof modules. They import
core; core never imports them. Unreal clients implement the protocol spec
plus golden vectors, never a Node import. ACCEPTED never means actor exists.

## Migration order (not in this branch)

Local server client, then Manufactor adapter shadow dual-write hash compare,
then realm protocol v2 vectors. Tarball publish only with owner approval.
