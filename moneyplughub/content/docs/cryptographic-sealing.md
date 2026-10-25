# How cryptographic sealing works

A seal makes a sigil **portable and tamper-evident**. Anyone holding the public key manifest can confirm that a sigil was issued by the MoneyPlugHub forge, that it hasn't been altered, that its lineage is intact, and that its evolution history is unbroken. No call to MoneyPlugHub is needed, except for the optional revocation check.

Schema: `schemas/sealed-sigil.schema.json`.

## Envelope

```json
{
  "format": "mph.sealed-sigil/2",
  "payload": { "id": "…", "version": 1, "name": "…", "rarity": "…", "category": "…",
               "realmMetadata": { "…" }, "referralCode": "MPH-XXXX-XXXX",
               "lineage": ["genesis:moneyplughub", "forge:mph-root"], "evolutionStage": 0 },
  "seal": {
    "alg": "Ed25519",
    "canonicalization": "JCS-RFC8785",
    "keyId": "mph-forge-root-2026",
    "sealedFields": ["id","version","name","rarity","category","realmMetadata","referralCode","lineage","evolutionStage"],
    "payloadDigest": "sha256:…",
    "signature": "<base64url>",
    "sealedAt": "2026-10-16T00:00:00Z",
    "lineageRoot": "sha256:…",
    "prevSealDigest": null
  }
}
```

## Fields covered by the signature

The signature commits to three digests, which together cover:

| Covered | Via |
|---|---|
| `id`, `version`, `name`, `rarity`, `category`, `evolutionStage` | `payloadDigest` |
| the entire `realmMetadata` (and therefore `soul`) | `payloadDigest` |
| `referralCode` | `payloadDigest` |
| `lineage` (each entry and its order) | `payloadDigest` **and** `lineageRoot` |
| previous version | `prevSealDigest` |
| optional `ownerRef`, `parents`, `family` | `payloadDigest` (added to `sealedFields` when present) |

**Not covered** (deliberately): `description`, `lore`, `glyph`, `unlockExamples` and `mcpMethods`. These can be localized or improved without re-sealing. Clients must never make trust decisions based on them.

## Signature generation (conceptual)

1. **Select** the payload fields listed in `sealedFields`.
2. **Canonicalize** with JCS (RFC 8785): UTF-8, lexicographically sorted keys, no insignificant whitespace, and ECMAScript number serialization (`1.0` → `1`, `0.50` → `0.5`).
3. **Digest:** `payloadDigest = "sha256:" + hex(SHA-256(canonical))`.
4. **Lineage root:** a hash chain over `lineage`:
   ```
   L0 = SHA-256("mph-lineage-v2")
   Li = SHA-256( hex(L(i-1)) + ":" + lineage[i] )
   lineageRoot = "sha256:" + hex(Ln)
   ```
5. **Message:** `"mph-seal-v2\n" + payloadDigest + "\n" + lineageRoot + "\n" + (prevSealDigest or "null")`. The domain-separation prefix stops a sigil signature from being replayed as any other kind of MPH signature.
6. **Sign** the UTF-8 bytes with the forge's Ed25519 private key, which is held in an HSM/KMS and never leaves it. Encode the result as base64url.
7. **Optional owner countersignature:** the owner's device key signs the same message. It's required for trades and transfers (v2.2).

Library sigils in `data/sigils.json` ship with real `payloadDigest` and `lineageRoot` values and the placeholder `PLACEHOLDER_ED25519_SIGNATURE_BASE64URL`. The deploy pipeline signs them.

## Verification

`sigil.verify()` and `POST /verify-sigil` run eight checks. A sigil is **valid only if all eight pass**:

| Check | How |
|---|---|
| `schema` | The envelope validates against `sealed-sigil.schema.json`. |
| `digest` | Recompute the digest from the payload. It must equal `seal.payloadDigest`. **The verifier never trusts the digest in the seal.** |
| `signature` | Ed25519 verify over the reconstructed message using the public key for `keyId`. |
| `keyTrusted` | `keyId` is in the key manifest (`/.well-known/mph-sigil-keys.json`), wasn't revoked before `sealedAt`, and its validity window covers `sealedAt`. |
| `lineageIntact` | Recompute the hash chain from `payload.lineage`. It must equal `seal.lineageRoot`. The first entry must be `genesis:*`, and every `parent:` reference must resolve to a sigil that itself verifies (depth limit 8). |
| `sealChain` | If `version > 1`, `prevSealDigest` must be non-null and equal the digest of a known earlier version (from the server's seal log or a supplied history). If `version == 1`, it must be null. |
| `referralBound` | The referral registry maps `referralCode` → this `id` (and soul). A copied code on a different sigil fails. |
| `notRevoked` | The sigil id + version isn't on the revocation list. This is the only online check; offline verifiers report it as `unknown` and treat the result as provisional. |

## Lineage protection

- **Append-only.** Lineage entries are only ever added at the end. Because `lineageRoot` is a hash chain, any reordering, deletion or edit of an earlier entry changes every later link.
- **Prefix proofs.** `lineageProof.links` can carry intermediate chain values, so a verifier can confirm "this sigil descends from `genesis:moneyplughub` → `user:uh_…`" without seeing the full history (`assertDescendsFrom`).
- **Privacy.** Lineage uses `uh_` salted user hashes, never raw IDs or emails. Symbolic placeholders (`steward:{{bearerUserId}}`) in library content are replaced with the bearer's `uh_` reference when a copy is issued to a user, and that copy is sealed fresh.
- **Parent pinning.** Crafted sigils reference `parent:<id>@v<version>`, pinning the exact sealed version of each parent.

## Referral identity protection

- The `referralCode` is inside the signed payload, so it can't be swapped onto another sigil.
- The server-side registry binds code → (sigil id, soul, owner). `referralBound` checks both directions.
- Codes use Crockford base32 suffixes (no I, L, O, U), so they're hard to typo or confuse.
- **Rotation.** If a code leaks or is abused, the owner can rotate it. That re-seals the sigil as `version + 1` with a new code, and the old code is tombstoned in the registry. Existing descendants stay attached through lineage, which doesn't depend on the code.

## Evolution and signature integrity

Every state change that touches a sealed field creates a **new version**:

```
v1  payloadDigest D1, prevSealDigest null
v2  payloadDigest D2, prevSealDigest D1     ← evolve to stage 1
v3  payloadDigest D3, prevSealDigest D2     ← lineage grew (new steward appended)
```

- The **soul stays the same** across versions (evolution doesn't change topology labels or connectivity). Verifiers flag a soul change within one id as tampering.
- Older versions stay *valid but superseded*. `sigil.verify` on an old version returns `valid: true` and adds `supersededBy`. Mutating MCP methods refuse superseded versions.
- **Key rotation.** A new forge key can re-seal the current version without bumping `version`. The new seal's `prevSealDigest` equals the old one's, because the payload didn't change. The manifest lists both keys with their validity windows.
