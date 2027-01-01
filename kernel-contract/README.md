# Primordia kernel contract v1

Canonical law, not runtimes. One contract; clients keep domain intents.

- Core (`core.mjs`, zero dependencies, zero domain code): envelope,
  receipt, replay, sigil, grimoire entry, reversibility law, cumulative
  limits. Schema id `primordia.kernel/1`.
- Schemas: `schemas/*.schema.json` (envelope, receipt, sigil, grimoire entry).
- Golden vectors: `vectors/golden-v1.json`. Every client must reproduce
  identical receipt hashes and replay decisions from these vectors.
- Conformance: `node --test kernel-contract/test/conformance.test.mjs`.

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
