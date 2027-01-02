# Outside-builder conformance kit

Build a client against the kernel law without an account, network call, or
secret. Everything here is deterministic and local.

## Run

```text
node --test kernel-contract/test/conformance.test.mjs kernel-contract/test/power.test.mjs
node kernel-contract/conformance-kit/demo.mjs
```

Success ends with:

```text
PASS outside-builder demo: delegation, refusal, dry-run, commit, saga, passport, ring
```

## What you must reproduce

1. Golden v1 receipt hashes and replay decisions (`vectors/golden-v1.json`).
2. Power v1 delegation hash, dry-run receipt hash, saga compensation order,
   and visual ring event (`vectors/power-v1.json`).
3. Delegation only narrows. Capability, realm, intent, cumulative limit,
   per-cast limit, expiry, approval tier, and depth widening all refuse.
4. Revocation cascades through lineage. Missing parent, cycle, struck,
   revoked, and expired sigils fail closed.
5. Dry-run returns a sealed receipt and changes no state.
6. Audit intent is durable before apply; publish happens only after the
   committed receipt is audited. Audit failure refuses before apply.
7. Saga steps are reversible with named compensation. Failure compensates
   completed steps in reverse order. Compensation failure is explicit,
   never reported as success.
8. Irreversible spells require exact approval and a cumulative limit.
   Repetition under a per-cast cap still refuses.
9. Passports are Ed25519-signed claims. Tamper, wrong realm, expiry, stale
   revocation epoch, and wrong key all refuse. Private keys never enter
   receipts or vectors.
10. GPU and visual ring output is advisory only. It can never commit and
    can never override a CPU kernel refusal. A full ring drops visuals;
    it never blocks the kernel and is never the audit record.

## Boundaries

- Core (`core.mjs`) is canonical law v1. Power (`power.mjs`) imports core;
  core never imports power.
- Registry, consensus, payments, HSM, storage, and transport stay outside.
  This kit proves law conformance, not hosted operation.
- Unreal and other non-Node clients implement the schemas plus vectors,
  never a Node import.
- Nothing here publishes a package or deploys a service. Owner approval
  gates merge, publish, and deploy separately.
