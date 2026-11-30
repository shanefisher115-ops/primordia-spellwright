/**
 * MoneyPlugHub web server on Node. Zero dependencies (node:sqlite for storage, node:crypto for passkeys
 * and receipts). The API itself is in server/app.mjs and is shared with the Cloudflare Worker
 * (worker/index.mjs).
 *
 * Static:
 *   /                    -> web/public/*
 *   /content/*           -> content/* (read-only JSON)
 * Accounts (passkeys + HttpOnly session cookie): see server/auth.mjs for /api/auth/*
 * Server authority (achievements are only ever granted here):
 *   GET  /api/health
 *   GET  /api/state                       (signed in)
 *   POST /api/events                      (signed in) { type, ...fields }
 *   GET  /api/receipts                    (signed in)
 *   GET  /api/audit                       (signed in) recompute the event hash chain
 *   POST /api/receipts/verify             { receipt }             anyone can verify
 *   POST /api/sigils/verify               { sigil }               check a forged sigil's seal and signature
 *   POST /api/provider/evidence           (x-provider-token) { userRef, records }
 *   POST /api/dev/evidence                (signed in, --dev only) simulated bank sync
 *   GET  /.well-known/mph-receipt-keys.json
 *
 * Usage: node web/server.mjs [--port 5179] [--dev]
 * Environment:
 *   MPH_ORIGIN          public origin(s), comma separated (default http://localhost:<port>)
 *   MPH_RP_ID           passkey relying-party id, the site's domain (default: host of the first origin)
 *   MPH_GOOGLE_CLIENT_ID / MPH_GOOGLE_CLIENT_SECRET  enable "Continue with Google" (redirect URI: <origin>/api/auth/google/callback)
 *   MPH_PLAID_CLIENT_ID / MPH_PLAID_SECRET / MPH_PLAID_ENV (sandbox|production) + MPH_BANK_KEY  bank connections
 *   MPH_PROVIDER_TOKEN  provider webhook secret (endpoint is off without it, except in --dev)
 *   MPH_DATA_DIR        data directory (default web/.data)
 */
import { createServer } from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contentLoader } from "./server/content.mjs";
import { loadKeys } from "./server/keys.mjs";
import { openStore } from "./server/store.mjs";
import { createApp, configFromEnv } from "./server/app.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, "public");
const CONTENT = path.resolve(here, "..", "content");
const DATA = process.env.MPH_DATA_DIR ? path.resolve(process.env.MPH_DATA_DIR) : path.join(here, ".data");
const arg = name => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
const PORT = Number(arg("--port") || process.env.PORT || 5179);
const DEV = process.argv.includes("--dev");
const HOST = process.env.MPH_HOST || undefined; // 127.0.0.1 behind a local tunnel, so only the tunnel can reach the app
const BACKUP_DIR = process.env.MPH_BACKUP_DIR ? path.resolve(process.env.MPH_BACKUP_DIR) : null;
const BACKUP_KEEP = Math.max(1, Number(process.env.MPH_BACKUP_KEEP || 14));
const config = configFromEnv(process.env, { port: PORT, dev: DEV });

if (!DEV && !config.secure && !/^localhost$|^127\./.test(config.rpId)) {
  console.error("Refusing to start: production needs an https MPH_ORIGIN (passkeys and Secure cookies require it).");
  process.exit(1);
}

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".md": "text/markdown; charset=utf-8", ".ico": "image/x-icon",
};

const loadContent = contentLoader(path.join(CONTENT, "data"));
const keys = await loadKeys(DATA);
const store = await openStore(DATA);
const app = createApp({ config, store, keys, loadContent });

if (app.bank.enabled) {
  setTimeout(() => app.bank.syncDue().catch(err => console.error("Bank sync failed:", err.message)), 30_000).unref();
  setInterval(() => app.bank.syncDue().catch(err => console.error("Bank sync failed:", err.message)), 3600e3).unref();
}
setInterval(() => store.sweep(), 10 * 60e3).unref();

// ---------- static
function resolveSafe(root, urlPath) {
  const target = path.resolve(root, "." + urlPath);
  return target === root || target.startsWith(root + path.sep) ? target : null;
}
async function staticFile(res, pathname) {
  let file;
  if (pathname.startsWith("/content/")) file = resolveSafe(CONTENT, pathname.slice("/content".length));
  else file = resolveSafe(PUBLIC, pathname === "/" ? "/index.html" : pathname);
  if (!file) { res.writeHead(403).end("Forbidden"); return; }
  let body;
  try { body = await fs.readFile(file); }
  catch {
    if (!path.extname(pathname)) { body = await fs.readFile(path.join(PUBLIC, "index.html")); file = "index.html"; }
    else { res.writeHead(404).end("Not found"); return; }
  }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
  res.end(body);
}

// ---------- backups (MPH_BACKUP_DIR): a consistent snapshot every 24 hours, newest MPH_BACKUP_KEEP kept
async function backupIfDue() {
  if (!BACKUP_DIR) return;
  try {
    await fs.mkdir(BACKUP_DIR, { recursive: true });
    const snaps = (await fs.readdir(BACKUP_DIR)).filter(f => /^moneyplughub-\d{8}-\d{6}\.db$/.test(f)).sort();
    const newest = snaps.length ? (await fs.stat(path.join(BACKUP_DIR, snaps.at(-1)))).mtimeMs : 0;
    if (Date.now() - newest < 24 * 3600e3) return;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    const name = `moneyplughub-${stamp}.db`;
    await store.backup(path.join(BACKUP_DIR, name));
    // The signing key is needed to verify old receipts; back it up too unless it lives in a secret.
    if (keys.file) await fs.copyFile(keys.file, path.join(BACKUP_DIR, "keys.json"));
    snaps.push(name);
    for (const old of snaps.slice(0, Math.max(0, snaps.length - BACKUP_KEEP))) await fs.rm(path.join(BACKUP_DIR, old), { force: true });
    console.log(`Backup written: ${path.join(BACKUP_DIR, name)}`);
  } catch (err) {
    console.error("Backup failed:", err.message);
  }
}
await backupIfDue();
setInterval(backupIfDue, 3600e3).unref();

createServer(async (req, res) => {
  for (const [k, v] of Object.entries(app.headers)) res.setHeader(k, v);
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname); }
  catch { res.writeHead(400).end("Bad request"); return; }
  if (pathname.startsWith("/api/") || pathname.startsWith("/.well-known/") || pathname.startsWith("/go/")) return app.handle(req, res, pathname);
  try { await staticFile(res, pathname); }
  catch (err) { console.error(err); if (!res.headersSent) res.writeHead(500).end("Server error"); }
}).listen(PORT, HOST, () => {
  console.log(`MoneyPlugHub web app: ${config.origins[0]} (${app.environment}, passkey rp id "${config.rpId}")`);
  for (const line of app.describe()) console.log(line);
  if (HOST) console.log(`Listening on ${HOST}:${PORT} only${config.trustProxy ? ", trusting the local proxy's X-Forwarded-For" : ""}`);
});
