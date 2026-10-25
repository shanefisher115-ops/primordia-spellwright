# MoneyPlugHub 2.0 — Content Layer

MoneyPlugHub 2.0 is a gamified financial identity system. Users complete realistic money-saving **tasks**, earn **XP** and **achievements**, and collect **sigils**. A sigil is several things at once:

- a **symbolic realm**: a compressed world described by `realmMetadata`
- a **referral identity**: every sigil carries a referral code
- a **lineage object**: an append-only, hash-chained record of where it came from
- a **cryptographically sealed artifact**: Ed25519 over a canonical payload
- an **MCP-callable entity**: eight methods any MCP client can call

This directory holds the **content layer only**: data, schemas, API and MCP contracts, and documentation. It contains no engine or backend code. The execution kernel lives in [`../src/engine`](../src/engine) and is not touched by this layer.

## Contents

| Path | What it is | Size |
|---|---|---|
| [`data/tasks.json`](data/tasks.json) | Task library | 211 tasks across 6 categories |
| [`data/achievements.json`](data/achievements.json) | Achievement library | 121 achievements, 7 types, 5 rarities |
| [`data/sigils.json`](data/sigils.json) | Sigil library, sealed | 52 sigils across 9 families |
| [`data/xp-curve.json`](data/xp-curve.json) | XP curve, levels 1-100, titles, rewards, tier unlocks | 100 levels, 10 tiers |
| [`data/progression.json`](data/progression.json) | Streaks, mastery, prestige, identity classes, paths, lineage, referral tiers | |
| [`data/forge-config.json`](data/forge-config.json) | Sigil Forge v2.0 tuning: families, rarity curves, evolution, crafting, validation, icon rules | |
| [`schemas/`](schemas) | JSON Schema (2020-12) for every object, including signed achievement receipts | 8 schemas |
| [`mcp/sigil-mcp-interface.json`](mcp/sigil-mcp-interface.json) | MCP tool and resource definitions for sigils | 8 tools |
| [`mcp/examples.json`](mcp/examples.json) | JSON-RPC request/response for every sigil method | |
| [`api/`](api) | Example REST requests and responses | 9 endpoints |
| [`docs/`](docs) | System documentation | 13 docs |
| [`ROADMAP.md`](ROADMAP.md) | v2.1, v2.2, v3.0 | |

## Documentation map

1. [Module overview](docs/module-overview.md)
2. [Tasks](docs/tasks.md)
3. [Achievements and the condition DSL](docs/achievements.md)
4. [Sigils](docs/sigils.md)
5. [Sigil lineage](docs/lineage.md)
6. [Referral identity](docs/referral-identity.md)
7. [Cryptographic sealing](docs/cryptographic-sealing.md)
8. [Realm metadata](docs/realm-metadata.md)
9. [Realm → sigil compression](docs/compression.md)
10. [MCP-callable sigils](docs/mcp-sigils.md)
11. [Sigil Forge v2.0 (custom sigils)](docs/sigil-forge.md)
12. [Progression](docs/progression.md)
13. [How achievements are proven](docs/achievement-proofs.md): evidence levels, signed receipts, the event hash chain

## Conventions

- **IDs.** `task_<category>_<nnn>`, `ach_<type>_<slug>`, `sig_<slug>` for library sigils, `usig_<slug>` for user-forged sigils, `uh_<16 hex>` for salted user references. Raw user IDs never appear in sealed content.
- **Money.** Amounts are in the user's currency, and examples use USD. Content gives **behavioral guidance, not investment advice**. Tasks that mention investing are limited to education.
- **Seals.** Every library sigil has a real `payloadDigest` (SHA-256 over JCS-canonical JSON) and `lineageRoot`. The `signature` field is the placeholder `PLACEHOLDER_ED25519_SIGNATURE_BASE64URL` until the forge key signs the content at deploy time.
- **Domain.** `moneyplughub.example` is a placeholder domain. Replace it at deploy time.

## Regenerating

The libraries were authored as structured source lists and emitted as JSON so that IDs, digests and cross-references stay consistent. To edit content, change the JSON directly. If you change any **sealed field** of a sigil (`id`, `version`, `name`, `rarity`, `category`, `realmMetadata`, `referralCode`, `lineage`, `evolutionStage`), recompute `payloadDigest` and re-sign. See [cryptographic sealing](docs/cryptographic-sealing.md).
