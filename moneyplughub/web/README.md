# MoneyPlugHub web app

A playable version of MoneyPlugHub 2.0, built on the content layer in [`../content`](../content). You can complete real money tasks, earn XP and level up, keep a streak, unlock achievements, and collect, equip, evolve, invoke and verify sigils.

No runtime dependencies and no build step: plain ES modules, a `node:http` server and Node's built-in SQLite. The same API also runs on Cloudflare Workers with D1. That's how the hosted closed beta at https://moneyplughub.com runs; see [`worker/README.md`](worker/README.md). [`DEPLOY.md`](DEPLOY.md) covers the older option of hosting from your own PC.

## Run it

From the `moneyplughub` folder:

```bash
npm run web
```

Open http://localhost:5179. For local testing with time travel and simulated bank sync:

```bash
npm run web:dev
```

## Two modes

| | **Verified (server)**, the default | **Offline demo**, labeled "Unverified demo" |
|---|---|---|
| Who grants achievements | The server's condition evaluator | The browser |
| Where progress lives | The server's database, under your passkey account | This browser's `localStorage` |
| Receipts | Ed25519-signed, one per unlock | None |
| Savings achievements | Only from linked-account evidence | From amounts you type in |
| Time travel / save import | Off (time travel only with `--dev`) | On |

The app uses verified mode whenever the server is reachable. You can switch to the demo from the sign-in screen or Profile, and the demo shows a banner the whole time. How the proofs work, and what they do and don't cover, is in [content/docs/achievement-proofs.md](../content/docs/achievement-proofs.md).

## Accounts

