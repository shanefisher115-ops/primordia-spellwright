# MoneyPlugHub on Cloudflare Workers

The hosted closed beta at **https://moneyplughub.com** runs as the Worker `moneyplughub-beta` on the free plan, always on, with no PC needed. It runs the same API code as the Node server (`../server/app.mjs`). Only the runtime pieces differ:

| | Node (`web/server.mjs`) | Worker (`web/worker/`) |
|---|---|---|
| HTTP | `node:http` | `index.mjs` + `http.mjs` (Node-style req/res over Fetch) |
| Database | SQLite file (`server/store.mjs`) | D1 `moneyplughub-beta` (`server/store-d1.mjs`, same interface and tables) |
| Static files | read from disk | Workers Assets, built into `dist/` by `build.mjs` (`web/public` + `content/data`, plus a `_headers` file) |
| Content | reloaded from `content/data` | bundled at deploy time |
| Background jobs | timers | hourly cron: bank sync and cleanup of expired sessions and challenges |
| Backups | `VACUUM INTO` snapshots | D1 Time Travel (point-in-time restore, 7 days on the free plan) |
| Rate limits | per process | per Worker isolate, so weaker. Fine for a closed beta. |

## Commands (from `moneyplughub/`)

```
npm run test:worker     # the server, google, forge and bank suites against the Worker in Wrangler's local runtime
npm run worker:dev      # run it locally (needs web/worker/.dev.vars with MPH_RECEIPT_KEY and MPH_ORIGIN)
npm run worker:deploy   # build and deploy to Cloudflare
```

## Configuration

- **Plain settings** go in `wrangler.toml` under `[vars]`: `MPH_ORIGIN` and `MPH_PLAID_ENV`.
- **Secrets** are encrypted at Cloudflare and never stored in git. Set or replace one with `npx wrangler secret put NAME`, run from this folder:
  - `MPH_RECEIPT_KEY` (required): the Ed25519 receipt signing key. It's the same as the PC beta's, so receipts carry the same key id.
  - `MPH_GOOGLE_CLIENT_ID`, `MPH_GOOGLE_CLIENT_SECRET`
  - `MPH_PLAID_CLIENT_ID`, `MPH_PLAID_SECRET`, `MPH_BANK_KEY`
  - `MPH_INVITE_CODES`, `MPH_ALLOWED_EMAILS`: change these to open or close sign-ups. No redeploy is needed.
  - `MPH_GROWTH_URL` (a plain var is fine) and `MPH_GROWTH_TOKEN`: recommended offers from the growth service. See `growth/AFFILIATES.md`.
- **Limits:** the free plan allows 100,000 requests a day, 10 ms of CPU per request, and a 5 GB D1 database. A typical request uses 1–3 ms of CPU, rising to about 5 ms for a player with a year of history. A player's saved history keeps growing, so trim old events before it gets near the limit.

## Restoring the database

```
npx wrangler d1 time-travel info moneyplughub-beta
npx wrangler d1 time-travel restore moneyplughub-beta --timestamp=<ISO time>
```
