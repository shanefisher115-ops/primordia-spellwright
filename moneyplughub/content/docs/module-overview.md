# Module overview

MoneyPlugHub 2.0 has three layers. This repository section defines the middle one.

```
┌────────────────────────────────────────────────────────────────────┐
│  Clients: app UI · realm renderer · MCP clients (agents, other apps)│
└───────────────▲───────────────────────────────▲────────────────────┘
                │ REST (api/)                   │ MCP (mcp/)
┌───────────────┴───────────────────────────────┴────────────────────┐
│  CONTENT LAYER (this folder)                                        │
│  tasks · achievements · sigils · xp curve · progression · forge cfg │
│  schemas · seal format · compression rules · docs                   │
└───────────────▲────────────────────────────────────────────────────┘
                │ reads content, enforces rules
┌───────────────┴────────────────────────────────────────────────────┐
│  Engine (../src/engine, not part of this deliverable)               │
│  idempotent execution, traces, signing service, condition evaluator │
└────────────────────────────────────────────────────────────────────┘
```

## Modules

| Module | Data | Schema | Doc |
|---|---|---|---|
| Tasks | `data/tasks.json` | `schemas/task.schema.json` | [tasks.md](tasks.md) |
| Achievements | `data/achievements.json` | `schemas/achievement.schema.json` | [achievements.md](achievements.md) |
| Sigils | `data/sigils.json` | `schemas/sigil.schema.json` | [sigils.md](sigils.md) |
| Realm metadata | inside each sigil | `schemas/realm-metadata.schema.json` | [realm-metadata.md](realm-metadata.md), [compression.md](compression.md) |
| Sealing | `cryptographicSeal` on each sigil | `schemas/sealed-sigil.schema.json` | [cryptographic-sealing.md](cryptographic-sealing.md) |
| Lineage & referral | `lineage`, `referralCode` | sealed-sigil `$defs` | [lineage.md](lineage.md), [referral-identity.md](referral-identity.md) |
| Sigil Forge | `data/forge-config.json` | `schemas/user-sigil.schema.json` | [sigil-forge.md](sigil-forge.md) |
| MCP | `mcp/sigil-mcp-interface.json` | inline `inputSchema`/`outputSchema` | [mcp-sigils.md](mcp-sigils.md) |
| Progression | `data/xp-curve.json`, `data/progression.json` | `schemas/xp-curve.schema.json` | [progression.md](progression.md) |
| API | `api/*.json` | references all of the above | this doc |

## Core loop

1. The user picks a **task** (recommended by identity class, weakest mastery and streak risk).
2. They complete it, and the engine awards **XP** using `progression.json#xpModifiers`. Some XP flows to the equipped **sigil** (sigil XP) and up the **lineage** (bonus share).
3. The **condition evaluator** re-checks achievement `unlockCondition`s, and new unlocks grant XP and sigils.
4. Realm **continuum triggers** fire (`task.completed`, `streak.extended`, …). When requirements are met, the sigil can **evolve** and is re-sealed.
5. Sigils can be **crafted**, **forged**, **invoked**, **verified** and **shared** (referral) through the app or through MCP.

## Design principles

- **Real behavior first.** Every sigil and achievement anchors to a concrete money behavior. The mythology rewards habits and doesn't replace them.
- **Symbolic, never transactional.** `sigil.invoke` and all realm effects are narrative. Nothing in this layer moves money, places trades or gives personalized investment advice.
- **Verifiable identity.** Anything that crosses a trust boundary is a sealed envelope that anyone can verify with the published public keys.
- **Lineage without pyramids.** Referral rewards are XP, cosmetics and sigils, never cash, and they depend on descendants actually building habits.
- **No-shame design.** Broken streaks "rest", and comebacks are rewarded (Ashen Phoenix).
