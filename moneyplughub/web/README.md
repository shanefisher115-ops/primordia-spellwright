# MoneyPlugHub web app

A playable version of MoneyPlugHub 2.0, built on the content layer in [`../content`](../content). You can complete real money tasks, earn XP and level up, keep a streak, unlock achievements, and collect, equip, evolve, invoke and verify sigils.

No dependencies and no build step: plain ES modules, a `node:http` server and Node's built-in SQLite.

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

Verified play needs an account. You sign in with a **passkey**: the device's fingerprint, face or PIN, or a passkey synced by a password manager. There are no passwords.

- **Sign up:** enter a name, then create a passkey. The server shows **8 recovery codes** once. Each one signs you in a single time if you lose every device.
- **Sign in:** choose "Sign in with a passkey" (no username needed), or use a recovery code.
- **Profile → Account & sign-in:** add a passkey on another device, remove one (never your last), make new recovery codes, sign out, or sign out everywhere.
- **Sessions** are a random token in an `HttpOnly`, `SameSite=Strict` cookie, valid for 30 days and renewed as you use it. The server stores only its hash. Page scripts can't read it.
- **CSRF:** every browser POST must carry `X-MPH-Request: 1` and, if present, an allowed `Origin`.
- **Old device accounts** from before passkeys existed are imported automatically. A browser that still has its old token sees "Keep your progress", and creating a passkey attaches that progress to it.

Passkey verification is in [`server/webauthn.mjs`](server/webauthn.mjs). It checks the challenge (single use, 5 minutes), origin, relying-party id, user-presence flag and signature, and rejects counters that go backwards. It supports EdDSA, ES256 and RS256 keys with "none" attestation.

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
| `POST /api/auth/logout`, `/logout-all` | session | End this session, or all of them |
| `GET /api/state` | session | Your account state, including receipts |
| `POST /api/events` | session | `{ type, ...fields }`, one of the fixed event types. The only way to change progress. |
| `GET /api/receipts` | session | Your receipts |
| `GET /api/audit` | session | Recomputes your event hash chain |
| `POST /api/receipts/verify` | none | Verifies any receipt: digest, signature, key, revocation |
| `POST /api/provider/evidence` | `x-provider-token` | Linked-account data from a provider: `{ userRef, records }` |
| `POST /api/dev/evidence` | session, `--dev` only | Simulated bank sync |
| `GET /.well-known/mph-receipt-keys.json` | none | Receipt public key (JWK) |

### Configuration

| Setting | Default | Notes |
|---|---|---|
| `--port` / `PORT` | 5179 | |
| `--dev` | off | Time travel, simulated bank sync, and receipts marked `development` |
| `MPH_ORIGIN` | `http://localhost:<port>` | Public origin(s), comma separated. Production must be `https://…`, and the server refuses to start otherwise unless the host is localhost. |
| `MPH_RP_ID` | host of `MPH_ORIGIN` | Passkey relying-party id: your domain. **Don't change it after launch:** passkeys are bound to it. |
| `MPH_PROVIDER_TOKEN` | unset | Secret for the provider webhook. Without it the endpoint is off, except in `--dev`, where a random token is printed at start. |
| `MPH_DATA_DIR` | `web/.data` | Database, receipt key, revocations. Gitignored. Back it up: losing `keys.json` means old receipts can't be verified. |
| `MPH_RATE_AUTH` / `MPH_RATE_RECOVER` / `MPH_RATE_USER` | 60 / 10 / 120 | Requests per minute: auth per IP, recovery codes per IP, game events per account |

The server also sends a strict Content-Security-Policy (no inline scripts), `nosniff`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`, and HSTS when the origin is https.

## Layout

```
web/
  server.mjs            HTTP server: static files, API, CSRF, security headers, rate limits
  server/
    auth.mjs            passkey accounts, sessions, recovery codes
    webauthn.mjs        WebAuthn verification (CBOR, COSE keys, signatures)
    authority.mjs       event handlers; runs the rules in "authority" mode
    receipts.mjs        receipt signing/verification, event hash chain
    keys.mjs            Ed25519 receipt key management
    store.mjs           SQLite store + one-time import of the old JSON files
    content.mjs         loads content/data, reloads on change
  public/
    js/game.js          the rules (modes: local, authority, mirror)
    js/dsl.js           condition interpreter (records bindings for receipts)
    js/remote.js        server-mode client
    js/auth.js          browser side of passkeys
    js/authviews.js     sign-in, recovery codes, account panel
    js/seal.js          sigil seal verification
    js/views.js, main.js, ui.js, glyph.js, data.js
```

## Not in this version

- **One account per person isn't enforced.** Passkeys make accounts real and recoverable, but someone can still create several. Deduplicating linked bank accounts, once a provider is integrated, is the practical fix.
- **Rate limits live in memory,** per server process.
- **No linked-account provider is integrated.** `POST /api/provider/evidence` is the hook for one.
- **The receipt signing key is a local file.** Move it to a KMS for production.
- **No account deletion or data export endpoint yet.**
- **Social features aren't built:** referrals, lineage, crafting, custom sigil forging and trading.
