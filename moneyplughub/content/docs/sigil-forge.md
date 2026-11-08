# How customizable sigils work: Sigil Forge v2.0

The Forge lets users create their **own** sigils, tied to their own financial intentions. It also evolves and crafts existing sigils.

- User-sigil schema: [`schemas/user-sigil.schema.json`](../schemas/user-sigil.schema.json)
- Tuning data: [`data/forge-config.json`](../data/forge-config.json)
- API example: [`api/post-forge-sigil.json`](../api/post-forge-sigil.json)

## Creation rules

1. **Unlock.** The Forge opens at level 5, when the first forge charge is earned.
2. **Cost.** 1 forge charge per sealed creation or craft. Charges come from every 5th level (later: referral tiers and seasonal rewards). The live preview is free.
3. **Every sigil needs an intent.** `intent.statement` (10-140 characters) and a `linkedGoal` (savings, debt, habit, income, spending-cap or learning). A sigil without a real-world anchor is rejected.
4. **Family.** Choose one of the 8 user families. Primordial is never user-creatable.
5. **Limits.** 10 forged sigils per user.

**In the web app:** the Forge screen ([`web/public/js/forgeview.js`](../../web/public/js/forgeview.js)) previews with the same rules the server enforces ([`web/public/js/forge.js`](../../web/public/js/forge.js)). In verified play, only the draft is sent (`sigil.forge` event). The server re-validates it, assigns rarity, derives the realm and soul, and seals the sigil with its Ed25519 key, including the owner in the sealed payload. Anyone can check a forged sigil with `POST /api/sigils/verify`. Not built yet: custom SVG paths, rarity upgrades when the linked goal is completed, crafting, and visibility actually being enforced in sharing. The moderation word list is a small placeholder; production needs a real moderation service.

## Customization options

| Area | Options |
|---|---|
| Name | 3-32 characters, letters, numbers, spaces, `'` and `-` |
| Glyph | base shape (9), primary motif (family motif or global motif), up to 3 secondary motifs, 3-24 strokes, symmetry, 1-3 colors, optional sanitized SVG path |
| Realm | `heart` (clamped to the family band), tension shape (`rising`, `plateau`, `wave`, `sigmoid`, `valley`, `arc`, `staircase` or a `custom` 8-point curve), volatility, noise, surrealism, inversion, contrast, up to 8 motifs |
| Lore | up to 600 characters |
| Visibility | `private`, `lineage` (visible to ancestors and descendants) or `public` |

The forge **derives** the rest: `cosmicWeb` (from the chosen motifs, capped by rarity), `continuum` (family default transitions; the count depends on rarity), `soul`, `referralCode` and the seal.

## Validation

Validation runs on every draft and at sealing. **Errors** block sealing, and **warnings** lower the score:

- **Errors:** schema failure, name collision, moderation hit, primordial family, unknown motif, glyph too complex, unsafe SVG, missing intent, brand impersonation.
- **Warnings:** heart clamped, flat curve, low contrast, inaccessible palette (< 3:1), vague intent (no amount, date or tasks).
- **Score:** `100 − 15·warnings + 10 (goal has amount and date) + 5 (lore ≥ 120 chars)`, clamped to 0-100.

## Rarity curve

**Forged sigils.** Rarity comes from the validation score and the creator's level, never from payment:

| Rarity | Requirements |
|---|---|
| common | default |
| uncommon | score ≥ 60 and level ≥ 10 |
| rare | score ≥ 75, level ≥ 30, and the goal has a target amount |
| mythic | score ≥ 90, level ≥ 60, **and the linked goal has been completed** |

A forged sigil whose goal is later completed is **re-sealed at the next rarity** (once). Achieving the intent is how custom sigils grow.

**Random drops** (task chests, season rewards) use tier-based weights in `forge-config.json#rarity.dropWeights`. They range from 80/18/2/0/0 (common/uncommon/rare/mythic/primordial) at the Kindling tier to 18/32/33/16/1 at the Primordial tier.

