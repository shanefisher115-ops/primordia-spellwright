# How progression works

Data: [`data/xp-curve.json`](../data/xp-curve.json), [`data/progression.json`](../data/progression.json).

## XP curve (levels 1 → 100)

```
xpToNext(L) = round_to_nearest_10( 25 · L^1.2 + 75 )
```

| Level | XP to next | Cumulative XP at level |
|---|---|---|
| 1 | 100 | 0 |
| 10 | 470 | 2,280 |
| 25 | 1,260 | 14,740 |
| 50 | 2,810 | 64,460 |
| 75 | 4,520 | 154,950 |
| 99 | 6,280 | 283,490 |
| 100 | — (max) | 289,770 |

At about 250 XP/day (3-4 tasks plus streak bonus), level 50 takes about 8-9 months and level 100 about 3 years, before achievement XP and multipliers. The table in `xp-curve.json` lists `xpToNext`, `cumulativeXp`, `title`, `tier` and `rewards` for all 100 levels.

## Tiers, titles and unlocks

| Levels | Tier | Sigils unlockable in tier |
|---|---|---|
| 1-9 | Kindling | Ember Ledger, Copper Seed, Quiet Coin, Morning Ledger, Tally Mark |
| 10-19 | Saver | Ration Rune, Hearth Knot, Pantry Glyph, Small Tide, Lantern of Lists, Mended Cloak, First Stone, Gatekeeper's Lock, Iron Receipt, Wayfarer's Token, Severed Thread |
| 20-29 | Steward | Twin Flame Budget, Saltwater Seal, Riverstone Compact, Hollow Cart, Whispering Ledger, Wellspring |
| 30-39 | Keeper | Thornguard, Silver Barter, Lattice of Accounts, Ninefold Streak, Moon Pantry, Unbound Chain, Verdant Coil, Kindred Spark |
| 40-49 | Warden | Obsidian Vault, Ashen Phoenix, Mirror of Inversion, Oracle of Margins |
| 50-59 | Architect | Starforged Covenant, Dreamwright's Quill, Tidecaller, Gilded Harvest, Rootbound Lineage, Fateweaver's Loom, Debtbreaker Crown |
| 60-69 | Sovereign | Sovereign Flow, Leviathan Reserve |
| 70-79 | Oracle | Crown of Unbinding, Aurora Concord |
| 80-89 | Mythwright | Nightforge Eclipse, Elder Tree, Celestial Ledger |
| 90-100 | Primordial | Primordium Heart (guaranteed at 100) |

"Unlockable" means the sigil can be earned once the tier is reached. The deed itself (task or achievement) still has to be done. If the deed is done earlier, the sigil is granted as *latent*: it's sealed but stays dormant and can't evolve until the tier is reached.

The First Hearth (founders, or the First Fire referral tier), Void Seed (Prestige I) and Ouroboros Ledger (Prestige V) are outside the level track.

**Titles:** `<Tier> <roman numeral>`, with named milestone titles at 1 (Newly Kindled), 10 (Sworn Saver), 25 (Steward of the Hearth), 50 (Grand Architect), 75 (Oracle of the Long Arc), 99 (Threshold of Origin) and 100 (Primordial Sovereign).

**Level rewards:** a forge charge every 5 levels, a sigil slot and a tier frame every 10 levels, a title badge at each tier start, permanent +5% XP at 25, 50 and 75, and prestige plus 5 forge charges at 100.

## XP formula

```
finalXp = floor( baseXp × (1 + Σ additive) × Π multipliers )
Σ additive ≤ 1.0      Π multipliers ≤ 2.0
```

| Additive bonus | Value |
|---|---|
| Streak | +1% per streak day, max +50% |
| Mastery | +2% per rank in the task's category, max +10% |
| Identity class affinity | +10% if the task's tags match the class |
| Lineage depth | +2% per depth level, max +10% |
| Level milestones | +5% each at 25, 50, 75 |

| Multiplier | Value |
|---|---|
| Prestige | 1 + 0.10 × rank |
| Season | up to ×1.25 on featured tags |

**Anti-abuse:** repeat decay per task period, a soft cap of 1,500 XP/day (above it, XP pays at 25%), and evidence for structural tasks.

## Streak system

