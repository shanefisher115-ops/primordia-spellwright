# Affiliate funnel and control panel

One offer catalog, one link ledger and one control panel for every channel: the Manufactor email funnel, the blog posts, and the MoneyPlugHub app.

```
network offer feed ──► moneyplughub-engine (OfferIngestionAgent) ──► offers catalog (SQLite)
                                                                       │
   control panel (/admin) ── approve offers per channel ──────────────┤
                                                                       ▼
   email funnel · blog posts · MoneyPlugHub tasks ──► link with a click token, recorded in monetization_ledger (Supabase)
                                                                       │
   person clicks  https://<PUBLIC_BASE_URL>/go/<token>  ── counted ──► network's tracking URL (token passed as the sub-id)
                                                                       │
   network reports  /postback/<network>?token=…&click=<token>&…  (or CSV import in the panel) ──► conversions
```

## What each part does

- **Approvals.** A network approves each offer for a kind of traffic. Sending traffic it didn't approve, especially email, is the usual way to lose a network account. In the panel you tick **email**, **content** or **app** per offer. Nothing unticked is ever sent.
  - The older `CPA_EMAIL_ALLOWLIST` and `CPA_CONTENT_ALLOWLIST` env lists still work on top of the ticks. The panel shows them as **env**.
  - App approvals also list the MoneyPlugHub tasks the offer appears on, for example `task_structural_002` (Open a high-yield savings account).
- **Tracked links.** Emails, posts and the app link to `/go/<token>`. That counts the click (in the database, atomically) and redirects to the network. The token is the only thing the network sees: no name, email or bank data.
- **Conversions.** Networks call the postback URL, or you paste their CSV report into the panel.
  - Each conversion is stored once per network transaction id, so retries and re-imports never double count.
  - A later status (pending → approved, approved → reversed) updates the existing row.
- **The panel.** It shows links issued, clicks, conversions, conversion rate, revenue and earnings per click (EPC) per offer over 7, 30, 90 or 365 days. It also lists recent conversions, has a CSV import, and shows the postback URL to give each network.

## Set it up

1. **Apply the schema.** Run `schema.sql` again in the Supabase SQL editor. It's safe to run twice. This adds `offer_approvals`, `conversions`, the click columns on `monetization_ledger`, and the `record_ledger_click` function.
2. **Fill in the new settings in `.env`** (see `.env.example`).
   - **`ADMIN_TOKEN`**, **`POSTBACK_SECRET`** and **`APP_TOKEN`**: at least 32 characters each. Leave any of them empty to turn that part off.
   - **`PUBLIC_BASE_URL`**: now also used by the blog worker, for `/go/` links.
3. **Deploy:** `pwsh deploy/deploy.ps1 -Expose`. Funnel now also publishes `/go`, `/postback` and `/api/app`. `/admin` is never published.
4. **Open the panel** at `http://<MESH_BIND_IP>:8090/admin` from a device on your tailnet, and sign in with `ADMIN_TOKEN`.
   - The panel 404s anything that came through the public proxy, so it can't be reached from the internet even if a path is published by mistake.
   - Sessions last 12 hours, in an HttpOnly, SameSite=Strict cookie.
5. **Join networks and import their offers.** Run moneyplughub-engine's offer ingestion with each network's feed and set its `subIds`, so the network's click-id macro carries our token. The offers then show up in the panel.
6. **Give each network the postback URL** shown in the panel. Use the network's own macros for the click id, transaction id, payout and status, and replace `<network>` with the network name used in the catalog.
7. **Tick what each network approved.**

### Try it without any of that

```
npm run panel:demo
```

This runs the real panel at http://127.0.0.1:8095/admin with sample offers, clicks and conversions, all in memory. It prints the token to sign in with.

## MoneyPlugHub app

The app's server (never the browser) asks for the offers approved for app traffic, every 10 minutes. It shows them on their tasks, with the disclosure in full.
- **Clicking:** the click goes through the app's `/go/offer`. The app asks `POST /api/app/link` here for a fresh tracked link, sending only the offer and the task, never anything about the player. Then it redirects, so app clicks and conversions land in the same ledger and panel, tagged with the task.
- **Setting it up:** on the app's Cloudflare Worker, set `MPH_GROWTH_URL` to `PUBLIC_BASE_URL` and the secret `MPH_GROWTH_TOKEN` to `APP_TOKEN`. Then redeploy:
  ```
  npx wrangler secret put MPH_GROWTH_TOKEN
  ```
- **Geo-limited offers** aren't shown in the app, because it doesn't know where players are.

## Rules this follows

- Every link carries the disclosure ("Paid referral link — we earn a commission if you sign up.") next to it.
- Emails only carry links for people who gave marketing consent.
- No personal or bank data is sent to a network or used to pick an offer. App offers are chosen only by task.
- The postback and app tokens are compared in constant time, and the panel never displays them.

## Tests

`npm test` runs 29 tests: the original 22 plus 7 for the panel.
- `/go/` counting and redirects
- postback secret, matching and idempotency
- the panel being hidden behind the proxy, plus its login, nonce-based CSP, forged cookies and CSRF
- approvals changing what the funnel sends
- CSV import
- the totals
- the app endpoints

The MoneyPlugHub side is covered by `web/test/offers.test.mjs` against a fake growth service.
