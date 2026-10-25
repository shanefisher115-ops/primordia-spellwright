# How achievements work

`data/achievements.json` holds **121 achievements**. Each one has an `unlockCondition` written in the **MPH Condition DSL**. The engine re-evaluates it after every progression event.

| Type | Count | Examples |
|---|---|---|
| `streak` | 10 | 3 → 730 day streaks |
| `milestone` | 16 | first task, debt-free, task counts, first prestige |
| `xp` | 19 | lifetime XP thresholds, level thresholds |
| `savings` | 15 | cumulative savings, emergency-fund months, savings rate |
| `sigil` | 25 | collection size, rarity owned, craft/evolve/forge/verify, family completion |
| `behavioral` | 24 | category mastery, no-spend days, impulse cool-offs, negotiation |
| `lineage` | 12 | referrals, lineage depth, descendant success, clan goals |

Rarity spread: 20 common, 34 uncommon, 33 rare, 22 mythic, 12 primordial.

## Evidence

Each achievement declares `evidence`:
- **`system`** (100 achievements) unlocks from activity the server recorded itself.
- **`verified`** (21 achievements: savings, debt, income, subscription savings, automation) also needs data from a linked-account provider. Amounts the user types in never count.

On a server, only the condition evaluator grants achievements, and each unlock comes with an Ed25519-signed receipt. See [achievement-proofs.md](achievement-proofs.md).

## Rewards

- **`xpReward`** is paid once. XP and level achievements pay 0 XP so they don't feed back into themselves.
- **`sigilReward`** is granted if the user doesn't own the sigil yet. If they do, it converts to **sigil XP** on the owned copy (1000 for rare, scaled by rarity), so duplicates still count.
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
