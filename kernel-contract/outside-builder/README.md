# Outside-builder clean proof

Start clean. Fresh profile, install the SDK tarball, no help from the author,
no hand-edited config. One command runs the full hostile suite.

## Run

```text
node run-proof.mjs
```

Windows: download the pack zip to Downloads, unzip it, then:

```powershell
.\windows\Run-OutsideBuilderProof.ps1
```

Success ends with:

```text
28/28 ALL PASS
PASS outside-builder clean proof
```

The runner creates a fresh temp profile, installs
`primordia-spell-sdk-outside-builder-1.0.0-proof.tgz` with scripts disabled,
runs `suite.mjs` against the installed package only, and compares the result
hash against `expected.json`.

## Hostile suite coverage

Identity: no earned sigil, revoked sigil, passport tamper, nonce replay,
every refusal recorded in the audit chain.
State: stale grimoire, audit edit caught, registry conflict caught,
version conflict, approval replay, approval expiry, cumulative limit,
delegation widening, idempotency replay and payload conflict.
Network: minority cannot write, majority commits, heal truncates the bad
entry, restart recovers with the same log hash.
Money: escrow release once, double release refused, live key refused
(fake key only, no real key anywhere in this pack).
Outbox dead letter queues compensation. Visual ring cannot override refusal.

## Hosted gate, pending

```text
node hosted-gate.mjs
```

Reports PENDING and exits 2 until Shane enters the tenant secret in the
dashboard. Expected sequence after that: 201, 200, 404, 409, 403, 200.
The script never reads or asks for a secret. Pending is not a pass.

## Failure ledger

Every run appends one JSON line to `failure-ledger.jsonl` with exact output.
Failures are recorded, never explained away. A rerun that hides a failure
proves nothing, so the ledger is append-only.

## Boundaries

Branch only. No merge, deploy, or publish without Shane Fisher approval.
The pack zip carries the exact tarball matching `expected.json`; repacking
`sdk/` with a different npm version may change the tarball hash, in which
case update `expected.json` and record why in the ledger.
