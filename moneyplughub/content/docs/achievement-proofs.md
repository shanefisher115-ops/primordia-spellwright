# How achievements are proven

An achievement is only worth something if the user couldn't have given it to themselves. MoneyPlugHub gets there with four rules:

1. **Clients report events, servers grant achievements.** No API accepts "I unlocked X".
2. **Every achievement declares the evidence it needs** (`evidence` in `data/achievements.json`).
3. **Every unlock produces a signed receipt** that anyone can verify, and that no client can create.
4. **The event log is hash-chained**, so the history behind a receipt can't be quietly rewritten.

The reference implementation is in [`web/server`](../../web/server). Its schema is [`schemas/achievement-receipt.schema.json`](../schemas/achievement-receipt.schema.json).

## 1. Who decides

```
client ── POST /api/events { type: "task.complete", taskId } ──► server
                                                                 │ validates input
                                                                 │ applies game rules to ITS copy of the account
                                                                 │ evaluates every unlockCondition
                                                                 │ signs a receipt per unlock
client ◄──────────── { result, state (incl. receipts) } ─────────┘
```

- The event API only has fixed event types: `profile.create`, `profile.update`, `task.complete`, `savings.self-report`, `sigil.equip`, `sigil.unequip`, `sigil.evolve`, `sigil.invoke`, `sigil.verify`, `account.reset`, plus `clock.advance` on development servers only. Each handler validates its fields and calls one rule. Unknown types are rejected with 400, and extra fields are ignored.
- The browser holds a **mirror** of server state for display. Editing the mirror in devtools changes nothing, because the next response replaces it.
- **Time is server time.** The client clock is never read. Repeat limits, streak days and cooldowns are all computed on the server.
- The same rules code (`web/public/js/game.js`) runs in the browser's offline demo and on the server. The server runs it in `authority` mode, which reads verified stats only from evidence and routes every unlock through the receipt signer.

## 2. Evidence levels

| Level | Inputs come from | Achievements | Example |
|---|---|---|---|
| `system` | Activity the server recorded and timestamped itself: task completions, streaks, XP, levels, sigils, invocations, verifications | 100 | 30-day streak, 100 tasks, own 10 sigils |
| `verified` | Server records **plus** data from a linked-account provider | 21 | $5,000 saved, 3-month emergency fund, debt-free, bills on autopay |

An achievement is `verified` when its condition reads `stats.savings`, `stats.debt`, `stats.income`, `stats.subscriptions` or `profile.automation`. On a server, those stats are computed **only** from evidence records written by the provider endpoint:

| Evidence kind | Fields | Feeds |
|---|---|---|
| `savings-deposit` | `amount`, `account` (`general` / `emergency`) | `stats.savings.total`, `emergencyFund` |
| `monthly-expenses` | `amount` | the denominator of `emergencyMonths` |
| `emergency-balance` | `amount` | not read by achievements; confirms the $1,000 emergency fund task (balance of accounts marked as the emergency fund) |
| `income` | `amount` | `stats.income.sideTotal` |
| `debt-cleared` | none | `stats.debt.accountsCleared` |
| `debt-balance` | `amount` | `stats.debt.consumerBalance` (latest) |
| `subscription-cancelled` | `amount` (per year) | `stats.subscriptions.cancelled`, `annualSavings` |
| `automation` | `what` (`savings` / `bills` / `debt`) | `profile.automation.*` |

The following never count toward verified stats:
- amounts the user types in (`savings.self-report`), which are kept only as personal notes
- the user's own monthly-expense estimate. Otherwise anyone could enter $1 of expenses and claim a 6-month fund.
- ticking off tasks such as "Automate your savings"

**What `system` does and doesn't prove.** A `system` receipt proves the server recorded the activity at real times, within the repeat limits, soft caps and streak rules. It doesn't prove the user really brewed coffee at home. Those tasks are self-reported by nature, which is why they're rate-limited and carry small rewards. Keep anything with real value behind `verified` achievements: tradable sigils, marketplace items, partner perks.

**Bank connections.** The web app can link a bank through Plaid and turn read-only bank data into these evidence records itself (`web/server/bank.mjs`; see `web/README.md` → Bank connection). The same evidence also marks matching money tasks as bank-verified. Six structural tasks, including the emergency fund, savings and bill automation, and paying off debt, go further. They can only be completed with that evidence: tapping one records a claim that pays nothing until the bank confirms it (`progression.json#bankVerification`, `required: true`).

**Where evidence comes from.** In production, an account-aggregation provider sends evidence through a server-to-server webhook (`POST /api/provider/evidence`, authenticated with `x-provider-token`) after the user links an account. The provider integration itself (which provider, consent screens, data retention) is a product and compliance decision. On a development server (`--dev`), the profile page has a **Simulate a bank sync** panel instead. Receipts from it are marked `development`.

