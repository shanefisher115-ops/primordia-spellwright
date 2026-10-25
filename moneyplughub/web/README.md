# MoneyPlugHub web app

A playable version of MoneyPlugHub 2.0, built on the content layer in [`../content`](../content). You can complete real money tasks, earn XP and level up, keep a streak, unlock achievements, and collect, equip, evolve, invoke and verify sigils.

No dependencies and no build step: plain ES modules and a `node:http` server.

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
| Where progress lives | `web/.data/` on the server | This browser's `localStorage` |
| Receipts | Ed25519-signed, one per unlock | None |
| Savings achievements | Only from linked-account evidence | From amounts you type in |
| Time travel / save import | Off (time travel only with `--dev`) | On |

The app uses verified mode whenever the server is reachable. You can switch to the demo from onboarding or Profile, and the demo shows a banner the whole time. How the proofs work, and what they do and don't cover, is in [content/docs/achievement-proofs.md](../content/docs/achievement-proofs.md).

## Server API

| Route | Auth | Purpose |
|---|---|---|
| `GET /api/health` | none | Mode, environment, receipt key id |
| `POST /api/session` | none | Creates an anonymous device account and returns a bearer token |
| `GET /api/state` | bearer | Your account state, including receipts |
| `POST /api/events` | bearer | `{ type, ...fields }`, one of the fixed event types. The only way to change progress. |
| `GET /api/receipts` | bearer | Your receipts |
| `POST /api/receipts/verify` | none | Verifies any receipt: digest, signature, key, revocation |
| `GET /api/audit` | bearer | Recomputes your event hash chain |
| `POST /api/provider/evidence` | `x-provider-token` | Linked-account data from a provider: `{ userRef, records }` |
| `POST /api/dev/evidence` | bearer, `--dev` only | Simulated bank sync |
| `GET /.well-known/mph-receipt-keys.json` | none | Receipt public key (JWK) |

### Configuration

| Setting | Default | Notes |
|---|---|---|
| `--port` / `PORT` | 5179 | |
| `--dev` | off | Time travel, simulated bank sync, and receipts marked `development` |
| `MPH_PROVIDER_TOKEN` | unset | Secret for the provider webhook. Without it the endpoint is off, except in `--dev`, where a random token is printed at start. |
| `MPH_DATA_DIR` | `web/.data` | Accounts, receipt key, salt, revocation list. Gitignored. Back it up: losing `keys.json` means old receipts can't be verified. |

## Layout

```
web/
  server.mjs            HTTP server: static files + API
  server/
    authority.mjs       event handlers; runs the rules in "authority" mode
    receipts.mjs        receipt signing/verification, event hash chain
    keys.mjs            Ed25519 key management
    store.mjs           file-backed accounts, per-user write queue
    content.mjs         loads content/data, reloads on change
  public/
    js/game.js          the rules (modes: local, authority, mirror)
    js/dsl.js           condition interpreter (records bindings for receipts)
    js/remote.js        server-mode client
    js/seal.js          sigil seal verification
    js/views.js, main.js, ui.js, glyph.js, data.js
```

## Not in this version

- **Accounts are anonymous device tokens.** Add real sign-in (passkeys or OAuth) before launch.
- **No linked-account provider is integrated.** `POST /api/provider/evidence` is the hook for one.
- **Social features aren't built:** referrals, lineage, crafting, custom sigil forging and trading.
