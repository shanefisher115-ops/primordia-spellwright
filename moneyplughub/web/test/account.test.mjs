// Data export and account deletion (server/account.mjs). Started by run.mjs and run-worker.mjs.
// Usage: node account.test.mjs <baseUrl> <fakePlaidUrl> <dataDir or D1 .sqlite file>
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeAuthenticator } from "./softauth.mjs";
import { check, done } from "./check.mjs";

const [BASE, PLAID, DATA] = process.argv.slice(2);
function withDb(fn) {
  const db = new DatabaseSync(DATA.endsWith(".sqlite") ? DATA : path.join(DATA, "moneyplughub.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  try { return fn(db); } finally { db.close(); }
}
async function player(name) {
  let cookie = "";
  const c = async (method, p, body, headers = {}) => {
    const res = await fetch(BASE + p, { method, headers: { "content-type": "application/json", "x-mph-request": "1", ...(cookie ? { cookie } : {}), ...headers }, body: body && JSON.stringify(body) });
    for (const s of res.headers.getSetCookie?.() || []) { const v = s.split(";")[0]; if (v.startsWith("mph_session=")) cookie = v.endsWith("=") ? "" : v; }
    const text = await res.text();
    let data = {}; try { data = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, body: data, text };
  };
  const key = makeAuthenticator("p256");
  const o = await c("POST", "/api/auth/register/options", { displayName: name });
  c.ref = (await c("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: key.create(o.body.publicKey, { origin: BASE }) })).body.userRef;
  await c("POST", "/api/events", { type: "profile.create", name, classId: "guardian" });
  c.cookie = () => cookie;
  return c;
}
const del = (c, confirm = "DELETE", headers) => c("POST", "/api/account/delete", { confirm }, headers);

const A = await player("Leaver"), B = await player("Stayer");
await B("POST", "/api/referrals/claim", { code: A.ref });
let r = await A("POST", "/api/events", { type: "task.complete", taskId: "task_micro_019", note: "Private thought: paying rent early made me feel calm and oddly proud today." });
const receipt = Object.values(r.body.state.receipts)[0];
await A("POST", "/api/bank/sandbox-link");
const uid = withDb(db => db.prepare("SELECT id FROM users WHERE user_ref = ?").get(A.ref).id);
const sealed = withDb(db => db.prepare("SELECT access_token_enc FROM bank_items WHERE user_id = ?").get(uid).access_token_enc);
await A("POST", "/api/auth/passkeys/options"); // a pending challenge, which has no foreign key
check("the receipt is valid before deletion", (await B("POST", "/api/receipts/verify", { receipt })).body.valid === true);

// ---------- export
check("export needs a signed-in user", (await fetch(BASE + "/api/account/export").then(async x => { await x.text(); return x.status; })) === 401);
r = await A("GET", "/api/account/export");
check("export includes notes, sign-in, bank and invites", /Private thought/.test(r.text) && r.body.signIn.passkeys.length === 1 && r.body.signIn.sessions.length === 1 && r.body.banks.length === 1 && r.body.referrals.referred[0]?.displayName === "Stayer");
check("export leaks no tokens, hashes or internal ids", !r.text.includes(sealed) && !/access-sandbox|id_hash|code_hash/.test(r.text) && !r.text.includes(uid) && !r.text.includes(A.cookie().split("=")[1]));
check("export holds only your own data", !(await B("GET", "/api/account/export")).text.includes("Private thought"));

// ---------- safeguards
check("deletion needs the CSRF header", (await del(A, "DELETE", { "x-mph-request": "" })).status === 403);
check("deletion needs the typed confirmation", (await del(A, "yes")).status === 400);
const setStarted = at => withDb(db => db.prepare("UPDATE sessions SET created_at = ? WHERE user_id = ?").run(at, uid));
setStarted(Date.now() - 16 * 60e3);
check("deletion needs a recent sign-in", (await del(A)).status === 403);
setStarted(Date.now());
withDb(db => db.prepare("UPDATE bank_items SET access_token_enc = 'v1:AA:AA:AA' WHERE user_id = ?").run(uid));
check("if bank access can't be revoked, deletion stops", (await del(A)).status === 502);
check("and the account is untouched", (await A("GET", "/api/state")).body.state?.notes.length === 1 && withDb(db => db.prepare("SELECT COUNT(*) n FROM bank_items WHERE user_id = ?").get(uid).n) === 1);
withDb(db => db.prepare("UPDATE bank_items SET access_token_enc = ? WHERE user_id = ?").run(sealed, uid));

// ---------- deletion
const itemId = withDb(db => db.prepare("SELECT item_id FROM bank_items WHERE user_id = ?").get(uid).item_id);
const oldCookie = A.cookie();
check("deletion works", (await del(A)).status === 200 && A.cookie() === "");
const plaid = await fetch(PLAID + "/__state").then(x => x.json());
check("bank access was revoked at Plaid", plaid.items.find(i => i.itemId === itemId)?.removed === true);
check("the old session no longer works", (await A("GET", "/api/state", undefined, { cookie: oldCookie })).status === 401);
// Looks in every column of every table, so a table added later can't be forgotten.
const left = withDb(db => {
  const hits = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all()) {
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) if (Object.values(row).some(v => typeof v === "string" && (v.includes(uid) || v.includes(itemId) || v.includes("Private thought") || v.includes(A.ref)))) hits.push(name);
  }
  return hits;
});
check("nothing about them is left in any table", left.length === 0, left.join());
check("their receipts no longer verify", (await B("POST", "/api/receipts/verify", { receipt })).body.checks?.notRevoked === false);
check("other players are unaffected", (await B("GET", "/api/state")).status === 200 && (await B("GET", "/api/referrals")).body.referredBy === null);

// ---------- pages
for (const page of ["privacy", "terms"]) {
  const res = await fetch(`${BASE}/${page}.html`);
  check(`the ${page} page is served`, res.status === 200 && new RegExp(`<h1>${page}</h1>`, "i").test(await res.text()));
}
await new Promise(x => setTimeout(x, 300)); // let connections close before exit (see offers.test.mjs)
done("account");
