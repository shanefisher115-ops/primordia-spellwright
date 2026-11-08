/**
 * MoneyPlugHub web server. Zero dependencies (node:sqlite for storage, node:crypto for passkeys and receipts).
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
import { randomBytes, timingSafeEqual } from "node:crypto";
import { contentLoader } from "./server/content.mjs";
import { loadKeys } from "./server/keys.mjs";
import { openStore, ConflictError } from "./server/store.mjs";
import { createAuthority, HttpError, sigilSealer } from "./server/authority.mjs";
import { verifySigil } from "./public/js/seal.js";
import { createAuth, readCookie } from "./server/auth.mjs";
import { createGoogle } from "./server/google.mjs";
import { invitePolicy } from "./server/invites.mjs";
import { plaidClient } from "./server/plaid.mjs";
import { secretBox } from "./server/secretbox.mjs";
import { createBank } from "./server/bank.mjs";
import { verifyReceipt, auditEvents } from "./server/receipts.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, "public");
const CONTENT = path.resolve(here, "..", "content");
const DATA = process.env.MPH_DATA_DIR ? path.resolve(process.env.MPH_DATA_DIR) : path.join(here, ".data");
const arg = name => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
const PORT = Number(arg("--port") || process.env.PORT || 5179);
const DEV = process.argv.includes("--dev");
const HOST = process.env.MPH_HOST || undefined; // 127.0.0.1 behind a local tunnel, so only the tunnel can reach the app
const TRUST_PROXY = process.env.MPH_TRUST_PROXY === "1";
const BACKUP_DIR = process.env.MPH_BACKUP_DIR ? path.resolve(process.env.MPH_BACKUP_DIR) : null;
const BACKUP_KEEP = Math.max(1, Number(process.env.MPH_BACKUP_KEEP || 14));
const ORIGINS = (process.env.MPH_ORIGIN || `http://localhost:${PORT}`).split(",").map(s => s.trim().replace(/\/$/, "")).filter(Boolean);
const RP_ID = process.env.MPH_RP_ID || new URL(ORIGINS[0]).hostname;
const SECURE = ORIGINS[0].startsWith("https://");
const PROVIDER_TOKEN = process.env.MPH_PROVIDER_TOKEN || (DEV ? randomBytes(18).toString("base64url") : null);
const MAX_BODY = 64 * 1024;
// Requests per minute. Auth is per IP (allow for shared networks); recovery codes get a much smaller budget.
const LIMITS = { auth: Number(process.env.MPH_RATE_AUTH || 60), recover: Number(process.env.MPH_RATE_RECOVER || 10), user: Number(process.env.MPH_RATE_USER || 120), verify: 60 };

if (!DEV && !SECURE && !/^localhost$|^127\./.test(RP_ID)) {
  console.error("Refusing to start: production needs an https MPH_ORIGIN (passkeys and Secure cookies require it).");
  process.exit(1);
}

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".md": "text/markdown; charset=utf-8", ".ico": "image/x-icon",
};
const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data:", "connect-src 'self'",
    "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  ...(SECURE ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
};

const loadContent = contentLoader(path.join(CONTENT, "data"));
const keys = await loadKeys(DATA);
const store = await openStore(DATA);
const authority = createAuthority({ store, keys, loadContent, dev: DEV });
const sealer = sigilSealer(keys);
const invites = invitePolicy();
const auth = createAuth({ store, HttpError, invites, config: { rpId: RP_ID, rpName: "MoneyPlugHub", origins: ORIGINS, secureCookies: SECURE } });
const google = createGoogle({
  store, auth, HttpError, readCookie, invites,
  config: {
    clientId: process.env.MPH_GOOGLE_CLIENT_ID, clientSecret: process.env.MPH_GOOGLE_CLIENT_SECRET,
    redirectUri: `${ORIGINS[0]}/api/auth/google/callback`, secureCookies: SECURE,
    // Overridable only so the test suite can stand in for Google.
    endpoints: {
      auth: process.env.MPH_GOOGLE_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth",
      token: process.env.MPH_GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token",
      jwks: process.env.MPH_GOOGLE_JWKS_URL || "https://www.googleapis.com/oauth2/v3/certs",
    },
  },
});

// Bank connections need Plaid credentials and MPH_BANK_KEY (to encrypt access tokens at rest).
const plaid = plaidClient({ clientId: process.env.MPH_PLAID_CLIENT_ID, secret: process.env.MPH_PLAID_SECRET, env: process.env.MPH_PLAID_ENV || "sandbox", baseUrl: process.env.MPH_PLAID_URL });
const bankBox = secretBox(process.env.MPH_BANK_KEY);
const bank = createBank({ store, authority, plaid, box: bankBox, HttpError, auth });
if (bank.enabled) {
  // Plaid Link runs Plaid's script in an iframe from cdn.plaid.com.
  SECURITY_HEADERS["Content-Security-Policy"] = SECURITY_HEADERS["Content-Security-Policy"].replace("script-src 'self'", "script-src 'self' https://cdn.plaid.com") + "; frame-src https://cdn.plaid.com";
  setTimeout(() => bank.syncDue().catch(err => console.error("Bank sync failed:", err.message)), 30_000).unref();
  setInterval(() => bank.syncDue().catch(err => console.error("Bank sync failed:", err.message)), 3600e3).unref();
}

// ---------- helpers
const send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};
async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > MAX_BODY) throw new HttpError(413, "Request too large."); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "Body must be JSON."); }
}
const hits = new Map();
function rateLimit(key, max, windowMs = 60_000) {
  const now = Date.now(), list = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (list.length >= max) throw new HttpError(429, "Too many requests. Wait a minute and try again.");
  list.push(now); hits.set(key, list);
}
setInterval(() => { const now = Date.now(); for (const [k, l] of hits) if (!l.some(t => now - t < 60_000)) hits.delete(k); }, 60_000).unref();
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
// Behind a local reverse proxy (Tailscale Funnel) every request arrives from 127.0.0.1, so per-IP
// limits would lump all users together. With MPH_TRUST_PROXY=1, and only for loopback peers, use the
// last X-Forwarded-For entry: the one the proxy appended. Earlier entries come from the client and
// can be forged.
const ip = req => {
  const peer = req.socket.remoteAddress || "unknown";
  if (!TRUST_PROXY || !LOOPBACK.has(peer)) return peer;
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",").map(x => x.trim()).filter(Boolean);
  return fwd.length ? fwd[fwd.length - 1] : peer;
};
const safeEqual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
function resolveSafe(root, urlPath) {
  const target = path.resolve(root, "." + urlPath);
  return target === root || target.startsWith(root + path.sep) ? target : null;
}
// CSRF: the session cookie is SameSite=Strict, and every browser call that uses it must also send
// X-MPH-Request (a custom header forces a CORS preflight that this server never approves) and,
// when present, an allowed Origin.
function checkCsrf(req) {
  if (req.headers["x-mph-request"] !== "1") throw new HttpError(403, "Missing request header.");
  const origin = req.headers.origin;
  if (origin && !ORIGINS.includes(origin)) throw new HttpError(403, "Cross-origin request refused.");
}

// ---------- API
async function api(req, res, pathname) {
  const method = req.method;
  const route = `${method} ${pathname}`;

  if (route === "GET /api/health") {
    return send(res, 200, { ok: true, mode: "server", environment: authority.environment, keyId: keys.keyId, devTools: DEV, rpId: RP_ID, googleSignIn: google.enabled, bank: { enabled: bank.enabled, env: bank.env }, invite: { codes: invites.usesCodes, emails: invites.usesEmails } });
  }
  if (route === "GET /.well-known/mph-receipt-keys.json") {
    return send(res, 200, { keys: [{ keyId: keys.keyId, alg: "Ed25519", use: "achievement-receipts", createdAt: keys.createdAt, jwk: keys.publicJwk }] });
  }
  if (route === "POST /api/receipts/verify") {
    rateLimit("verify:" + ip(req), LIMITS.verify);
    const body = await readBody(req);
    return send(res, 200, verifyReceipt(body.receipt, { keys, revoked: store.revoked, content: await loadContent() }));
  }
  // Anyone can check a sigil this server forged and sealed: digests, lineage and the Ed25519 signature.
  if (route === "POST /api/sigils/verify") {
    rateLimit("verify:" + ip(req), LIMITS.verify);
    const body = await readBody(req);
    if (!body.sigil?.cryptographicSeal || !Array.isArray(body.sigil.lineage)) throw new HttpError(400, "Send { sigil } with its cryptographicSeal.");
    return send(res, 200, await verifySigil(body.sigil, { checkSignature: sealer.check }));
  }
  if (route === "POST /api/provider/evidence") {
    if (!PROVIDER_TOKEN || !safeEqual(req.headers["x-provider-token"] || "", PROVIDER_TOKEN)) throw new HttpError(401, "Provider token required.");
    const body = await readBody(req);
    const userId = await store.userIdForRef(String(body.userRef || ""));
    if (!userId) throw new HttpError(404, "Unknown userRef.");
    const out = await authority.evidence(userId, body.records, "provider");
    return send(res, 200, { result: out.result });
  }

  // Google sends the browser back here with a top-level GET; it answers with a redirect, not JSON.
  if (route === "GET /api/auth/google/callback") {
    rateLimit("auth:" + ip(req), LIMITS.auth);
    return google.callback(req, res);
  }

  // Everything below is called by the app in a browser.
  if (method !== "GET") checkCsrf(req);

  if (route === "POST /api/bank/sync") rateLimit("banksync:" + ip(req), 6);
  const authRoute = auth.routes[route] || google.routes[route] || bank.routes[route];
  if (authRoute) {
    if (route.endsWith("/recover")) rateLimit("recover:" + ip(req), LIMITS.recover);
    else rateLimit("auth:" + ip(req), LIMITS.auth);
    const body = method === "GET" ? {} : await readBody(req);
    return send(res, 200, await authRoute(req, body, res));
  }

  const userId = await auth.requireUser(req);
  rateLimit("user:" + userId, LIMITS.user);
  if (route === "GET /api/state") return send(res, 200, { ...(await authority.state(userId)), environment: authority.environment });
  if (route === "POST /api/events") return send(res, 200, await authority.event(userId, await readBody(req)));
  if (route === "GET /api/receipts") {
    const { state } = await authority.state(userId);
    return send(res, 200, { receipts: Object.values(state.receipts || {}) });
  }
  if (route === "GET /api/audit") {
    const { state } = await authority.state(userId);
    return send(res, 200, auditEvents(state));
  }
  if (route === "POST /api/dev/evidence") {
    if (!DEV) throw new HttpError(403, "Simulated bank sync is only available on a development server (--dev).");
    const body = await readBody(req);
    return send(res, 200, await authority.evidence(userId, body.records, "dev-simulated"));
  }
  throw new HttpError(404, "Not found.");
}

// ---------- static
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
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    if (pathname.startsWith("/api/") || pathname.startsWith("/.well-known/")) await api(req, res, pathname);
    else await staticFile(res, pathname);
  } catch (err) {
    if (err instanceof HttpError) send(res, err.status, { error: err.message });
    else if (err instanceof ConflictError) send(res, 409, { error: err.message });
    else { console.error(err); send(res, 500, { error: "Something went wrong on the server." }); }
  }
}).listen(PORT, HOST, () => {
  console.log(`MoneyPlugHub web app: ${ORIGINS[0]} (${authority.environment}, passkey rp id "${RP_ID}")`);
  console.log(`Receipt signing key: ${keys.keyId} (${keys.source === "env" ? "from MPH_RECEIPT_KEY" : keys.file})`);
  console.log(invites.required ? `Invite-only sign-up (${[invites.usesCodes && "invite codes", invites.usesEmails && "allowed emails"].filter(Boolean).join(" + ")})` : "Open sign-up. Set MPH_INVITE_CODES or MPH_ALLOWED_EMAILS for a closed beta.");
  if (HOST) console.log(`Listening on ${HOST}:${PORT} only${TRUST_PROXY ? ", trusting the local proxy's X-Forwarded-For" : ""}`);
  if (DEV && !process.env.MPH_PROVIDER_TOKEN) console.log(`Dev provider token (x-provider-token): ${PROVIDER_TOKEN}`);
  if (!PROVIDER_TOKEN) console.log("Provider evidence endpoint is off. Set MPH_PROVIDER_TOKEN to enable it.");
  console.log(bank.enabled ? `Bank connections on (Plaid ${bank.env})` : plaid && !bankBox ? "Bank connections off: set MPH_BANK_KEY (32 random bytes, base64) to encrypt bank tokens." : "Bank connections off. Set MPH_PLAID_CLIENT_ID, MPH_PLAID_SECRET and MPH_BANK_KEY to enable them.");
  console.log(google.enabled ? `Google sign-in on (redirect URI ${ORIGINS[0]}/api/auth/google/callback)` : "Google sign-in off. Set MPH_GOOGLE_CLIENT_ID and MPH_GOOGLE_CLIENT_SECRET to enable it.");
});
