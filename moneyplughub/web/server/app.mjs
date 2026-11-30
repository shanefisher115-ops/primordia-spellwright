// The MoneyPlugHub API, independent of where it runs. web/server.mjs (Node) and web/worker/index.mjs
// (Cloudflare Workers) both build a config, a store, keys and content, then hand requests to handle().
//
// handle(req, res, pathname) takes Node-style objects: req has method, url, headers (lowercase),
// socket.remoteAddress and yields its body as chunks; res has setHeader, getHeader, writeHead and end.
// The Worker passes small shims with the same shape (worker/http.mjs).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createAuthority, HttpError, sigilSealer } from "./authority.mjs";
import { ConflictError } from "./errors.mjs";
import { verifySigil } from "../public/js/seal.js";
import { createAuth, readCookie } from "./auth.mjs";
import { createGoogle } from "./google.mjs";
import { invitePolicy } from "./invites.mjs";
import { plaidClient } from "./plaid.mjs";
import { secretBox } from "./secretbox.mjs";
import { createBank } from "./bank.mjs";
import { createReferrals } from "./referrals.mjs";
import { createOffers } from "./offers.mjs";
import { createAccount } from "./account.mjs";
import { verifyReceipt, auditEvents, receiptStory } from "./receipts.mjs";

const MAX_BODY = 64 * 1024;

// Everything the app reads from the environment, in one place. `env` is process.env or a Worker's env.
export function configFromEnv(env, { port = 5179, dev = false } = {}) {
  const origins = (env.MPH_ORIGIN || `http://localhost:${port}`).split(",").map(s => s.trim().replace(/\/$/, "")).filter(Boolean);
  const rpId = env.MPH_RP_ID || new URL(origins[0]).hostname;
  return {
    dev,
    origins,
    rpId,
    secure: origins[0].startsWith("https://"),
    trustProxy: env.MPH_TRUST_PROXY === "1",
    providerToken: env.MPH_PROVIDER_TOKEN || (dev ? randomBytes(18).toString("base64url") : null),
    providerTokenFromEnv: Boolean(env.MPH_PROVIDER_TOKEN),
    // Requests per minute. Auth is per IP (allow for shared networks); recovery codes get a much smaller budget.
    limits: { auth: Number(env.MPH_RATE_AUTH || 60), recover: Number(env.MPH_RATE_RECOVER || 10), user: Number(env.MPH_RATE_USER || 120), verify: 60 },
    google: {
      clientId: env.MPH_GOOGLE_CLIENT_ID, clientSecret: env.MPH_GOOGLE_CLIENT_SECRET,
      // Overridable only so the test suite can stand in for Google.
      endpoints: {
        auth: env.MPH_GOOGLE_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth",
        token: env.MPH_GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token",
        jwks: env.MPH_GOOGLE_JWKS_URL || "https://www.googleapis.com/oauth2/v3/certs",
      },
    },
    plaid: { clientId: env.MPH_PLAID_CLIENT_ID, secret: env.MPH_PLAID_SECRET, env: env.MPH_PLAID_ENV || "sandbox", baseUrl: env.MPH_PLAID_URL },
    bankKey: env.MPH_BANK_KEY,
    // Recommended offers come from the growth service (growth/); off unless both are set.
    growthUrl: env.MPH_GROWTH_URL ? env.MPH_GROWTH_URL.replace(/\/+$/, "") : undefined,
    growthToken: env.MPH_GROWTH_TOKEN,
    inviteEnv: { MPH_INVITE_CODES: env.MPH_INVITE_CODES, MPH_ALLOWED_EMAILS: env.MPH_ALLOWED_EMAILS },
  };
}

