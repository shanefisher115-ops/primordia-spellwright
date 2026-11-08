# How achievements work

`data/achievements.json` holds **144 achievements**. Each one has an `unlockCondition` written in the **MPH Condition DSL**. The engine re-evaluates it after every progression event.

| Type | Count | Examples |
|---|---|---|
| `streak` | 12 | 3 → 1,000 day streaks |
| `milestone` | 21 | first task, debt-free, task counts, active days (consistency without streak pressure), first prestige |
| `xp` | 19 | lifetime XP thresholds, level thresholds |
| `savings` | 15 | cumulative savings, emergency-fund months, savings rate |
| `sigil` | 30 | collection size, rarity owned, craft/evolve/forge/verify/invoke, family completion |
| `behavioral` | 35 | category mastery up to grandmaster, weekly rituals, no-spend days, impulse cool-offs, negotiation |
| `lineage` | 12 | referrals, lineage depth, descendant success, clan goals |

Rarity spread: 22 common, 37 uncommon, 39 rare, 31 mythic, 15 primordial.

## Evidence

Each achievement declares `evidence`:
- **`system`** (100 achievements) unlocks from activity the server recorded itself.
- **`verified`** (21 achievements: savings, debt, income, subscription savings, automation) also needs data from a linked-account provider. Amounts the user types in never count.

On a server, only the condition evaluator grants achievements, and each unlock comes with an Ed25519-signed receipt. See [achievement-proofs.md](achievement-proofs.md).

## Rewards

- **`xpReward`** is paid once and set by rarity: common 40, uncommon 120, rare 350, mythic 1,000, primordial 2,500. XP and level achievements pay 0 XP so they don't feed back into themselves. In total, achievements are worth about 73,000 XP, spread over years of play. Tasks are meant to stay the main way to level (see [pacing targets](progression.md#pacing-targets)).
- **Pacing:** XP from achievements and streak bonuses in a single action can take you up to the next level, not past it. Anything above that goes into your **XP reserve**, and each task you complete pays out up to its own XP again from the reserve. See [progression § Bonus XP](progression.md#bonus-xp-and-the-reserve).
- **Ladders:** achievements like "$50 / $100 / … / $50,000 saved" share a path. If several rungs unlock in one action, they all unlock (each with its own receipt), but only the highest one pays XP.
- **`sigilReward`** is granted if the user doesn't own the sigil yet. If they do, it converts to **sigil XP** on the owned copy (250 per rarity step: common 250 up to primordial 1,250), so duplicates still count.
- Unlocking a rare-or-better achievement pays the user's direct ancestor 100 XP (see [lineage](lineage.md)).

## Condition DSL

The DSL is a small, side-effect-free expression language over a read-only context. It's evaluated with a deterministic interpreter, never with `eval`.

### Grammar (informal)

```
expr     := or
or       := and ( '||' and )*
and      := cmp ( '&&' cmp )*
cmp      := sum ( ('=='|'!='|'>='|'<='|'>'|'<') sum )?
sum      := atom ( ('+'|'-') atom )*
atom     := number | string | 'true' | 'false' | 'null'
          | path | call | '(' expr ')' | '!' atom
path     := ident ( '.' ident )*
call     := path '(' args? ')'
args     := (expr | lambda | object) ( ',' ... )*
lambda   := ident '=>' expr
object   := '{' ident ':' atom ( ',' ident ':' atom )* '}'
```

### Context roots

| Root | Contents |
|---|---|
| `stats.streak` | `current`, `longest` |
| `stats.xp` | `lifetime` |
| `stats.level`, `stats.prestige` | integers |
| `stats.tasks` | `completed`, `byCategory.<category>` |
| `stats.rituals` | `completed` (weekly rituals) |
| `stats.activeDays` | days with at least one completed task (no streak needed) |
| `stats.savings` | `total`, `emergencyFund`, `emergencyMonths`, `rateMonthsAtOrAbove(rate)` |
| `stats.debt` | `consumerBalance`, `accountsCleared` |
| `stats.income` | `sideTotal` |
| `stats.subscriptions` | `cancelled`, `annualSavings` |
| `stats.behavior` | `noSpendDays`, `impulsesCooledOff`, `consecutiveLoggingDays`, `consecutiveMealPrepWeeks`, `billsNegotiated`, `consecutiveBudgetMonths`, `journalEntries` |
| `stats.sigils` | `distinctOwned`, `byRarity.<rarity>`, `crafted`, `maxStage`, `verifications`, `forged`, `invocations`, `familyComplete(family)` |
| `stats.lineage` | `activeReferrals`, `depth`, `descendantsAtLevel(n)`, `descendantsWithRarity(r)`, `clanGoalsCompleted` |
| `profile` | `complete`, `identityClass`, `automation.{savings,bills,debt}` |
| `events` | `count(type, filter?)`, `any(type, predicate)` over the user's event log |
| `sigils` | owned sealed sigils: `any(predicate)`, `all(predicate)` |
| `verify(sigil)` | returns the `sigil.verify` result (cached for 24 h) |

### Examples

```
stats.streak.longest >= 90
stats.savings.rateMonthsAtOrAbove(0.20) >= 3
events.any('streak.restarted', e => e.previousLength >= 14 && e.gapDays <= 2)
sigils.any(s => s.realmMetadata.shadowforge.inversion >= 0.8)
profile.automation.savings && profile.automation.bills && profile.automation.debt
```

### Evaluation rules

- A missing path evaluates to `null`, and any comparison with `null` is `false`. Conditions fail closed.
- Lambdas can only read their parameter and constants.
- Evaluation is budgeted to 10,000 steps, and exceeding it means `false` plus a logged warning.
- **When conditions are evaluated:** after `task.completed`, `savings.updated`, `sigil.*`, `lineage.*`, `streak.*` and `level.up` events. Only achievements whose condition references the changed root are re-evaluated.

## Adding achievements

- The id prefix must match `type` (`ach_<type>_<slug>`).
- Set rarity so that a typical engaged user unlocks commons in week 1, uncommons in month 1, rares in months 2-6, mythics in year 1-2, and primordials only through extraordinary persistence.
- Pick a `sigilReward` whose lore matches the deed.
