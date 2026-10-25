# How MCP-callable sigils work

Every sigil is an **MCP entity**. An agent, IDE or another app connected to the `moneyplughub-sigils` MCP server can inspect, verify, expand, invoke, evolve, craft, share and render sigils.

- Interface definition: [`mcp/sigil-mcp-interface.json`](../mcp/sigil-mcp-interface.json)
- Request/response examples for every method: [`mcp/examples.json`](../mcp/examples.json)
- Each library sigil declares its binding in `mcpMethods` (`interface: "mph.sigil/2.0"`, `uri`, `methods`, `invokeEffect`).

## Shape

| MCP primitive | Usage |
|---|---|
| **Resources** | `sigil://moneyplughub/{sigilId}` returns the sealed envelope. `…/{sigilId}/realm` returns the expanded realm. Clients can subscribe to get notified on re-seal (evolution, lineage growth). |
| **Tools** | The eight methods below. Each takes a `sigil` reference: `{ "sigilId": "…" }` for the server copy, or `{ "sealed": <envelope> }` to pass a portable sigil from another app. |

The tools are named with the dotted method names (`sigil.inspect`, …), which map one-to-one to the conceptual `sigil.method()` calls.

## Methods

| Method | Mutates? | Returns |
|---|---|---|
| `sigil.inspect()` | no | metadata, lineage, rarity, seal, referral code, last verification time |
| `sigil.verify()` | no | `{ valid, checks{8}, failures[] }`. See [sealing](cryptographic-sealing.md#verification). |
| `sigil.expandRealm()` | no | soul, phase, atmosphere, regions, arc, transitions. See [compression](compression.md#expansion-inverse). |
| `sigil.invoke()` | counters only | symbolic `effect`, an `omen`, up to 3 `suggestedTasks`, transient `realmDelta`, cooldown |
| `sigil.evolve()` | with `commit:true` | next stage, eligibility, requirements, preview, and the new sealed envelope on commit |
| `sigil.craftWith(other)` | with `commit:true` | compatibility, merged definition with rarity roll, and the sealed result on commit |
| `sigil.getReferralIdentity()` | no | referral code, share URL, lineage prestige, bonuses |
| `sigil.toSymbol()` | no | glyph description, frame, line weight, palette, ornaments, optional SVG, alt text |

Tool annotations (`readOnlyHint`, `idempotentHint`, `destructiveHint`) are set so that MCP hosts can auto-approve read-only calls and ask the user before mutating ones.

## How MCP works with sealed sigils

1. **Seal first, always.** Every tool starts by resolving the `sigil` reference to a sealed envelope and running verification.
   - **Read-only tools** (`inspect`, `expandRealm`, `getReferralIdentity`, `toSymbol`) still answer for a sigil that fails verification, but they include `sealVerifiedAt: null` and a warning in the text content. That way a tampered sigil can be inspected to see *why* it fails.
   - **Mutating tools** (`invoke`, `evolve` with commit, `craftWith` with commit) refuse with error `4001 SealInvalid`.
2. **Ownership.** Mutating calls need the MCP session to be authenticated as the owner (OAuth on the MCP server). The server compares the session's `uh_` reference with the last `steward:`/`user:` entry in lineage or with `ownerRef`. A mismatch fails with `4002 NotOwner`.
3. **Re-sealing.** Commits produce a **new** envelope (`version + 1`, `prevSealDigest` = old digest), publish it to the resource URI, and notify subscribers with `notifications/resources/updated`.
4. **Portable envelopes.** When a caller passes `{ sealed: … }` from another app, the server verifies it statelessly. If it's valid and owned by the caller, the server can import it.

## How MCP verifies sigil authenticity

`sigil.verify` runs the same eight checks as `POST /verify-sigil`:

```
schema → digest (recomputed, never trusted) → signature (Ed25519, keyId from manifest)
      → keyTrusted → lineageIntact (hash chain + recursive parents) → sealChain
      → referralBound (registry) → notRevoked (online)
```

- **The verifier recomputes everything it can.** The digest and lineage root in the seal are compared against, never used as input.
- **Offline verification** (another app without network access to MPH) can do the first six checks with a cached key manifest. It reports `referralBound` and `notRevoked` as unknown and treats the result as *provisional*.
- **`assertDescendsFrom`** lets an agent prove a provenance claim ("this sigil descends from `genesis:moneyplughub`" or from a specific user) using lineage prefix proofs.

## Invocation semantics

`sigil.invoke` is **symbolic**. It reads the sigil's `invokeEffect`, the realm, and an *optional, summarized* context (streak, level, budget ratio, top categories), then returns narrative and suggestions.

- It **never** moves money, cancels services, contacts providers or reads raw account data.
- `context` must not contain account numbers or credentials, and the server rejects payloads that look like them.
- Suggestions are task ids the user completes themselves.
- A per-sigil cooldown (default 1 h) keeps invocation meaningful. Repeating a call inside the cooldown returns `4029 InvokeCooldown`.
- Narration may use an LLM, but stated numbers must match the metadata, and no individualized investment advice is produced.

## Errors

| Code | Name | When |
|---|---|---|
| -32602 | InvalidParams | sigil reference missing or malformed, or id ≠ envelope id |
| 4001 | SealInvalid | mutating call on a sigil that fails verification |
| 4002 | NotOwner | mutating call by a non-owner |
| 4003 | Revoked | sigil or key revoked |
| 4004 | EvolutionLocked | commit without meeting requirements |
| 4005 | IncompatibleCraft | forbidden family pair, primordial parent, or a parent on craft cooldown |
| 4006 | NoForgeCharges | commit needs a forge charge |
| 4029 | InvokeCooldown | invoked again inside the cooldown |

## Cross-app interoperability

Any MCP host can treat a sealed sigil as a **verifiable identity token**. Examples:

- a budgeting app unlocks a theme for holders of a verified `sig_obsidian_vault`
- a coaching agent reads `expandRealm` to set the tone of its advice
- a community app checks `assertDescendsFrom` to admit clan members

Full cross-app sigil interop (a federation key manifest and external forges) is on the [v3.0 roadmap](../ROADMAP.md).