## 3. Receipts

Every unlock on a server returns a receipt in `state.receipts[achievementId]`:

```json
{
  "payload": {
    "format": "mph.achievement-receipt/1",
    "receiptId": "rcpt_e393c62af6fa986a3d1d4024",
    "userRef": "uh_ccbf5b77d8752a8a",
    "achievementId": "ach_savings_ef_3mo",
    "rarity": "rare",
    "evidenceLevel": "verified",
    "conditionHash": "sha256:…",
    "bindings": { "stats.savings.emergencyMonths": 3.25 },
    "eventLogHead": "sha256:…",
    "issuedAt": "2026-10-17T03:21:07.512Z",
    "environment": "production",
    "keyId": "mph-receipts-ebdb98dec546"
  },
  "seal": { "alg": "Ed25519", "canonicalization": "JCS-RFC8785", "payloadDigest": "sha256:…", "signature": "…" }
}
```

- **`bindings`** are the exact values the condition read when it came out true. The condition interpreter records them as it evaluates. They show *why* the achievement unlocked.
- **`conditionHash`** pins the exact rule text, so a later content change doesn't silently change what an old receipt meant.
- **`eventLogHead`** ties the receipt to the user's event history at that moment.
- **Signing:** `signature = Ed25519("mph-receipt-v1\n" + sha256(JCS(payload)))`. The private key is generated on first start in `web/.data/keys.json`. In production it belongs in a KMS or HSM.
- **Public key:** `GET /.well-known/mph-receipt-keys.json` returns the key as JWK.

### Verifying a receipt

`POST /api/receipts/verify { receipt }` (no sign-in needed) checks:

| Check | Meaning |
|---|---|
| `digest` | The payload is recomputed and hashed. Any edit to the payload fails here. |
| `signature` | Ed25519 over the recomputed digest. A forger signing with their own key fails here, even if their digest is correct. |
| `keyTrusted` | `keyId` is a key this server published. |
| `notRevoked` | Not on the revocation list. Starting over revokes all of an account's receipts. |
| `achievementExists` | The achievement still exists. |
| `production` | Issued by a production server. Development receipts are `valid` but not `productionValid`. |
| `conditionCurrent` | Informational: whether the rule text has changed since issue. |

Anyone with the public key can also verify offline, by repeating the digest and signature steps. The revocation check is the only part that needs the server.

## 4. The event log

The event log is a Chronicle (`primordia-spellwright/chronicle`): besides its own fields, an event keeps its number (`seq`), who did it when it wasn't the player (`actor`: `bank:…`, `partner:…`, `server:<keyId>`), the earlier events it follows from (`cause`), the ones it vouches for (`approves`) and the reason (`why`). `GET /api/receipts/story?achievement=<id>` reads those links to say who issued a receipt, why, what caused it, who approved it and what it became. Events recorded before these links existed still verify; their story has who and why only.

Each event is chained: `h_i = sha256(h_{i-1} + ":" + JCS(event))`, starting from `sha256("mph-events-v1")`. `GET /api/audit` recomputes the chain and reports the first broken link. Editing, inserting or deleting a past event, even directly in the database, breaks every later hash and no longer matches the `eventLogHead` in receipts issued after it.

## 5. The offline demo

The browser-only mode still exists for trying the game without a server. It's labeled **Unverified demo** in the app, issues no receipts, and its achievements show as "unverified". Its saves can be edited and imported freely, which is exactly why nothing earned there counts.

## Threats this covers, and what's left

| Attempt | Result |
|---|---|
| Call an "unlock" endpoint or send an unknown event | 400. Only fixed event types exist. |
| Inject `achievements` or `xp` through `profile.update` | Extra fields are ignored. |
| Edit browser storage or the in-memory state | It's replaced by the server's state on the next response. |
| Import a doctored save | Disabled in server mode. |
| Change the device clock to fake a streak | Server time only. Time travel exists only on development servers. |
| Type in large savings | Kept as a note only. Verified achievements read provider evidence. |
| Edit a receipt, or sign a fake one | Digest or signature check fails. |
| Rewrite history in the database | The audit detects the broken chain. |
| Reuse receipts after starting over | Revoked. |

Still on you for production:
- **One account per person.** Accounts use passkeys ([web/README.md](../../web/README.md#accounts)), but someone can still create several. Rate limits slow scripted farming of `system` achievements. Deduplicating linked bank accounts is the practical fix.
- **The linked-account provider** and its consent flow.
- **Key custody.** Move the signing key into a KMS.
- **Postgres** in place of SQLite if you run more than one server process.
