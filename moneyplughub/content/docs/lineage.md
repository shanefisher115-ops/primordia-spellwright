# How sigil lineage works

**Lineage** is a sigil's provenance: an ordered, append-only list recording where it came from and who has carried it. It's sealed with a hash chain (see [cryptographic sealing](cryptographic-sealing.md#lineage-protection)).

## Entry types

| Entry | Meaning | Example |
|---|---|---|
| `genesis:<origin>` | Root of all lineage. Always first. | `genesis:moneyplughub` |
| `forge:<forgeKey>` | Which forge issued it | `forge:mph-root`, `forge:mph-user-forge` |
| `user:<uh_ref>` | Creator of a user-forged sigil | `user:uh_7f3a91c2e05b4d18` |
| `steward:<uh_ref>` | A bearer of the sigil (library copy holder, crafter) | `steward:uh_02bd44e19a7c6f30` |
| `parent:<sigilId>@v<n>` | Crafting parent, pinned to a sealed version | `parent:sig_obsidian_vault@v1` |
| `clan:<clanId>` | Joined to a lineage clan (v2.2) | `clan:tidewardens` |

In library content, `steward:{{bearerUserId}}` is a **symbolic placeholder**. When a user earns the sigil, their personal copy is issued with the placeholder replaced by their `uh_` reference and sealed fresh.

## Two kinds of lineage

1. **Sigil lineage** is the provenance of one object (the list above).
2. **User lineage** is the referral tree: who joined through whose referral code. It's stored server-side as edges `ancestor → descendant` with `generation` (1 = direct). It surfaces in sigils when a descendant crafts with or receives a sigil connected to the ancestor.

## Growth rules

- **Append only.** Entries are never removed or reordered. Each append re-seals the sigil (`version + 1`).
- **Steward appends** happen when a sigil is issued to a user, when a crafted sigil is created (the crafter), and when a sigil is transferred (v2.2 trading). Lineage is capped at 64 entries. Past that, the oldest steward entries are folded into a `steward:folded-<n>` summary whose chain value is preserved in `lineageProof`.
- **Depth** (user lineage) is the longest chain of active descendants below a user.
- **Active** means at least 1 completed task in the last 14 days. Inactive branches still exist but don't count for bonuses or prestige.

## What lineage gives you

| Benefit | Rule (from `data/progression.json`) |
|---|---|
| Ongoing XP share | +5% of direct descendants' task XP, +2% from gen 2, +1% from gen 3, capped at 500/day. This is a **bonus** and is never taken from descendants. |
| Milestone gifts | Descendant reaches level 10 (+200), level 25 (+500), rare+ achievement (+100), first forge (+150) |
| Self bonus | +0.02 additive XP per lineage depth level (max +0.10) |
| Evolution acceleration | −3% sigil XP requirement per active direct descendant owning a same-family sigil (max −30%) |
| Lineage prestige | Score-based tiers: Seedling → Sapling → Rootkeeper → Grovewarden → Elder → World-Tree |
| Achievements | `ach_lineage_*`: referrals, depth 2/3/5, descendant success, clan goals |
| Sigils | Kindred Spark, Rootbound Lineage, Elder Tree, First Hearth |

## Integrity

- Lineage is protected by the hash chain plus the signature. Any edit breaks `lineageIntact`.
- `parent:` references must verify recursively, up to depth 8.
- Self-referral, device or payment clustering, and inactive "ghost" descendants are excluded from all lineage bonuses.
- Lineage carries **no personal data**: only salted hashes and sigil ids.