Verified play needs an account. There are no passwords. You sign in with **Google** (when it's set up, see below) or a **passkey**: the device's fingerprint, face or PIN, or a passkey synced by a password manager.

- **Continue with Google:** one button for new and returning players. A new Google user gets an account named after their Google first name. Google handles account recovery, so recovery codes are optional for them.
- **Passkey sign-up:** enter a name, then create a passkey. The server shows **8 recovery codes** once. Each one signs you in a single time if you lose every device.
- **Sign in:** "Continue with Google", "Sign in with a passkey" (no username needed), or a recovery code.
- **Profile → Account & sign-in:**
  - link or unlink Google
  - add or remove passkeys
  - make new recovery codes
  - sign out, or sign out everywhere

  You can never remove your last way to sign in.
- **Sessions** are a random token in an `HttpOnly`, `SameSite=Strict` cookie, valid for 30 days and renewed as you use it. The server stores only its hash. Page scripts can't read it.
- **CSRF:** every browser POST must carry `X-MPH-Request: 1` and, if present, an allowed `Origin`.
- **Old device accounts** from before passkeys existed are imported automatically. A browser that still has its old token sees "Keep your progress", and creating a passkey attaches that progress to it.

Passkey verification is in [`server/webauthn.mjs`](server/webauthn.mjs). It checks the challenge (single use, 5 minutes), origin, relying-party id, user-presence flag and signature, and rejects counters that go backwards. It supports EdDSA, ES256 and RS256 keys with "none" attestation.

Google sign-in is in [`server/google.mjs`](server/google.mjs). It uses OpenID Connect with PKCE and a nonce:
- The sign-in starts with a POST that needs the CSRF header.
- The round trip is single use (10 minutes) and tied to the browser by an `HttpOnly` cookie, so a callback link from someone else's sign-in can't be replayed into your browser.
- The ID token's signature is checked against Google's published keys, along with its issuer, audience, expiry and nonce.
- Accounts are keyed on Google's stable account id. The email is stored only when Google marks it verified, and only for display in Profile.

### Setting up Google sign-in

1. In [Google Cloud Console](https://console.cloud.google.com/), create or pick a project.
2. **APIs & Services → OAuth consent screen:**
   - choose **External**
   - fill in the app name, support email and developer email
   - add the scopes `openid`, `email` and `profile`
   - while it's in *Testing*, add your own Google address under **Test users**
3. **APIs & Services → Credentials → Create credentials → OAuth client ID:**
   - choose **Web application**
   - under **Authorized redirect URIs**, add `http://localhost:5179/api/auth/google/callback`
   - when you deploy, also add `https://<your-domain>/api/auth/google/callback`
4. Copy the client ID and client secret into environment variables in your own terminal. Don't commit them or paste them anywhere public. For example, in PowerShell:
   ```powershell
   $env:MPH_GOOGLE_CLIENT_ID = "<client id>"
   $env:MPH_GOOGLE_CLIENT_SECRET = "<client secret>"
   npm run web:dev
   ```
5. The server log should say `Google sign-in on`, and the sign-in screen should show **Continue with Google**.

Before real users can sign in, publish the consent screen. Google asks for a privacy policy URL, a home page, and an authorized domain, and may review the app. The redirect URI must match `MPH_ORIGIN` exactly.

### Your data

Profile → Account has **Download my data** (`GET /api/account/export`) and **Delete my account** (`POST /api/account/delete`). Deletion needs `DELETE` typed and a sign-in from the last 15 minutes. It revokes Plaid access first and stops if that fails, then deletes the account and revokes its receipts in one transaction. Tested by `web/test/account.test.mjs`.

`public/privacy.html` and `public/terms.html` are drafts. Fill in the `[[blanks]]` and have them reviewed before going public; the Worker build warns while any remain. A new table, or a new company that receives data, means updating the export, the deletion and the privacy page.

## Sigil Forge

From level 5, players can forge their own sigils on the **Forge** screen. A forge charge is earned every 5 levels, and a player can keep up to 10 forged sigils.

1. **Design:** pick a name and family, write the intention the sigil stands for (a goal with an optional amount and date), and shape the glyph: base shape, motifs, strokes, symmetry and colors. Then tune the realm: heart, arc of tension, and the five sliders.
2. **Live preview:** every change re-runs the same rules the server uses ([`public/js/forge.js`](public/js/forge.js)). You see the glyph, the realm's soul, the validation score, warnings and the rarity you'd get.
3. **Forge:** in verified play only the draft goes to the server. It re-validates, assigns rarity from the score and your level, derives the realm, and seals the sigil with its Ed25519 key, with you as the sealed owner. Any rarity, id or seal the browser sends is ignored.
4. **Use it:** the forged sigil joins your collection like any other. You can equip it, invoke it to recall your intention, evolve it, and check its seal. Anyone can verify an exported forged sigil with `POST /api/sigils/verify`.

In the offline demo, forged sigils are saved in the browser and aren't signed.

## Bank connection

Players can link a bank on **Profile → Bank connection**, using [Plaid](https://plaid.com). The bank sign-in happens in Plaid's own window (Plaid Link), so MoneyPlugHub never sees bank usernames or passwords. Everything is read-only.

**What it proves.** Bank data can confirm money facts, not behaviors:

| From the bank | Becomes evidence | Confirms tasks like |
|---|---|---|
| A transfer into a savings account (not interest, not pending) | `savings-deposit` (general or emergency, per account) | "Move $5 to savings", "Transfer a fixed amount to savings" |
| Income that isn't wages | `income` | "Earn a small side income", "Earn $100 outside your main job" |
| A regular transfer into savings | `automation: savings` | "Automate your savings" |
| Regular utilities / loan payments | `automation: bills / debt` | "Automate all your bills" |
| A subscription that stopped charging | `subscription-cancelled` (yearly amount) | "Cancel or pause one subscription" |
| A card or loan paid down to zero | `debt-cleared`, `debt-balance` | "Pay off one debt completely" |
| Regular monthly costs | `monthly-expenses` | (used for emergency-fund months) |

Debt means cards and consumer loans (student, auto, personal). Mortgages and home equity lines are left out, so a home loan never blocks the debt-free achievements.

The same evidence unlocks the 21 **verified** achievements. A money task completed within 7 days of matching bank evidence, in either order, is marked **bank-verified** and pays a bonus of +50% of its XP. The task mapping is in `content/data/progression.json#bankVerification`.

**Tasks only the bank can confirm.** Six structural tasks can't be self-reported on a server:
- Build a $1,000 starter emergency fund: the balance of the accounts you mark as your emergency fund must reach $1,000.
- Automate your savings, Automate all your bills, and Automate your whole money system (which needs savings, bills and debt autopay).
- Pay off one debt completely, and Become free of consumer debt.

Completing one records a **claim** that pays nothing. When matching bank data arrives, the claim becomes a normal completion: XP, streak, ritual, sigils, and the bank bonus. Claims lapse after 14 days. Facts about the accounts, like automation or a $0 debt balance, match whenever they were recorded. Events, like a deposit, must fall within the 7-day window. The offline demo has no bank, so these tasks complete normally there, unverified like everything else in the demo. The rules are `required`, `claimDays`, `standingKinds` and `allOf` in `progression.json#bankVerification`; `web/test/bankrules.test.mjs` covers them.

### Tasks proven by a note

36 tasks count only when the player writes them in the app, tagged **write it**: reflections, journals, spending logs, plans, and lists like every debt or every account. The note itself is the proof:
- **Length:** a minimum number of words by category: micro 8, daily 12, weekly and lifestyle 25, monthly 35, structural 40. Numbers count, so "$2,340 at 24.9%" is three words.
- **Real words:** varied words, not filler or keyboard mashing.
- **No copying:** never a repeat of any earlier note, even with different case or punctuation.

The server checks every note; the browser's live word count is only a guide. Notes are kept with the account and listed under Profile → Your notes, visible only to the player. The prompts and minimums are in `progression.json#noteProof`, and `web/test/notes.test.mjs` covers them.

### Invite links and "with someone" tasks

Every player has an invite link, `https://moneyplughub.com/?ref=<their userRef>`, under Profile → Invite friends. The app keeps the code until the visitor has signed in, then claims it.
- **Claiming:** an account joins through one invite only, within 24 hours of being created. Self-invites and invite loops are refused.

Eight tasks are done with another person, tagged **with someone**: share a money win, teach a money skill, money buddy, family money meeting, potluck, free outing, clothing swap and group savings.
- **Asking:** "Do it together" asks a partner to confirm. The partner must be someone you invited or who invited you, have a profile, and have an account at least 3 days old.
- **Requests:** only one request can be open per task and pair, and it lapses after 14 days.
- **Confirming:** the task counts for both of you, each completion tagged with the other person. Declining counts for nobody. A tap never completes these tasks.
- **Privacy:** internal account ids never leave the server; people are identified by their userRef.

Routes are `GET /api/referrals`, `POST /api/referrals/claim`, `POST /api/referrals/joint` and `POST /api/referrals/joint/respond` (`server/referrals.mjs`). The rules are in `progression.json#jointProof`, and `web/test/referrals.test.mjs` covers them.

### Recommended offers

Tasks can show a **Recommended** affiliate offer, with the disclosure in full beside it, for example a high-yield savings account on "Open a high-yield savings account".
- **Where offers come from:** the growth service (`../growth`), which owns the offer catalog, the link ledger and the affiliate control panel, shared with the email funnel and blog posts. This server only relays.
- **Showing them:** it caches the offers approved for app traffic for 10 minutes. If growth is down, it shows what it had, or nothing.
- **Clicking:** `/go/offer` asks growth for a fresh tracked link, sending only the offer and the task, then redirects to it.
- **Privacy:** the browser never talks to growth, and nothing about the player is sent anywhere.

It's off unless `MPH_GROWTH_URL` (growth's `PUBLIC_BASE_URL`) and `MPH_GROWTH_TOKEN` (growth's `APP_TOKEN`) are set. Setup is in `../growth/AFFILIATES.md`, and `web/test/offers.test.mjs` covers it against a fake growth service.

**What's stored:**
- the access key from Plaid, encrypted with AES-256-GCM using `MPH_BANK_KEY`
- per-account name, mask, type, the role you chose, and the last balance (for detecting a paid-off card)
- the ids of transactions already counted, so a re-sync never double counts
- the derived evidence (amounts and dates)

**Raw transactions are never stored.** Disconnecting revokes access at Plaid and deletes the stored key and account data. Progress already earned stays.

**Syncing:** at link time, every 24 hours in the background, and with **Sync now** (limited to 6 a minute).

### Setting up Plaid (sandbox, free)

1. Create an account at https://dashboard.plaid.com.
2. **Developers → Keys:** copy your `client_id` and the **Sandbox** secret.
3. Add these to `web/.env` (or `web/.env.beta`):
   ```
   MPH_PLAID_CLIENT_ID=...
   MPH_PLAID_SECRET=...
   MPH_PLAID_ENV=sandbox
   MPH_BANK_KEY=...
   ```
   For the bank key, generate 32 random bytes:
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
   Keep `MPH_BANK_KEY` out of git and out of the backup folder. If you lose it, linked banks just need reconnecting.
4. Restart the server. The log should say `Bank connections on (Plaid sandbox)`.
5. Profile → **Connect a test bank** links Plaid's test bank in one click. Or use **Connect your bank** and sign in with `user_good` / `pass_good` in Plaid's window. Sandbox data is fake, so no real accounts are touched.

**Real banks (`MPH_PLAID_ENV=production`)** need Plaid to approve production access (company details, use case and a security questionnaire), a privacy policy that covers bank data, and Plaid's per-connection pricing. Check Plaid's current terms. Do this on a proper host, not a home PC, because the database would then hold keys to real accounts.

## Database

Accounts live in SQLite at `web/.data/moneyplughub.db`, using Node's built-in `node:sqlite`. Node prints an "experimental" warning for it at start.

- Game state is a JSON document per user with a version column. Two writes racing on the same account can't overwrite each other: the second one fails with 409.
- Passkeys, sessions, challenges, recovery codes and revoked receipts are normal tables.
- [`server/store.mjs`](server/store.mjs) is the only file that touches the database, so a Postgres version can replace it when you run more than one server process.
- On first start, accounts from the old JSON-file store (`web/.data/users/`) are imported and that folder is renamed to `users.migrated-<time>`.

## Server API

| Route | Auth | Purpose |
|---|---|---|
| `GET /api/health` | none | Mode, environment, receipt key id, passkey rp id |
| `POST /api/auth/register/options`, `/register/verify` | none | Create an account with a passkey (or claim an old device account) |
| `POST /api/auth/login/options`, `/login/verify` | none | Sign in with a passkey |
| `POST /api/auth/recover` | none | Sign in with a recovery code (10 attempts per minute per IP) |
| `GET /api/auth/me` | session | Account, passkeys, recovery codes left |
| `POST /api/auth/passkeys/options`, `/passkeys/verify`, `/passkeys/remove` | session | Manage passkeys |
| `POST /api/auth/recovery-codes` | session | Replace all recovery codes |
| `POST /api/auth/google/start` | none (link: session) | `{ mode: "login" \| "link" }`, returns Google's sign-in URL |
| `GET /api/auth/google/callback` | state cookie | Google returns here, then the server redirects into the app |
| `POST /api/auth/google/unlink` | session | Remove Google (only if a passkey remains) |
| `POST /api/auth/logout`, `/logout-all` | session | End this session, or all of them |
| `GET /api/state` | session | Your account state, including receipts |
| `POST /api/events` | session | `{ type, ...fields }`, one of the fixed event types. The only way to change progress. |
| `GET /api/receipts` | session | Your receipts |
| `GET /api/receipts/story?achievement=<id>` | session | Where a receipt came from, read from your event log: who issued it, why, what caused it, who approved it, what it became |
| `GET /api/audit` | session | Recomputes your event hash chain |
| `POST /api/receipts/verify` | none | Verifies any receipt: digest, signature, key, revocation |
| `POST /api/sigils/verify` | none | `{ sigil }`: verifies a forged sigil's digests, lineage and Ed25519 signature |
| `POST /api/bank/link-token`, `/exchange`, `/sandbox-link` | session | Link a bank through Plaid Link (sandbox: a test bank directly) |
| `GET /api/bank/items`; `POST /api/bank/sync`, `/account-role`, `/remove` | session | List, sync, set an account's role (savings / emergency fund / ignore), disconnect |
| `POST /api/provider/evidence` | `x-provider-token` | Linked-account data pushed by another provider: `{ userRef, records }` |
| `POST /api/dev/evidence` | session, `--dev` only | Simulated bank sync |
| `GET /.well-known/mph-receipt-keys.json` | none | Receipt public key (JWK) |

### Configuration

| Setting | Default | Notes |
|---|---|---|
| `--port` / `PORT` | 5179 | |
| `--dev` | off | Time travel, simulated bank sync, and receipts marked `development` |
| `MPH_ORIGIN` | `http://localhost:<port>` | Public origin(s), comma separated. Production must be `https://…`, and the server refuses to start otherwise unless the host is localhost. |
| `MPH_RP_ID` | host of `MPH_ORIGIN` | Passkey relying-party id: your domain. **Don't change it after launch:** passkeys are bound to it. |
| `MPH_GOOGLE_CLIENT_ID` / `MPH_GOOGLE_CLIENT_SECRET` | unset | Turn on "Continue with Google". The redirect URI is `<MPH_ORIGIN>/api/auth/google/callback`. |
| `MPH_PLAID_CLIENT_ID` / `MPH_PLAID_SECRET` / `MPH_PLAID_ENV` | unset / unset / `sandbox` | Plaid credentials for bank connections |
| `MPH_BANK_KEY` | unset | 32 random bytes (base64) to encrypt bank access keys. Bank connections stay off without it. |
| `MPH_PROVIDER_TOKEN` | unset | Secret for the provider webhook. Without it the endpoint is off, except in `--dev`, where a random token is printed at start. |
| `MPH_DATA_DIR` | `web/.data` | Database, receipt key, revocations. Gitignored. Back it up: losing `keys.json` means old receipts can't be verified. |
| `MPH_RATE_AUTH` / `MPH_RATE_RECOVER` / `MPH_RATE_USER` | 60 / 10 / 120 | Requests per minute: auth per IP, recovery codes per IP, game events per account |

The server also sends a strict Content-Security-Policy (no inline scripts), `nosniff`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`, and HSTS when the origin is https.

## Tests

From the `moneyplughub` folder, `npm test` runs everything. `npm run test:web` runs only the web app's tests:

| Suite | What it covers |
|---|---|
| `web/test/balance.test.mjs` | XP pacing: rewards, per-action cap, reserve, ladders, a simulated year of play |
| `web/test/bankrules.test.mjs` | tasks only the bank can confirm: claims, confirmation, the $1,000 balance rule, all-of rules, standing facts, expiry |
| `web/test/notes.test.mjs` | note-proven tasks: missing, short, filler, mashed and copied notes are refused; real notes count and are saved |
| `web/test/referrals.test.mjs` | invite links and claims (once, soon after sign-up, no self-invites or loops), with-someone tasks: partner rules, one open request, confirm credits both, decline, no internal ids leaked |
| `web/test/offers.test.mjs` | recommended offers from a fake growth service: cleaning the list, task-only links, nothing about the player forwarded, foreign links refused, cache when growth is down |
| `web/test/server.test.mjs` | passkeys (with a software authenticator), sessions, CSRF, recovery codes, legacy migration, achievement tamper checks |
| `web/test/forge.test.mjs`, `forge.server.test.mjs` | Sigil Forge rules (validation, rarity, realm, soul, digests), then forging over a session, real seals, the public verify endpoint and tampering |
| `web/test/bank.test.mjs` | bank connection against a fake Plaid (`fakeplaid.mjs`): what counts as evidence, encryption at rest, no raw transactions stored, dedupe on re-sync, detecting cancelled subscriptions and paid-off cards, account roles, isolation between users, disconnecting |
| `web/test/deploy.test.mjs` | the closed-beta configuration: invites, trusted proxy, signing key from a secret, backups |
| `web/test/google.test.mjs` | Google sign-in against a fake Google (`fakegoogle.mjs`): forged and expired tokens, wrong audience and nonce, replays, linking |

The runner starts a production-mode server on a temporary data folder and removes it afterwards. `npm run test:worker` runs the server, Google, forge and bank suites against the Cloudflare Worker in Wrangler's local runtime with a fresh D1 database.

## Layout

```
web/
  server.mjs            Node host: static files, backups, timers; hands /api to server/app.mjs
  server/
    app.mjs             the API shared by Node and the Worker: routes, CSRF, security headers, rate limits
    auth.mjs            passkey accounts, sessions, recovery codes
    google.mjs          "Continue with Google" (OpenID Connect + PKCE), linking
    webauthn.mjs        WebAuthn verification (CBOR, COSE keys, signatures)
    authority.mjs       event handlers; runs the rules in "authority" mode
    receipts.mjs        receipt signing/verification, event hash chain
    keys.mjs            Ed25519 receipt key management
    store.mjs           SQLite store + one-time import of the old JSON files
    store-d1.mjs        the same store on Cloudflare D1 (Worker)
    store-common.mjs    tables and helpers shared by both stores
    content.mjs         loads content/data, reloads on change
    referrals.mjs       invite links, who invited whom, with-someone tasks confirmed by a partner
    offers.mjs          recommended offers on tasks, relayed from the growth service
  worker/               Cloudflare Worker host (index.mjs, http.mjs, build.mjs, wrangler.toml)
  public/
    js/game.js          the rules (modes: local, authority, mirror)
    js/dsl.js           condition interpreter (records bindings for receipts)
    js/remote.js        server-mode client
    js/auth.js          browser side of passkeys
    js/authviews.js     sign-in, recovery codes, account panel
    js/seal.js          sigil seal verification
    js/forge.js         Sigil Forge rules shared by preview and server (validation, rarity, realm, soul, SHA-256)
    js/forgeview.js     the Forge screen
    js/views.js, main.js, ui.js, glyph.js, data.js
```

## Not in this version

- **One account per person isn't enforced.** Passkeys make accounts real and recoverable, but someone can still create several. Deduplicating linked bank accounts, once a provider is integrated, is the practical fix.
- **Rate limits live in memory,** per server process.
- **Real bank connections need Plaid production approval.** Sandbox works today. Plaid Link's "update mode" (re-authenticating a bank without disconnecting it) isn't built: a bank that needs a new sign-in shows an error asking to reconnect.
- **The receipt signing key is a local file.** Move it to a KMS for production.
- **No account deletion or data export endpoint yet.**
- **Social features aren't built:** referrals, lineage, crafting and trading.
- **Forge moderation is a placeholder word list.** Use a real moderation service before letting the public name sigils.
