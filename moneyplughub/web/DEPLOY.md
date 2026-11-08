# Closed beta on your own PC (Tailscale Funnel)

> The hosted beta now runs on Cloudflare Workers instead. See [`worker/README.md`](worker/README.md). This guide is still useful for running a copy from your own PC.

This runs the real, verified MoneyPlugHub on your Windows PC. Tailscale Funnel gives it a stable public https address, at no cost.

```
tester's browser ──https──► Tailscale Funnel ──► 127.0.0.1:5180 (MoneyPlugHub, production mode)
                            your-pc.your-tailnet.ts.net
```

What you get: Google sign-in and passkeys on a real https address, invite-only sign-up, signed achievement receipts, and daily database backups.

**Limits:**
- The app is only up while your PC is on and the script is running.
- Funnel has bandwidth limits.
- It suits a handful of testers, not a public launch.

## 1. Tailscale Funnel

1. Install Tailscale from https://tailscale.com/download and sign in. The free personal plan is enough.
2. In the Tailscale admin console, make sure **MagicDNS** and **HTTPS certificates** are on (DNS page).
3. In a terminal, run:
   ```powershell
   tailscale funnel --bg 5180
   ```
   The first time, Tailscale may print a link to enable Funnel for your tailnet. Open it, approve, and run the command again. It prints your address, like `https://your-pc.your-tailnet.ts.net`. **That address is permanent for your passkeys:** don't rename the PC or tailnet after testers sign up.
4. To check or stop the tunnel: `tailscale funnel status` / `tailscale funnel --https=443 off`.

## 2. Google sign-in

In Google Cloud Console → APIs & Services:
1. **Credentials → your OAuth client → Authorized redirect URIs:** add `https://your-pc.your-tailnet.ts.net/api/auth/google/callback`. Keep the localhost one for dev.
2. **OAuth consent screen:** while it's in *Testing*, only the Google accounts listed under **Test users** can sign in, up to 100. Add each tester's Gmail there. That also acts as a second invite list.

## 3. Configure the beta

1. Copy `web/.env.beta.example` to `web/.env.beta`. It's gitignored, so never commit it. Then fill in:
   - `MPH_ORIGIN`: your Funnel address
   - `MPH_INVITE_CODES` and/or `MPH_ALLOWED_EMAILS`: who can sign up
   - `MPH_GOOGLE_CLIENT_ID` and `MPH_GOOGLE_CLIENT_SECRET`
   - `MPH_BACKUP_DIR`: a folder that syncs off this PC, like OneDrive
2. Optional: move the receipt signing key into the env file instead of `web/.data-beta/keys.json`:
   ```powershell
   node -e "const{generateKeyPairSync:g}=require('crypto');console.log(Buffer.from(g('ed25519').privateKey.export({type:'pkcs8',format:'pem'})).toString('base64'))"
   ```
   Put the output in `MPH_RECEIPT_KEY=`. Do this **before** anyone earns receipts: changing the key later means older receipts no longer verify.

The beta uses its own data folder (`web/.data-beta`) and port (5180), so your dev server on 5179 and its test accounts stay separate. Passkeys made on `localhost` won't work on the Funnel address, because passkeys are tied to the site they were made on.

## 4. Run it

From the `moneyplughub` folder:

```powershell
npm run beta
```

That runs `web/scripts/run-beta.ps1`, which starts the server in production mode and restarts it if it stops. Logs go to `web/logs/server-YYYYMMDD.log`. The first lines should say:

```
MoneyPlugHub web app: https://your-pc.your-tailnet.ts.net (production, ...)
Invite-only sign-up (invite codes + allowed emails)
Listening on 127.0.0.1:5180 only, trusting the local proxy's X-Forwarded-For
Google sign-in on (...)
Backup written: ...
```

**Start it at login (optional).** In an admin-free PowerShell, run the following. Adjust the path if your repo lives elsewhere.

```powershell
$a = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"C:\Users\Shane\Documents\dev\primordiaos-core-workspace\primordia-spellwright\moneyplughub\web\scripts\run-beta.ps1`""
Register-ScheduledTask -TaskName "MoneyPlugHub beta" -Action $a -Trigger (New-ScheduledTaskTrigger -AtLogOn) -Description "MoneyPlugHub closed beta server"
```

To remove it later: `Unregister-ScheduledTask -TaskName "MoneyPlugHub beta"`.

## 5. Smoke test from your phone (off Wi-Fi)

1. Open the Funnel address. You should see the sign-in screen with an invite-code field.
2. Sign up with **Continue with Google** and an invite code, then add a passkey in Profile.
3. Complete a task and check that the weekly ritual card updates.
4. Achievements → **Check receipt**. It should be valid and production, not development.

## Inviting testers

Send each tester:
- the Funnel address
- an invite code, or tell them their Gmail is on the list
- a note that they should sign in with Google or create a passkey on their own device

Make sure their Gmail is also a **Test user** on the Google consent screen.

To close sign-ups, empty `MPH_INVITE_CODES` and `MPH_ALLOWED_EMAILS`, or replace them with a single new code nobody has. Existing accounts always keep working.

## Backups and restore

- **What's backed up:** a consistent snapshot of the whole database, written at startup and then every 24 hours. The newest `MPH_BACKUP_KEEP` snapshots are kept, 14 by default. If the signing key is in a file, `keys.json` is copied alongside, so treat the backup folder as private.
- **Restoring:**
  1. Stop the server.
  2. Copy a snapshot to `web/.data-beta/moneyplughub.db`. Delete any `moneyplughub.db-wal` and `-shm` files next to it.
  3. Put `keys.json` back if you use the file key.
  4. Start the server again.

## Updating

Pull or commit the new code, then restart: close the script window, or end the scheduled task and start it again. Run `npm test` first. The database schema upgrades itself on start.

## What this setup doesn't cover

- **Uptime:** when your PC sleeps or restarts, the site is down. Windows sleep settings matter.
- **Your PC is now reachable on port 5180, but only through Funnel.** The server binds to `127.0.0.1`, so devices on your home network can't reach it directly.
- **Privacy:** testers' names, emails and savings notes live on your PC. Tell testers that, and have a short privacy note before inviting people you don't know personally.
- **Bank data:** bank connections work with Plaid's free sandbox (see README → Bank connection). Don't turn on real (production) bank connections on a home PC: the database would hold access keys to real accounts. Until then, verified savings and debt achievements can only come from sandbox data.
