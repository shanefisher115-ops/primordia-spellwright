# How sigils work

A sigil is a **sealed symbolic realm** that represents a financial deed or identity. `data/sigils.json` holds **52 library sigils**.

| Rarity | Count | Heart floor | Realm nodes | How it's usually earned |
|---|---|---|---|---|
| common | 16 | 20 | 3 | first habits (tracking, no-spend days, cancelling a subscription) |
| uncommon | 14 | 35 | 4 | sustained habits (2-month budget, $1k fund, first referral) |
| rare | 11 | 55 | 5 | major milestones (3-month fund, 90-day streak, debt destroyed) |
| mythic | 7 | 75 | 7 | life-changing states (6-month fund, debt-free, 365-day streak) |
| primordial | 4 | 92 | 9 | founding, level 100, prestige |

## Families

Each sigil belongs to one family (its `category`). A family sets its motifs, realm "physics", palette and identity path.

| Family | Element | Behavior domain | Realm signature |
|---|---|---|---|
| **thrift** | ember | spending less, intention | gentle rising tension, low volatility |
| **vault** | stone | reserves, protection | rising plateau, very low volatility, high contrast |
| **flow** | water | budgeting, cash flow, automation | wave-shaped tension |
| **harvest** | earth | income, growth, food | sigmoid growth curve |
| **shadow** | dusk | debt, temptations, cutting ties | valley-then-rise, high inversion and contrast |
| **dream** | mist | mindset, learning, forging | noisy, highly surreal |
| **cosmic** | star | consistency, planning, the big picture | spiraling oscillation |
| **lineage** | wood | referrals, community | staircase (generational steps) |
| **primordial** | origin | founding, mastery, prestige | full arc, maximum heart |

## Anatomy of a library sigil

| Field | Sealed? | Purpose |
|---|---|---|
| `id`, `name`, `rarity`, `category`, `version`, `evolutionStage` | ✅ | identity |
| `realmMetadata` | ✅ | the compressed realm ([realm-metadata.md](realm-metadata.md)) |
| `referralCode` | ✅ | referral identity ([referral-identity.md](referral-identity.md)) |
| `lineage` | ✅ | provenance chain ([lineage.md](lineage.md)) |
| `cryptographicSeal` | — | the seal itself ([cryptographic-sealing.md](cryptographic-sealing.md)) |
| `description`, `lore`, `glyph`, `unlockExamples` | ❌ | presentation; can be localized without re-sealing |
| `mcpMethods` | ❌ | MCP interface binding and the symbolic `invokeEffect` |

## Lifecycle

```
earned/forged ──► sealed v1 (stage 0, dormant)
      │
      ├─ gains sigil XP from tasks in its family
      ├─ continuum triggers fire (task.completed, streak.extended, …)
      ▼
evolve (commit) ──► re-sealed v2 (stage 1, kindled), prevSealDigest = v1 digest
      │
      ├─ craftWith(other) ──► new sigil, lineage includes parent:<id>@v<n>
      ├─ invoke() ──► symbolic effect, no state change except counters
      └─ getReferralIdentity() ──► code shared → lineage grows → re-seal
```

## Equipping

A user equips **one sigil per family** (sigil slots unlock every 10 levels). The equipped sigil:

- receives 50% of task XP for tasks whose tags match its family (other owned sigils of that family get 10%)
- is the default sigil for `invoke` and for referral sharing
- sets the user's crest if its family is their dominant [identity path](progression.md#sigil-identity-paths)

## Glyphs

`glyph` is a plain-language description that `sigil.toSymbol()` and icon artists consume. The renderer adds the rarity frame and stage ornaments. See [Sigil Forge icon guidelines](sigil-forge.md#icon-guidelines).
