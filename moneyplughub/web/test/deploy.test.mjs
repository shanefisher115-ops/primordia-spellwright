// Closed-beta configuration (DEPLOY.md): invite-only sign-up, client IPs from the trusted local
// proxy, signing key from MPH_RECEIPT_KEY, scheduled backups. Started by run.mjs.
// Usage: node deploy.test.mjs <baseUrl> <fakeGoogleUrl> <clientId> <backupDir> <expectedKeyX>
import { readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeAuthenticator } from "./softauth.mjs";
import { check, done } from "./check.mjs";

const [BASE, FAKE, CLIENT_ID, BACKUPS, KEY_X] = process.argv.slice(2);

function client(extraHeaders = {}) {
  const jar = new Map();
  const c = async (method, p, body, headers = {}) => {
    const cookie = [...jar].filter(([, v]) => p.startsWith(v.path)).map(([k, v]) => `${k}=${v.value}`).join("; ");
    const res = await fetch(BASE + p, { method, redirect: "manual", headers: { "content-type": "application/json", "x-mph-request": "1", ...(cookie ? { cookie } : {}), ...extraHeaders, ...headers }, body: body ? JSON.stringify(body) : undefined });
    for (const s of res.headers.getSetCookie?.() || []) {
      const [pair, ...attrs] = s.split(";").map(x => x.trim()); const [name, ...v] = pair.split("=");
      const pathAttr = attrs.find(a => a.toLowerCase().startsWith("path="))?.slice(5) || "/";
      if (!v.join("=") || /max-age=0/i.test(s)) jar.delete(name); else jar.set(name, { value: v.join("="), path: pathAttr });
    }
    let data = {}; try { data = await res.json(); } catch { /* redirect */ }
    return { status: res.status, body: data, location: res.headers.get("location") };
  };
  return c;
}
async function passkeySignup(c, inviteCode) {
  const key = makeAuthenticator("p256");
  const o = await c("POST", "/api/auth/register/options", { displayName: "Beta Tester", inviteCode });
  if (o.status !== 200) return o;
  return c("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: key.create(o.body.publicKey, { origin: BASE }) });
}
const now = () => Math.floor(Date.now() / 1000);
async function googleSignup(c, { sub, email, inviteCode }) {
  const start = await c("POST", "/api/auth/google/start", { mode: "login", inviteCode });
  const p = Object.fromEntries(new URL(start.body.url).searchParams);
  await fetch(FAKE + "/__next", { method: "POST", body: JSON.stringify({ codeChallenge: p.code_challenge, claims: { iss: "https://accounts.google.com", aud: CLIENT_ID, sub, email, email_verified: true, given_name: "Beta", nonce: p.nonce, iat: now(), exp: now() + 3600 } }) });
  const cb = await c("GET", `/api/auth/google/callback?code=x&state=${p.state}`);
  return new URL(cb.location, BASE);
}

// ---------- configuration is reported to the app
const health = (await client()("GET", "/api/health")).body;
check("health says invites use codes and emails", health.invite?.codes === true && health.invite?.emails === true);
check("without Plaid credentials bank connections are off", health.bank?.enabled === false && (await (await fetch(BASE + "/api/bank/items")).status) !== 200);

// ---------- invite-only sign-up with passkeys
check("passkey sign-up without a code is refused", (await passkeySignup(client())).status === 403);
check("passkey sign-up with a wrong code is refused", (await passkeySignup(client(), "nope")).status === 403);
check("passkey sign-up with a valid code works (case and spacing ignored)", (await passkeySignup(client(), "  beta-TIDE-7 ")).status === 200);
check("any listed code works", (await passkeySignup(client(), "second-code")).status === 200);

// ---------- invite-only sign-up with Google
check("new Google user without a code or invited email is refused", (await googleSignup(client(), { sub: "g-stranger", email: "stranger@example.com" })).searchParams.get("authError") === "invite");
check("new Google user with a code gets in", (await googleSignup(client(), { sub: "g-coded", email: "coded@example.com", inviteCode: "Beta-Tide-7" })).searchParams.get("welcome") === "google");
check("an invited Google email needs no code", (await googleSignup(client(), { sub: "g-invited", email: "Invited@Example.com" })).searchParams.get("welcome") === "google");
const back = await googleSignup(client(), { sub: "g-coded", email: "coded@example.com" });
check("returning users sign in without a code", back.pathname === "/" && !back.searchParams.get("authError"));

// ---------- client IPs behind the local proxy
const burst = async headers => { const s = []; for (let i = 0; i < 11; i++) s.push((await client(headers)("POST", "/api/auth/recover", { code: "ZZZZ-ZZZZ-ZZZZ" })).status); return s; };
const a = await burst({ "x-forwarded-for": "203.0.113.1" });
check("one visitor hitting the limit gets 429", a.includes(429), a.join(","));
const b = (await client({ "x-forwarded-for": "203.0.113.2" })("POST", "/api/auth/recover", { code: "ZZZZ-ZZZZ-ZZZZ" })).status;
check("a different visitor behind the same proxy isn't blocked", b === 401, String(b));
const spoof = (await client({ "x-forwarded-for": "198.51.100.9, 203.0.113.1" })("POST", "/api/auth/recover", { code: "ZZZZ-ZZZZ-ZZZZ" })).status;
check("a client can't dodge the limit by forging X-Forwarded-For", spoof === 429, String(spoof));

// ---------- signing key from MPH_RECEIPT_KEY
const jwks = (await client()("GET", "/.well-known/mph-receipt-keys.json")).body;
check("receipts are signed with the key from MPH_RECEIPT_KEY", jwks.keys?.[0]?.jwk?.x === KEY_X);

// ---------- backups
const files = readdirSync(BACKUPS);
const snap = files.find(f => /^moneyplughub-\d{8}-\d{6}\.db$/.test(f));
check("a backup is written at startup", Boolean(snap), files.join(", "));
check("no key file is copied when the key comes from a secret", !files.includes("keys.json"));
if (snap) {
  const db = new DatabaseSync(path.join(BACKUPS, snap), { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  db.close();
  check("the backup is a complete database", ["users", "credentials", "sessions", "identities", "revoked_receipts"].every(t => tables.includes(t)), tables.join(","));
}

done("deploy");
