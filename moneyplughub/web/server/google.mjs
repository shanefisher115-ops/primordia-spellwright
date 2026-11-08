// "Continue with Google": OpenID Connect authorization-code flow with PKCE and a nonce. No dependencies.
//
//   POST /api/auth/google/start     { mode: "login" | "link", legacyToken? }  -> { url }  (+ mph_oauth cookie)
//   GET  /api/auth/google/callback  ?code&state   (Google redirects the browser here)
//   POST /api/auth/google/unlink    (signed in)
//
// Why it's safe:
// - start is a POST behind the CSRF header, so another site can't begin a sign-in or a link for you.
// - state is single use (10 minutes) and tied to this browser by the HttpOnly mph_oauth cookie, so a
//   callback URL from someone else's sign-in can't be replayed into your browser.
// - PKCE: the authorization code is useless without the verifier, which never leaves the server.
// - The ID token comes straight from Google's token endpoint over TLS, and is still verified: RS256
//   signature against Google's published keys, issuer, audience (our client id), expiry and our nonce.
// - Only Google's stable "sub" identifies the account; the email is stored only when Google marks it
//   verified, and only for display.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";

export const OAUTH_COOKIE = "mph_oauth";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const sha256 = v => createHash("sha256").update(v).digest();
const b64u = b => Buffer.from(b).toString("base64url");

export class TokenError extends Error {}