- A day counts if at least one task is completed. Days roll over at 04:00 local time.
- Milestone bonuses at 3, 7, 14, 30, 60, 90, 180 and 365 days.
- **Shields:** a streak shield at 7, 30, 90 and 180 days (hold 2) auto-covers a missed day. A golden shield at 365 covers up to 3 consecutive days.
- **Rest days:** up to 4 pre-scheduled per month. They're neutral.
- **On break:** the current streak resets and the longest is kept. A **comeback** within 2 days of breaking a 14+ day streak grants a +10% bonus for 3 days and Ashen Phoenix progress.

## Mastery system

Per category: Untried → Novice (5) → Apprentice (15) → Adept (25) → Expert (60) → Master (100) completions. Structural thresholds are 1/3/5/12/20. Each rank adds +2% XP in that category and a frame ornament. Master unlocks the category's mastery achievement.

## Prestige system

- Unlocked at level 100. Level resets to 1. **Everything else is kept**: sigils, achievements, lineage, mastery, streak and savings stats.
- Ranks I-V with multipliers ×1.1 → ×1.5. Prestige I grants **Void Seed**, and Prestige V grants **Ouroboros Ledger**. Ranks 6+ are cosmetic, with +0.05 each up to the 2.0 cap.
- Seasonal prestige (v2.2) runs separately and resets quarterly.

## Financial identity classes

Chosen at onboarding and changeable every 30 days. A class is a lens, not a lock.

| Class | Focus | Affinity tags | Starter sigil | Path |
|---|---|---|---|---|
| Guardian | security, reserves | saving, emergency-fund, insurance, security | First Stone | vault |
| Chainbreaker | debt elimination | debt, bills | Iron Receipt | shadow |
| Cultivator | income growth | income, learning | Copper Seed | harvest |
| Ascetic | spending less | behavior, shopping, lifestyle | Quiet Coin | thrift |
| Navigator | budgeting, systems | budgeting, automation, planning, tracking | Tally Mark | flow |
| Hearthkeeper | household costs | food, home, utilities | Hearth Knot | thrift |
| Dreamer | mindset | reflection, goals | Whispering Ledger | dream |
| Kinbinder | community | social | Kindred Spark | lineage |

## Sigil identity paths

The user's **path** is the sigil family with the most accumulated sigil XP. It's shown as a crest, and each path has 4 ranks at 0 / 2,000 / 8,000 / 25,000 family sigil XP:

| Family | Crest | Ranks | Capstone |
|---|---|---|---|
| thrift | Lantern | Ember-Hand → Listkeeper → Mender → Lantern-Sage | Lantern of Lists |
| vault | Keyhole | Stonelayer → Sealwarden → Obsidian Keeper → Leviathan's Voice | Leviathan Reserve |
| flow | Wave | Tide-Watcher → Channeler → Tidecaller → Sovereign of Rivers | Sovereign Flow |
| harvest | Sheaf | Sower → Vinetender → Reaper → Gilded Steward | Gilded Harvest |
| shadow | Broken Link | Thread-Cutter → Chainbreaker → Mirror-Walker → Unbound | Crown of Unbinding |
| dream | Quill | Whisperer → Margin-Reader → Dreamwright → Eclipse-Forger | Nightforge Eclipse |
| cosmic | Star | Stargazer → Lattice-Mapper → Fateweaver → Celestial Scribe | Celestial Ledger |
| lineage | Tree | Sparkgiver → Rootbinder → Grove Keeper → Elder | Elder Tree |

## Lineage prestige

`score = 100·activeDirect + 40·activeGen2 + 15·activeGen3 + 250·(depth − 1) + 50·descendantRareAchievements`

Tiers: Seedling (0) → Sapling (100) → Rootkeeper (500) → Grovewarden (2,000) → Elder (6,000) → World-Tree (20,000).

## Referral prestige tiers

Spark (1) → Torch (3) → Beacon (5) → Lighthouse (15) → Constellation (25) → First Fire (100) active referrals. See [referral identity](referral-identity.md#referral-prestige-tiers).

## Lineage XP bonuses

- +300 XP to the referrer when a referee completes their first week, and +150 XP to the referee on joining.
- Ongoing bonus share of descendants' task XP: 5% / 2% / 1% for generations 1 / 2 / 3, capped at 500/day, active descendants only.
- Descendant milestone gifts: level 10 (+200), level 25 (+500), rare+ achievement (+100), first forge (+150).
