// "Continue with Google" end-to-end against the fake Google in fakegoogle.mjs. Started by run.mjs.
// Usage: node google.test.mjs <baseUrl> <fakeGoogleUrl> <clientId>
import { makeAuthenticator } from "./softauth.mjs";
import { check, done } from "./check.mjs";

const [BASE, FAKE, CLIENT_ID] = process.argv.slice(2);

// A browser-like client with a cookie jar that respects cookie paths well enough for our two cookies.
function browser() {
  const jar = new Map(); // name -> { value, path }
  const cookieHeader = p => [...jar].filter(([, c]) => p.startsWith(c.path)).map(([k, c]) => `${k}=${c.value}`).join("; ");
  const b = async (method, p, body, headers = {}) => {
    const res = await fetch(BASE + p, {
      method, redirect: "manual",
      headers: { "content-type": "application/json", "x-mph-request": "1", ...(cookieHeader(p) ? { cookie: cookieHeader(p) } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const s of res.headers.getSetCookie?.() || []) {
      const [pair, ...attrs] = s.split(";").map(x => x.trim());
      const [name, ...v] = pair.split("="); const value = v.join("=");
      const path = attrs.find(a => a.toLowerCase().startsWith("path="))?.slice(5) || "/";
      if (!value || /max-age=0/i.test(s)) jar.delete(name); else jar.set(name, { value, path, raw: s });
    }
    let data = {}; try { data = await res.json(); } catch { /* redirect or empty */ }
    return { status: res.status, body: data, headers: res.headers, location: res.headers.get("location") };
  };
  b.jar = jar;
  return b;
}

const now = () => Math.floor(Date.now() / 1000);
// Runs one Google round trip: start -> (fake Google signs a token) -> callback.
async function viaGoogle(b, { mode = "login", sub = "google-sub-1", claims = {}, token = {}, legacyToken, callbackWith = b, stateOverride, error } = {}) {
  const start = await b("POST", "/api/auth/google/start", { mode, legacyToken });
  if (start.status !== 200) return { start };
  const url = new URL(start.body.url);
  const p = Object.fromEntries(url.searchParams);
  await fetch(FAKE + "/__next", {
    method: "POST", body: JSON.stringify({
      codeChallenge: p.code_challenge,
      claims: { iss: "https://accounts.google.com", aud: CLIENT_ID, sub, email: `${sub}@example.com`, email_verified: true, given_name: "Gina", nonce: p.nonce, iat: now(), exp: now() + 3600, ...claims },
      ...token,
    }),
  });
  const qs = new URLSearchParams(error ? { error, state: stateOverride || p.state } : { code: "auth-code", state: stateOverride || p.state });
  const cb = await callbackWith("GET", `/api/auth/google/callback?${qs}`);
  return { start, params: p, cb };
}
const errOf = r => new URL(r.cb.location, BASE).searchParams.get("authError");

// ---------- setup and start
const health = await browser()("GET", "/api/health");
check("health reports Google sign-in on", health.body.googleSignIn === true);
check("start needs the CSRF header", (await browser()("POST", "/api/auth/google/start", { mode: "login" }, { "x-mph-request": "" })).status === 403);

const G = browser();
const first = await viaGoogle(G, { sub: "sub-alice" });
const p = first.params;
check("authorization URL uses PKCE S256, a nonce and state", p.code_challenge_method === "S256" && p.code_challenge?.length === 43 && p.nonce && p.state && p.response_type === "code");
check("authorization URL asks only for openid email profile", p.scope === "openid email profile" && p.prompt === "select_account");
check("redirect URI points back at this server", p.redirect_uri === `${BASE}/api/auth/google/callback`);
const oauthCookie = first.start.headers.get("set-cookie") || "";
check("oauth cookie is HttpOnly, SameSite=Lax, scoped to the Google path", /HttpOnly/.test(oauthCookie) && /SameSite=Lax/.test(oauthCookie) && /Path=\/api\/auth\/google/.test(oauthCookie));

// ---------- new user
check("new Google user is signed in and welcomed", first.cb.status === 302 && first.cb.location === "/?welcome=google", first.cb.location);
let me = await G("GET", "/api/auth/me");
check("account has the Google identity and no passkeys", me.body.signedIn && me.body.identities?.[0]?.provider === "google" && me.body.identities[0].email === "sub-alice@example.com" && me.body.passkeys.length === 0);
check("display name comes from Google", me.body.displayName === "Gina");
const aliceRef = me.body.userRef;
check("oauth cookie cleared after the callback", !G.jar.has("mph_oauth"));

const G2 = browser();
const again = await viaGoogle(G2, { sub: "sub-alice" });
check("same Google account signs into the same MoneyPlugHub account", again.cb.location === "/" && (await G2("GET", "/api/auth/me")).body.userRef === aliceRef);

// ---------- replay and browser binding
const replay = await G2("GET", `/api/auth/google/callback?code=auth-code&state=${again.params.state}`);
check("a used state can't be replayed", new URL(replay.location, BASE).searchParams.get("authError") === "expired");
const Victim = browser(), Attacker = browser();
const cross = await viaGoogle(Attacker, { sub: "sub-attacker", callbackWith: Victim });
check("a callback from someone else's sign-in is refused in your browser", errOf(cross) === "state");
check("...and doesn't sign you in", (await Victim("GET", "/api/auth/me")).body.signedIn === false);
check("cancelled at Google comes back as 'cancelled'", errOf(await viaGoogle(browser(), { error: "access_denied" })) === "cancelled");

// ---------- ID token verification
const bad = async (name, opts) => { const r = await viaGoogle(browser(), { sub: "sub-bad", ...opts }); check(name, errOf(r) === "token", r.cb?.location); };
await bad("token for another app (wrong audience) refused", { claims: { aud: "someone-elses-client-id" } });
await bad("token from another issuer refused", { claims: { iss: "https://evil.example" } });
await bad("expired token refused", { claims: { exp: now() - 3600 } });
await bad("token with the wrong nonce refused", { claims: { nonce: "not-the-nonce" } });
await bad("token signed with an unknown key refused", { token: { signWith: "other" } });
await bad("unsigned token (alg none) refused", { token: { alg: "none" } });
await bad("token without a subject refused", { claims: { sub: undefined } });
{
  const r = await viaGoogle(browser(), { sub: "sub-pkce", token: { codeChallenge: "wrong" } });
  // The fake checks the verifier against what it was told; a mismatch makes it refuse the code.
  check("PKCE verifier is required by the token exchange", errOf(r) === "token");
}
{
  const B = browser();
  await viaGoogle(B, { sub: "sub-unverified", claims: { email_verified: false } });
  check("unverified email isn't stored", (await B("GET", "/api/auth/me")).body.identities?.[0]?.email === null);
}

// ---------- linking to a passkey account
const P = browser(), key = makeAuthenticator("p256");
const o = await P("POST", "/api/auth/register/options", { displayName: "Pat" });
const reg = await P("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: key.create(o.body.publicKey, { origin: BASE }) });
check("passkey account created for linking", reg.status === 200);
check("linking needs a signed-in user", (await browser()("POST", "/api/auth/google/start", { mode: "link" })).status === 401);
const link = await viaGoogle(P, { mode: "link", sub: "sub-pat" });
check("Google linked to the passkey account", link.cb.location === "/?linked=google#/profile", link.cb.location);
const G3 = browser();
await viaGoogle(G3, { sub: "sub-pat" });
check("signing in with the linked Google reaches the passkey account", (await G3("GET", "/api/auth/me")).body.userRef === reg.body.userRef);
check("a second Google account can't be linked to the same account", errOf(await viaGoogle(P, { mode: "link", sub: "sub-pat-other" })) === "already-linked");
{
  const Q = browser(), k2 = makeAuthenticator("p256");
  const o2 = await Q("POST", "/api/auth/register/options", { displayName: "Quinn" });
  await Q("POST", "/api/auth/register/verify", { challengeId: o2.body.challengeId, credential: k2.create(o2.body.publicKey, { origin: BASE }) });
  check("linking a Google account that belongs to another user is refused", errOf(await viaGoogle(Q, { mode: "link", sub: "sub-alice" })) === "identity-taken");
}
check("unlinking is allowed when a passkey remains", (await P("POST", "/api/auth/google/unlink")).status === 200);

// ---------- Google-only accounts keep at least one way in
check("Google-only user can't unlink their only sign-in", (await G("POST", "/api/auth/google/unlink")).status === 400);
const ko = await G("POST", "/api/auth/passkeys/options");
const kg = makeAuthenticator("p256");
const added = await G("POST", "/api/auth/passkeys/verify", { challengeId: ko.body.challengeId, credential: kg.create(ko.body.publicKey, { origin: BASE }) });
check("Google user can add a passkey", added.body.passkeys?.length === 1);
check("...and then remove it, because Google remains", (await G("POST", "/api/auth/passkeys/remove", { id: kg.id })).status === 200);

// ---------- claiming an old device account with Google
const L = browser();
const claim = await viaGoogle(L, { sub: "sub-legacy", legacyToken: "legacy-device-token-2" });
check("old device account claimed through Google", claim.cb.location === "/?claimed=1", claim.cb.location);
const legacyMe = await L("GET", "/api/auth/me");
check("claimed account keeps its userRef", legacyMe.body.userRef === "uh_legacy00000002");
check("legacy token can't be claimed again", (await browser()("POST", "/api/auth/google/start", { mode: "login", legacyToken: "legacy-device-token-2" })).status === 400);

done("google");