export function createGoogle({ store, auth, config, HttpError, readCookie, invites = { required: false, codeOk: () => false, emailOk: () => false } }) {
  const { clientId, clientSecret, redirectUri, endpoints, secureCookies } = config;
  const enabled = Boolean(clientId && clientSecret);

  const cookie = (value, maxAge) => [
    `${OAUTH_COOKIE}=${value}`, "Path=/api/auth/google", "HttpOnly",
    // Lax, not Strict: the callback is a top-level navigation coming back from accounts.google.com.
    "SameSite=Lax", `Max-Age=${maxAge}`, ...(secureCookies ? ["Secure"] : []),
  ].join("; ");

  // ---------- Google's signing keys (JWKS), cached per Cache-Control
  let jwks = { keys: [], fetchedAt: 0, maxAgeMs: 0 };
  async function fetchKeys() {
    const res = await fetch(endpoints.jwks, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new TokenError("Couldn't load Google's signing keys.");
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") || "")?.[1] || 3600);
    jwks = { keys: (await res.json()).keys || [], fetchedAt: Date.now(), maxAgeMs: maxAge * 1000 };
  }
  async function keyFor(kid) {
    if (Date.now() - jwks.fetchedAt > jwks.maxAgeMs) await fetchKeys();
    let key = jwks.keys.find(k => k.kid === kid);
    // Google rotates keys; refetch once (rate limited) if the kid is new to us.
    if (!key && Date.now() - jwks.fetchedAt > 60_000) { await fetchKeys(); key = jwks.keys.find(k => k.kid === kid); }
    if (!key) throw new TokenError("ID token signed with an unknown key.");
    return key;
  }

  async function verifyIdToken(idToken, { nonce }) {
    const parts = String(idToken || "").split(".");
    if (parts.length !== 3) throw new TokenError("Malformed ID token.");
    let header, claims;
    try { header = JSON.parse(Buffer.from(parts[0], "base64url")); claims = JSON.parse(Buffer.from(parts[1], "base64url")); }
    catch { throw new TokenError("Malformed ID token."); }
    if (header.alg !== "RS256") throw new TokenError("Unexpected ID token algorithm.");
    const jwk = await keyFor(header.kid);
    const ok = verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(parts[2], "base64url"));
    if (!ok) throw new TokenError("ID token signature is invalid.");
    const nowS = Math.floor(Date.now() / 1000);
    if (!ISSUERS.includes(claims.iss)) throw new TokenError("ID token issuer is wrong.");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(clientId)) throw new TokenError("ID token is for a different app.");
    if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== clientId) throw new TokenError("ID token is for a different app.");
    if (typeof claims.exp !== "number" || claims.exp < nowS - 60) throw new TokenError("ID token has expired.");
    if (typeof claims.iat === "number" && claims.iat > nowS + 300) throw new TokenError("ID token is from the future.");
    if (!claims.nonce || claims.nonce !== nonce) throw new TokenError("ID token nonce doesn't match.");
    if (!claims.sub || typeof claims.sub !== "string") throw new TokenError("ID token has no subject.");
    return claims;
  }

  async function exchangeCode(code, verifier) {
    const res = await fetch(endpoints.token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code", code_verifier: verifier }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.id_token) throw new TokenError("Google didn't accept the sign-in code.");
    return data.id_token;
  }

  const routes = {
    async "POST /api/auth/google/start"(req, body, res) {
      if (!enabled) throw new HttpError(404, "Google sign-in isn't set up on this server.");
      const mode = body.mode === "link" ? "link" : "login";
      const userId = mode === "link" ? await auth.requireUser(req) : null;
      let legacyUserId = null;
      if (mode === "login" && body.legacyToken) {
        legacyUserId = await store.legacyUser(body.legacyToken);
        if (!legacyUserId) throw new HttpError(400, "That old device session can't be claimed. It may already be linked.");
      }
      const browserToken = randomBytes(24).toString("base64url");
      const codeVerifier = b64u(randomBytes(48));
      const nonce = b64u(randomBytes(24));
      const inviteOk = mode === "login" && invites.codeOk(body.inviteCode);
      const state = await store.createOAuthState({ browserHash: b64u(sha256(browserToken)), codeVerifier, nonce, mode, userId, legacyUserId, inviteOk });
      res.setHeader("Set-Cookie", cookie(browserToken, 600));
      const url = new URL(endpoints.auth);
      for (const [k, v] of Object.entries({
        client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid email profile",
        state, nonce, code_challenge: b64u(sha256(codeVerifier)), code_challenge_method: "S256", prompt: "select_account",
      })) url.searchParams.set(k, v);
      return { url: url.toString() };
    },

    async "POST /api/auth/google/unlink"(req) {
      const userId = await auth.requireUser(req);
      const r = await store.removeIdentity(userId, "google");
      if (!r.ok) throw new HttpError(400, r.reason);
      return { ok: true };
    },
  };

  // The browser lands here from Google. Always answers with a redirect back into the app; errors
  // travel as a short code (?authError=…) that the app turns into a message.
  async function callback(req, res) {
    const url = new URL(req.url, "http://localhost");
    const back = (query = "", hash = "") => {
      res.writeHead(302, { Location: `/${query}${hash}`, "Set-Cookie": cookie("", 0), "Cache-Control": "no-store" });
      res.end();
    };
    if (!enabled) return back("?authError=disabled");
    if (url.searchParams.get("error")) return back("?authError=cancelled");
    const row = await store.takeOAuthState(url.searchParams.get("state"));
    if (!row) return back("?authError=expired");
    const browserHash = b64u(sha256(readCookie(req, OAUTH_COOKIE) || ""));
    if (!safeEqual(browserHash, row.browser_hash)) return back("?authError=state");

    let claims;
    try { claims = await verifyIdToken(await exchangeCode(String(url.searchParams.get("code") || ""), row.code_verifier), { nonce: row.nonce }); }
    catch (err) { if (!(err instanceof TokenError)) console.error(err); return back("?authError=token"); }
    const identity = { provider: "google", subject: claims.sub, email: claims.email_verified === true ? String(claims.email || "").slice(0, 200) : null };
    const owner = await store.identityUser("google", claims.sub);

    if (row.mode === "link") {
      const current = await auth.sessionUserId(req);
      if (!current || current !== row.user_id) return back("?authError=signed-out");
      if (owner && owner !== current) return back("?authError=identity-taken", "#/profile");
      if (!owner) {
        try { await store.addIdentity(current, identity); } catch { return back("?authError=already-linked", "#/profile"); }
      }
      return back("?linked=google", "#/profile");
    }

    if (row.legacy_user_id) {
      if (owner) return back("?authError=identity-taken");
      await store.addIdentity(row.legacy_user_id, identity);
      await store.dropLegacyTokens(row.legacy_user_id);
      await auth.startSession(req, res, row.legacy_user_id);
      return backWithSession(res, "?claimed=1");
    }
    let userId = owner;
    // Invite-only beta: a new account needs a valid code from the start step or an invited (verified) email.
    if (!userId && invites.required && !(row.invite_ok || invites.emailOk(identity.email))) return back("?authError=invite");
    if (!userId) {
      userId = "u_" + randomBytes(10).toString("hex");
      const displayName = String(claims.given_name || claims.name || "Player").trim().replace(/\s+/g, " ").slice(0, 32) || "Player";
      await store.createUserWithIdentity({ userId, userHandle: randomBytes(16).toString("base64url"), displayName, identity });
    }
    await auth.startSession(req, res, userId);
    return backWithSession(res, owner ? "" : "?welcome=google");
  }

  // Redirect while keeping the session cookie startSession() set and clearing the oauth cookie.
  function backWithSession(res, query) {
    const session = res.getHeader("Set-Cookie");
    res.writeHead(302, { Location: `/${query}`, "Set-Cookie": [].concat(session || [], cookie("", 0)), "Cache-Control": "no-store" });
    res.end();
  }

  return { enabled, routes, callback, verifyIdToken };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
