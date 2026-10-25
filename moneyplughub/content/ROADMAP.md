# MoneyPlugHub Roadmap

The current content layer is **v2.0**: tasks, achievements, sealed sigils, realm metadata, Forge v2.0, the MCP interface and progression. The releases below build on it in order. Each feature lists the content and schema work it needs, because this layer defines the contracts that the engine implements.

---

## v2.1: "Kindred" (social foundations and seeing realms)

**Theme:** make sigils and progress visible to other people without exposing money.

| Feature | Scope | Content and schema work |
|---|---|---|
| **Social profiles** | Public profile card: level, title, crest, equipped sigils, streak, achievements. No balances or amounts. | `profile-public.schema.json` with a privacy allow-list |
| **Friends and follows** | Mutual friends; follow without referral | `social-edge` schema distinct from lineage edges |
| **Kudos and encouragement** | One-tap reactions on milestones, plus "ember" gifts that add +1 day to a friend's shield bank (max 1/week) | achievements: `ach_social_*` (10 new) |
| **Realm visualization v1** | 2D realm renderer driven by `realmMetadata`: hub-and-spoke regions, tension-curve sky gradient, continuum phase animations | `realm-render-hints` in forge-config, a per-family art bible, and phase keyframe specs |
| **Realm cards** | Shareable static image of a sigil's realm, with its referral code embedded | OG-image spec and alt-text rules |
| **Lineage tree view** | Interactive lineage graph (salted, opt-in names) | lineage display privacy rules |
| **AI coaching, preview** | Weekly reflection generated from task history and sigil invocations. Read-only, with no recommendations about specific financial products. | coaching prompt contracts and a safety policy doc |
| **Sigil evolution trees v1** | A visual tree per library sigil showing all 6 stages, named stage variants and ornament art | `evolutionTree` block per sigil (stage names, glyph deltas) |
| **Content** | +60 tasks (seasonal, couples or household, low-income-specific), +30 achievements | |

**Exit criteria:** realm renderer passes a 24px glyph legibility review, the privacy review signs off public profiles, and the coaching preview has zero product-recommendation outputs in a red-team set.

---

## v2.2: "Concord" (clans, trading and seasons)

**Theme:** group play and an economy of sigils.

| Feature | Scope | Content and schema work |
|---|---|---|
| **Lineage clans** | Groups of 5-50 formed at the Lighthouse referral tier or by invitation. Clan crest is a forged clan sigil. Shared goals, clan realm, clan chat. | `clan.schema.json`, `clan:` lineage entries, clan goal DSL roots (`stats.clan.*`), Aurora Concord rules |
| **Clan goals** | Collective challenges ("the clan cancels 50 subscriptions", "120 no-spend days this month") | 40 clan task templates, 15 clan achievements |
| **Sigil trading** | Owner-to-owner transfer of eligible sigils. Both owners countersign, and a `steward:` entry is appended and re-sealed. | `trade-offer.schema.json`, `ownerCountersignature` required, a tradeability matrix (deed-bound sigils such as Debtbreaker Crown and Leviathan Reserve are **soulbound** and can't be traded) |
| **Trade integrity** | Escrowed swaps, 24 h cancel window, wash-trade detection, no cash or currency in v2.2 (sigil-for-sigil only) | trade rules doc, revocation-on-fraud policy |
| **Sigil prestige seasons** | Quarterly seasons with a theme family, a season pass track (free), featured tags at ×1.25 XP, a season sigil and a season level that resets | `season.schema.json`, 4 season content packs, season-exclusive sigils (non-tradeable for the first 30 days) |
| **Seasonal prestige** | Season levels 1-50, with a seasonal crest tint by final rank | season XP curve |
| **Sigil evolution trees v2** | Branching evolution: at stage 3, choose one of two branches (e.g. Obsidian Vault → *Bastion* or *Mirror*), each with a distinct realm drift | branch definitions per rare+ sigil, branch-aware compression rules |
| **Realm visualization v2** | 3D/isometric realms, clan realms that merge members' cosmic webs, and live weather from `volatility` | merged-realm compression rules |
| **AI coaching v1** | Goal-aware coach that suggests tasks, explains its reasoning and narrates realms. Uses only summarized context. It's opt-in, and the user owns their coaching data. | coach persona per identity class, guardrail spec, evaluation rubric |

**Exit criteria:** trades can't break verification (fuzzed), soulbound rules are enforced, a season runs end-to-end on staging, and the clan goal evaluator is deterministic.

---

## v3.0: "Primordia" (creator marketplace and the open sigil network)

**Theme:** sigils leave the app. Creators, other apps and agents become first-class.

| Feature | Scope | Content and schema work |
|---|---|---|
| **Creator marketplace** | Vetted creators publish **sigil templates** (glyph, lore, realm tuning, linked task packs) that users forge from. Creators earn reputation and forge-charge revenue share. Templates pass Forge validation, moderation and brand checks. | `sigil-template.schema.json`, creator verification, marketplace listing schema, content policy |
| **Task packs** | Creators and partners publish task packs (e.g. "First apartment", "Paying off student loans", "Freelancer taxes"), reviewed for accuracy and safety | `task-pack.schema.json`, review checklist |
| **Cross-app MCP sigil interoperability** | A federated key manifest lets partner apps verify, display and grant perks for MPH sigils. External forges can be registered and sign their own sigil namespaces (`ext:<forge>/…`) under an MPH-signed delegation. | `federation-manifest.schema.json`, delegation certificates, `mph.sigil/3.0` interface (adds `sigil.attest`, `sigil.present` for selective disclosure) |
| **Selective disclosure** | Prove claims ("holds a rare+ vault sigil", "streak ≥ 90") without revealing the sigil itself, using hash-based presentations | presentation format spec |
| **AI financial coaching v2** | Long-horizon planning coach with realm-native storytelling, clan-level coaching, and agent-to-agent use through MCP (e.g. a budgeting agent invokes the user's sigils). Strict boundary: education and behavior only, no individualized investment advice, with a human-escalation path. | coaching contracts v2, audit log format |
| **Sigil evolution trees v3** | Community-voted seasonal branches, and lineage-linked evolutions (stage 5 variants unlocked by descendants' deeds) | |
| **Realm visualization v3** | Explorable realms, realm "portals" between lineage members, and an exportable realm scene (glTF) for the PrimordiaOS movie/Blender pipelines in `../src/pipelines` | realm-to-scene export contract |
| **Prestige seasons at scale** | Cross-clan season leagues, Hall of Origins, a yearly "Primordial Convergence" event | league schema |
| **Trading v2** | Marketplace listings for tradeable sigils and templates. Any real-currency component is subject to legal and compliance review before launch and isn't assumed. | |

**Exit criteria:** at least 2 partner apps verify MPH sigils through federation, the marketplace launches with a moderation SLA, and coaching passes an external safety review.

---

## Cross-cutting tracks (all releases)

- **Accessibility:** every glyph has alt text, realms have a reduced-motion mode, and colors meet the contrast rules.
- **Localization:** unsealed fields (`description`, `lore`, `glyph`) are localized, and sealed fields are never localized.
- **Key management:** forge key rotation every 12 months, published manifest, revocation drills.
- **Privacy:** no balances in social or MCP surfaces without explicit consent, salted user references everywhere, data export and deletion.
- **Financial safety:** behavioral guidance only, regular content review for accuracy, and no tasks that require spending to "unlock" savings.