## Evolution system

Six stages, which map to continuum phases:

| Stage | Phase | Sigil XP | Owner level | Ornament |
|---|---|---|---|---|
| 0 | dormant | 0 | — | none |
| 1 | kindled | 600 | unlock level | inner ring |
| 2 | awakened | 2,000 | +5 | inner ring + 4 rays |
| 3 | radiant | 6,000 | +12 | halo |
| 4 | ascendant | 15,000 | +20 | halo + orbiting motes (also needs lineage depth ≥ 1 or one craft) |
| 5 | transcendent | 40,000 | +30 | full animated corona (needs a transition into `transcendent`) |

- **Sigil XP:** 50% of matching-family task XP goes to the equipped sigil, scaled by the rarity multiplier (1.0 / 1.15 / 1.3 / 1.5 / 2.0).
- **Cap:** a sigil can't evolve past its number of continuum transitions (library: common 2, uncommon 3, rare 3, mythic 4, primordial 5). Crafting adds a transition.
- **Lineage acceleration:** −3% XP requirement per active direct descendant owning a same-family sigil (max −30%).
- **On evolve:** the name gains a stage prefix (*Kindled Obsidian Vault*), heart +3, the tension curve is reweighted toward its peak, the soul is unchanged, and the sigil is re-sealed as `version + 1`.

## Crafting (combining sigils)

`sigil.craftWith(other)` / Forge "Fuse":

- **Cost:** 1 forge charge. Owner level ≥ 15.
- **Family:** from the matrix in `forge-config.json#crafting.familyMatrix`. A same-family craft yields that family. **Forbidden:** any primordial parent, and `shadow + lineage` (debts aren't passed down).
- **Rarity:** two parents of the same rarity yield that rarity. Otherwise, the lower rarity +1 step, capped at the higher. Then an upgrade roll: common 10%, uncommon 12%, rare 18% (→ mythic). Crafting never yields primordial.
- **Realm merge:** see [compression § Crafting merge](compression.md#crafting-merge).
- **Parents** are kept, gain an "echoed" ornament, and have a 7-day craft cooldown.
- **Lineage:** `parent:<id>@v<n>` entries for both parents, pinned to their sealed versions.

## Sigil families

Families define the motif vocabulary, heart band, palette, crafting behavior and identity path. See [sigils.md § Families](sigils.md#families) and `forge-config.json#families`.

## Icon guidelines

- 64×64 viewBox with a 4px safe margin. It must read at **24px** and at 512px.
- One base shape and one primary motif. Up to 3 secondary motifs. 3-24 strokes. Prefer symmetry.
- Line weight `= 1.5 + 2 × shadowforge.contrast`.
- **The renderer draws** the rarity frame and stage ornaments. Creators never draw them.
- Up to 3 colors, either from the family palette or custom colors passing 3:1 contrast on light and dark backgrounds.
- **Forbidden:** real currency symbols as the primary motif, bank or brand marks, text other than a single rune letter, photos, and hate or moderated symbols.
- Every glyph needs plain-language alt text (used by `sigil.toSymbol` and screen readers).

## Lineage growth rules

- A forged sigil's lineage starts as `genesis:moneyplughub, forge:mph-user-forge, user:<creator>`.
- Sharing a forged sigil with `lineage` or `public` visibility makes it referral-capable. Invitees who join through it get a common sigil of the same family, and the forged sigil's lineage gets a `steward:` entry only if it's transferred (v2.2).
- Crafted sigils inherit nothing from parents' lineage except the `parent:` references. Provenance is reached by following those references.

## Referral identity rules

- Each sealed forged sigil receives its own `MPH-<STEM>-<TAIL>` code, with the stem taken from its name.
- Private sigils have codes, but they can't be shared until visibility is raised.
- Retiring a forged sigil (`status: retired`) tombstones its code. Lineage edges already created are kept.