export function securityHeaders({ secure, bankEnabled }) {
  const csp = [
    "default-src 'self'", `script-src 'self'${bankEnabled ? " https://cdn.plaid.com" : ""}`, "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data:", "connect-src 'self'",
    "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
    // Plaid Link runs Plaid's script in an iframe from cdn.plaid.com.
    ...(bankEnabled ? ["frame-src https://cdn.plaid.com"] : []),
  ].join("; ");
  return {
    "Content-Security-Policy": csp,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    ...(secure ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
  };
}

export function createApp({ config, store, keys, loadContent }) {
  const { dev, origins, rpId, secure, trustProxy, providerToken, limits } = config;
  const authority = createAuthority({ store, keys, loadContent, dev });
  const sealer = sigilSealer(keys);
  const invites = invitePolicy(config.inviteEnv);
  const auth = createAuth({ store, HttpError, invites, config: { rpId, rpName: "MoneyPlugHub", origins, secureCookies: secure } });
  const google = createGoogle({
    store, auth, HttpError, readCookie, invites,
    config: { ...config.google, redirectUri: `${origins[0]}/api/auth/google/callback`, secureCookies: secure },
  });
  // Bank connections need Plaid credentials and MPH_BANK_KEY (to encrypt access tokens at rest).
  const plaid = plaidClient(config.plaid);
  const bankBox = secretBox(config.bankKey);
  const bank = createBank({ store, authority, plaid, box: bankBox, HttpError, auth });
  const referrals = createReferrals({ store, authority, auth, HttpError, loadContent, origin: origins[0] });
  const account = createAccount({ store, auth, bank, HttpError, secureCookies: secure });
  const offers = createOffers({ growthUrl: config.growthUrl, growthToken: config.growthToken });
  const headers = securityHeaders({ secure, bankEnabled: bank.enabled });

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
  // In-memory, so per process (Node) or per isolate (Workers).
  const hits = new Map();
  function rateLimit(key, max, windowMs = 60_000) {
    const now = Date.now(), list = (hits.get(key) || []).filter(t => now - t < windowMs);
    if (list.length >= max) throw new HttpError(429, "Too many requests. Wait a minute and try again.");
    list.push(now); hits.set(key, list);
    if (hits.size > 10_000) for (const [k, l] of hits) if (!l.some(t => now - t < windowMs)) hits.delete(k);
  }
  const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
  // Behind a local reverse proxy (Tailscale Funnel, cloudflared) every request arrives from 127.0.0.1,
  // so per-IP limits would lump all users together. With MPH_TRUST_PROXY=1, and only for loopback
  // peers, use the last X-Forwarded-For entry: the one the proxy appended. Earlier entries come from
  // the client and can be forged.
  const ip = req => {
    const peer = req.socket?.remoteAddress || "unknown";
    if (!trustProxy || !LOOPBACK.has(peer)) return peer;
    const fwd = String(req.headers["x-forwarded-for"] || "").split(",").map(x => x.trim()).filter(Boolean);
    return fwd.length ? fwd[fwd.length - 1] : peer;
  };
  const safeEqual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
  // CSRF: the session cookie is SameSite=Strict, and every browser call that uses it must also send
  // X-MPH-Request (a custom header forces a CORS preflight that this server never approves) and,
  // when present, an allowed Origin.
  function checkCsrf(req) {
    if (req.headers["x-mph-request"] !== "1") throw new HttpError(403, "Missing request header.");
    const origin = req.headers.origin;
    if (origin && !origins.includes(origin)) throw new HttpError(403, "Cross-origin request refused.");
  }

  // ---------- API
  async function api(req, res, pathname) {
    const method = req.method;
    const route = `${method} ${pathname}`;

    if (route === "GET /api/health") {
      return send(res, 200, { ok: true, mode: "server", environment: authority.environment, keyId: keys.keyId, devTools: dev, rpId, googleSignIn: google.enabled, bank: { enabled: bank.enabled, env: bank.env }, invite: { codes: invites.usesCodes, emails: invites.usesEmails }, offers: { enabled: offers.enabled } });
    }
    if (route === "GET /.well-known/mph-receipt-keys.json") {
      return send(res, 200, { keys: [{ keyId: keys.keyId, alg: "Ed25519", use: "achievement-receipts", createdAt: keys.createdAt, jwk: keys.publicJwk }] });
    }
    if (route === "POST /api/receipts/verify") {
      rateLimit("verify:" + ip(req), limits.verify);
      const body = await readBody(req);
      return send(res, 200, verifyReceipt(body.receipt, { keys, revoked: await store.revokedSet(), content: await loadContent() }));
    }
    // Anyone can check a sigil this server forged and sealed: digests, lineage and the Ed25519 signature.
    if (route === "POST /api/sigils/verify") {
      rateLimit("verify:" + ip(req), limits.verify);
      const body = await readBody(req);
      if (!body.sigil?.cryptographicSeal || !Array.isArray(body.sigil.lineage)) throw new HttpError(400, "Send { sigil } with its cryptographicSeal.");
      return send(res, 200, await verifySigil(body.sigil, { checkSignature: sealer.check }));
    }
    if (route === "POST /api/provider/evidence") {
      if (!providerToken || !safeEqual(req.headers["x-provider-token"] || "", providerToken)) throw new HttpError(401, "Provider token required.");
      const body = await readBody(req);
      const userId = await store.userIdForRef(String(body.userRef || ""));
      if (!userId) throw new HttpError(404, "Unknown userRef.");
      const out = await authority.evidence(userId, body.records, "provider");
      return send(res, 200, { result: out.result });
    }

    // Google sends the browser back here with a top-level GET; it answers with a redirect, not JSON.
    if (route === "GET /api/auth/google/callback") {
      rateLimit("auth:" + ip(req), limits.auth);
      return google.callback(req, res);
    }

    // Everything below is called by the app in a browser.
    // A recommended offer: a top-level link the player opens, so no CSRF header (it changes nothing here).
    if (route === "GET /go/offer") {
      rateLimit("go:" + ip(req), 30);
      return offers.go(req, res);
    }

    if (method !== "GET") checkCsrf(req);

    if (route === "POST /api/bank/sync") rateLimit("banksync:" + ip(req), 6);
    const authRoute = auth.routes[route] || google.routes[route] || bank.routes[route] || referrals.routes[route] || account.routes[route];
    if (authRoute) {
      if (route.endsWith("/recover")) rateLimit("recover:" + ip(req), limits.recover);
      else rateLimit("auth:" + ip(req), limits.auth);
      const body = method === "GET" ? {} : await readBody(req);
      return send(res, 200, await authRoute(req, body, res));
    }

    const userId = await auth.requireUser(req);
    rateLimit("user:" + userId, limits.user);
    if (route === "GET /api/state") return send(res, 200, { ...(await authority.state(userId)), environment: authority.environment });
    if (route === "GET /api/offers") return send(res, 200, { offers: await offers.list() });
    if (route === "POST /api/events") return send(res, 200, await authority.event(userId, await readBody(req)));
    if (route === "GET /api/receipts") {
      const { state } = await authority.state(userId);
      return send(res, 200, { receipts: Object.values(state.receipts || {}) });
    }
    // Where one of your receipts came from, read from your event log: who issued it, why, what caused it,
    // who approved it and what it became.
    if (route === "GET /api/receipts/story") {
      const { userRef, state } = await authority.state(userId);
      const achievementId = new URL(req.url, "http://localhost").searchParams.get("achievement") || "";
      const told = receiptStory({ state, userRef, achievementId, content: await loadContent() });
      if (!told) throw new HttpError(404, "You have no receipt for that achievement.");
      return send(res, 200, told);
    }
    if (route === "GET /api/audit") {
      const { state } = await authority.state(userId);
      return send(res, 200, auditEvents(state));
    }
    if (route === "POST /api/dev/evidence") {
      if (!dev) throw new HttpError(403, "Simulated bank sync is only available on a development server (--dev).");
      const body = await readBody(req);
      return send(res, 200, await authority.evidence(userId, body.records, "dev-simulated"));
    }
    throw new HttpError(404, "Not found.");
  }

  // Runs an API request and turns errors into JSON answers.
  async function handle(req, res, pathname) {
    try {
      await api(req, res, pathname);
    } catch (err) {
      if (err instanceof HttpError) send(res, err.status, { error: err.message });
      else if (err instanceof ConflictError) send(res, 409, { error: err.message });
      else { console.error(err); send(res, 500, { error: "Something went wrong on the server." }); }
    }
  }

  // Startup summary, printed by whichever runtime hosts the app.
  const describe = () => [
    `Receipt signing key: ${keys.keyId} (${keys.source === "env" ? "from MPH_RECEIPT_KEY" : keys.file})`,
    invites.required ? `Invite-only sign-up (${[invites.usesCodes && "invite codes", invites.usesEmails && "allowed emails"].filter(Boolean).join(" + ")})` : "Open sign-up. Set MPH_INVITE_CODES or MPH_ALLOWED_EMAILS for a closed beta.",
    ...(dev && !config.providerTokenFromEnv ? [`Dev provider token (x-provider-token): ${providerToken}`] : []),
    ...(!providerToken ? ["Provider evidence endpoint is off. Set MPH_PROVIDER_TOKEN to enable it."] : []),
    bank.enabled ? `Bank connections on (Plaid ${bank.env})` : plaid && !bankBox ? "Bank connections off: set MPH_BANK_KEY (32 random bytes, base64) to encrypt bank tokens." : "Bank connections off. Set MPH_PLAID_CLIENT_ID, MPH_PLAID_SECRET and MPH_BANK_KEY to enable them.",
    google.enabled ? `Google sign-in on (redirect URI ${origins[0]}/api/auth/google/callback)` : "Google sign-in off. Set MPH_GOOGLE_CLIENT_ID and MPH_GOOGLE_CLIENT_SECRET to enable it.",
  ];

  return { handle, headers, authority, bank, describe, environment: authority.environment };
}
