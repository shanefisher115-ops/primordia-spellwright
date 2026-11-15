// End-to-end tests against a running production-mode server: passkey auth, sessions, CSRF,
// legacy migration, and the achievement tamper suite. Started by run.mjs.
// Usage: node server.test.mjs <baseUrl> <providerToken> <dataDir>
import path from "node:path";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { makeAuthenticator } from "./softauth.mjs";
import { canonicalize } from "../public/js/seal.js";
import { check, done } from "./check.mjs";

const [BASE, PROVIDER, DATA] = process.argv.slice(2);
// DATA is the Node data folder, or the Worker's local D1 file (run-worker.mjs).
const dbFile = d => d.endsWith(".sqlite") ? d : path.join(d, "moneyplughub.db");
const ORIGIN = BASE;

// A client keeps its own cookie, like a browser profile.
function client() {
  let cookie = "";
  const c = async (method, p, body, headers = {}) => {
    const res = await fetch(BASE + p, { method, headers: { "content-type": "application/json", "x-mph-request": "1", ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    for (const s of res.headers.getSetCookie?.() || []) { const v = s.split(";")[0]; cookie = v.endsWith("=") ? "" : v; }
    let data = {}; try { data = await res.json(); } catch { /* empty body */ }
    return { status: res.status, body: data, headers: res.headers };
  };
  c.setCookie = v => { cookie = v; };
  return c;
}
async function register(c, auth, displayName = "Tester", extra = {}) {
  const o = await c("POST", "/api/auth/register/options", { displayName, ...extra });
  const out = await c("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: auth.create(o.body.publicKey, { origin: ORIGIN }) });
  if (out.status === 200) auth.userHandle = o.body.publicKey.user.id;
  return out;
}
async function login(c, auth, opts = {}) {
  const o = await c("POST", "/api/auth/login/options");
  return c("POST", "/api/auth/login/verify", { challengeId: o.body.challengeId, credential: auth.get(o.body.publicKey, { origin: ORIGIN, ...opts }) });
}

// ================= passkeys and sessions
const health = await client()("GET", "/api/health");
check("security headers sent", /default-src 'self'/.test(health.headers.get("content-security-policy") || "") && health.headers.get("x-content-type-options") === "nosniff");
check("anonymous device accounts are gone", (await client()("POST", "/api/session")).status !== 201);

const A = client(), keyA = makeAuthenticator("p256");
check("sign-up needs a name", (await A("POST", "/api/auth/register/options", { displayName: "  " })).status === 400);
let o = await A("POST", "/api/auth/register/options", { displayName: "Tester" });
check("registration options request a discoverable passkey", o.body.publicKey?.authenticatorSelection?.residentKey === "required" && o.body.publicKey.rp.id === "localhost");
check("wrong origin rejected", (await A("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: keyA.create(o.body.publicKey, { origin: "https://evil.example" }) })).status === 400);
check("challenge is single-use", (await A("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: keyA.create(o.body.publicKey, { origin: ORIGIN }) })).status === 400);
o = await A("POST", "/api/auth/register/options", { displayName: "Tester" });
check("wrong relying-party id rejected", (await A("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: keyA.create(o.body.publicKey, { origin: ORIGIN, rpId: "evil.example" }) })).status === 400);
o = await A("POST", "/api/auth/register/options", { displayName: "Tester" });
check("wrong challenge rejected", (await A("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: keyA.create(o.body.publicKey, { origin: ORIGIN, challenge: "AAAA" }) })).status === 400);
const reg = await register(A, keyA);
check("registration succeeds with a P-256 passkey", reg.status === 200 && /^uh_/.test(reg.body.userRef));
const setCookie = reg.headers.get("set-cookie") || "";
check("session cookie is HttpOnly + SameSite=Strict", /HttpOnly/.test(setCookie) && /SameSite=Strict/.test(setCookie));
check("8 recovery codes issued", reg.body.recoveryCodes?.length === 8);
const me = await A("GET", "/api/auth/me");
check("signed in after registration", me.body.signedIn === true && me.body.passkeys.length === 1);
{
  const B = client(); const op = await B("POST", "/api/auth/register/options", { displayName: "X" });
  check("same passkey can't register twice", (await B("POST", "/api/auth/register/verify", { challengeId: op.body.challengeId, credential: keyA.create(op.body.publicKey, { origin: ORIGIN }) })).status === 409);
}

// CSRF
check("POST without X-MPH-Request refused", (await A("POST", "/api/events", { type: "task.complete", taskId: "task_micro_005" }, { "x-mph-request": "" })).status === 403);
check("POST from a foreign Origin refused", (await A("POST", "/api/events", { type: "task.complete", taskId: "task_micro_005" }, { origin: "https://evil.example" })).status === 403);
check("no cookie means 401", (await client()("GET", "/api/state")).status === 401);
{ const X = client(); X.setCookie("mph_session=forged"); check("forged cookie means 401", (await X("GET", "/api/state")).status === 401); }

// Sign in on a second "browser"
const A2 = client();
check("tampered assertion signature rejected", (await login(A2, keyA, { tamper: true })).status === 400);
const li = await login(A2, keyA);
check("sign-in with passkey works", li.status === 200 && li.body.userRef === reg.body.userRef, `${li.status} ${li.body.error || ""}`);
keyA.counter = 1;
check("counter going backwards is rejected (cloned key)", (await login(A2, keyA)).status === 400);
keyA.counter = 10;
check("unknown passkey rejected", (await login(client(), makeAuthenticator("p256"))).status === 401);

// Ed25519 passkeys
const keyE = makeAuthenticator("ed25519");
check("Ed25519 passkey registers", (await register(client(), keyE, "Ed")).status === 200);
check("Ed25519 passkey signs in", (await login(client(), keyE)).status === 200);

// Managing passkeys
check("can't remove the only passkey", (await A("POST", "/api/auth/passkeys/remove", { id: keyA.id })).status === 400);
const keyA2 = makeAuthenticator("p256");
o = await A("POST", "/api/auth/passkeys/options");
check("add-passkey excludes existing keys", o.body.publicKey.excludeCredentials?.length === 1);
check("second passkey added", (await A("POST", "/api/auth/passkeys/verify", { challengeId: o.body.challengeId, credential: keyA2.create(o.body.publicKey, { origin: ORIGIN }) })).body.passkeys?.length === 2);
keyA2.userHandle = o.body.publicKey.user.id;
check("first passkey removed once another exists", (await A("POST", "/api/auth/passkeys/remove", { id: keyA.id })).body.passkeys?.length === 1);
check("removed passkey can no longer sign in", (await login(client(), keyA)).status === 401);

// Recovery codes
const R = client();
check("bad recovery code rejected", (await R("POST", "/api/auth/recover", { code: "AAAA-BBBB-CCCC" })).status === 401);
const code = reg.body.recoveryCodes[0];
const rec = await R("POST", "/api/auth/recover", { code: code.toLowerCase().replace(/-/g, " ") });
check("recovery code signs in (case and spacing ignored)", rec.status === 200 && rec.body.codesLeft === 7);
check("recovery code is single-use", (await client()("POST", "/api/auth/recover", { code })).status === 401);

// Sessions
const L = client(); await login(L, keyA2);
check("second session works", (await L("GET", "/api/state")).status === 200);
await L("POST", "/api/auth/logout");
check("logout ends that session", (await L("GET", "/api/state")).status === 401);
check("other sessions unaffected by logout", (await A("GET", "/api/state")).status === 200);
await A("POST", "/api/auth/logout-all");
check("logout-all ends every session", (await A2("GET", "/api/state")).status === 401 && (await R("GET", "/api/state")).status === 401);

// ================= legacy migration (run.mjs writes an old-format account before the server starts)
const LG = client();
o = await LG("POST", "/api/auth/register/options", { displayName: "Legacy", legacyToken: "legacy-device-token" });
check("legacy device token can start a claim", o.status === 200);
const keyL = makeAuthenticator("p256");
const claim = await LG("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: keyL.create(o.body.publicKey, { origin: ORIGIN }) });
check("claim attaches passkey to the old account", claim.status === 200 && claim.body.claimed === true && claim.body.userRef === "uh_legacy00000000");
const legacyState = (await LG("GET", "/api/state")).body.state;
check("old progress kept after migration", legacyState?.profile?.name === "Old Timer" && legacyState.xp.lifetime === 1234);
check("legacy token can't be claimed twice", (await client()("POST", "/api/auth/register/options", { displayName: "X", legacyToken: "legacy-device-token" })).status === 400);

// ================= achievement tamper suite (over passkey sessions)
const S = client(), keyS = makeAuthenticator("p256");
const sreg = await register(S, keyS, "Saver");
const ev = body => S("POST", "/api/events", body);
let r = await ev({ type: "profile.create", name: "Saver", classId: "guardian", monthlyExpenses: 1 });
check("profile created", r.status === 200 && r.body.state.profile.name === "Saver");
check("unknown event 'achievement.unlock' rejected", (await ev({ type: "achievement.unlock", achievementId: "ach_milestone_debt_free" })).status === 400);
r = await ev({ type: "profile.update", achievements: { ach_milestone_debt_free: 1 }, xp: { lifetime: 999999 } });
check("profile.update ignores injected fields", r.status === 200 && !r.body.state.achievements.ach_milestone_debt_free && r.body.state.xp.lifetime < 999999);
check("time travel disabled in production", (await ev({ type: "clock.advance" })).status === 403);
check("dev bank sync disabled in production", (await S("POST", "/api/dev/evidence", { records: [{ kind: "savings-deposit", amount: 1e6 }] })).status === 403);
r = await ev({ type: "task.complete", taskId: "task_micro_005" });
check("receipt issued with bindings", r.body.state.receipts.ach_milestone_first_task?.payload?.bindings["stats.tasks.completed"] === 1);
// Note-proven tasks: the server only counts them with a real note, and keeps the note.
r = await ev({ type: "task.complete", taskId: "task_micro_019" });
check("a note task can't be completed with a tap", r.status === 200 && r.body.result.ok === false && !r.body.state.completions.some(c => c.taskId === "task_micro_019"));
r = await ev({ type: "task.complete", taskId: "task_micro_019", note: "Paid my phone bill on time and felt relieved instead of stressed about money today." });
check("a note task with a real note counts, and the note is saved", r.body.result?.ok === true && r.body.state.notes.at(-1)?.text.startsWith("Paid my phone") && r.body.state.completions.at(-1).note);
check("an oversized note is refused", (await ev({ type: "task.complete", taskId: "task_micro_031", note: "honest spending reflection ".repeat(400) })).body.result.ok === false);
check("a note can't be sent as an object", (await ev({ type: "task.complete", taskId: "task_micro_031", note: { text: "x" } })).body.result.ok === false);
r = await ev({ type: "savings.self-report", amount: 50000, kind: "emergency" });
check("self-reported money unlocks nothing verified", !Object.keys(r.body.state.achievements).some(id => id.startsWith("ach_savings_")));
const levelBefore = r.body.state.xp.lifetime;
r = await client()("POST", "/api/provider/evidence", { userRef: sreg.body.userRef, records: [{ kind: "monthly-expenses", amount: 2000 }, { kind: "savings-deposit", amount: 6500, account: "emergency" }] }, { "x-provider-token": PROVIDER });
check("provider evidence accepted", r.status === 200);
const st = (await S("GET", "/api/state")).body.state;
const vr = st.receipts.ach_savings_ef_3mo;
check("verified achievement + receipt", vr?.payload?.evidenceLevel === "verified" && vr.payload.bindings["stats.savings.emergencyMonths"] === 3.25);
check("big deposit banks XP instead of skipping levels", st.xp.reserve > 0 && st.xp.lifetime - levelBefore < 2000, `gained ${st.xp.lifetime - levelBefore}, reserve ${st.xp.reserve}`);
let v = await client()("POST", "/api/receipts/verify", { receipt: vr });
check("genuine receipt verifies", v.body.valid && v.body.productionValid);
const t1 = structuredClone(vr); t1.payload.achievementId = "ach_savings_50000";
check("edited receipt fails", !(await client()("POST", "/api/receipts/verify", { receipt: t1 })).body.valid);
const { privateKey } = generateKeyPairSync("ed25519");
const forged = structuredClone(vr); forged.payload.achievementId = "ach_milestone_debt_free";
const dg = "sha256:" + createHash("sha256").update(canonicalize(forged.payload)).digest("hex");
forged.seal.payloadDigest = dg; forged.seal.signature = sign(null, Buffer.from("mph-receipt-v1\n" + dg), privateKey).toString("base64url");
v = await client()("POST", "/api/receipts/verify", { receipt: forged });
check("self-signed forged receipt fails", !v.body.valid && v.body.checks.digest && !v.body.checks.signature);
// Where a receipt came from, read from the event log (server/receipts.mjs#receiptStory)
const told = (await S("GET", "/api/receipts/story?achievement=ach_savings_ef_3mo")).body;
check("receipt story: issued by this server's key, caused by the provider's evidence", told.recorded === true && told.who.issuedBy === "server:" + vr.payload.keyId && told.causedBy.length === 2 && told.causedBy.every(e => e.type === "evidence.recorded" && e.actor === "bank:provider"), JSON.stringify(told).slice(0, 400));
check("receipt story: the values the condition read, over an intact chain", told.why?.read["stats.savings.emergencyMonths"] === 3.25 && told.chain?.intact === true);
check("no story without a receipt", (await S("GET", "/api/receipts/story?achievement=ach_milestone_debt_free")).status === 404);
check("a receipt story needs a session", (await client()("GET", "/api/receipts/story?achievement=ach_savings_ef_3mo")).status === 401);
check("event chain intact", (await S("GET", "/api/audit")).body.intact === true);
// Tamper with the database directly
const db = new DatabaseSync(dbFile(DATA));
const row = db.prepare("SELECT id, state_json FROM users WHERE user_ref = ?").get(sreg.body.userRef);
const doc = JSON.parse(row.state_json); doc.events[2].id = "task_structural_024";
db.prepare("UPDATE users SET state_json = ? WHERE id = ?").run(JSON.stringify(doc), row.id);
db.close();
const audit = (await S("GET", "/api/audit")).body;
check("edited database row breaks the chain", audit.intact === false && audit.brokenAt === 2, JSON.stringify(audit));
await ev({ type: "account.reset" });
check("receipts revoked after reset", !(await client()("POST", "/api/receipts/verify", { receipt: vr })).body.valid);

const statuses = [];
for (let i = 0; i < 12; i++) statuses.push((await client()("POST", "/api/auth/recover", { code: "ZZZZ-ZZZZ-ZZZZ" })).status);
check("recovery-code guessing is rate limited", statuses.includes(429), statuses.join(","));

done("server");
