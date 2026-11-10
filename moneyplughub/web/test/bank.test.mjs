// Bank connection end-to-end against the fake Plaid in fakeplaid.mjs. Started by run.mjs.
// Usage: node bank.test.mjs <baseUrl> <fakePlaidUrl> <dataDir>
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeAuthenticator } from "./softauth.mjs";
import { check, done } from "./check.mjs";

const [BASE, FAKE, DATA] = process.argv.slice(2);
// DATA is the Node data folder, or the Worker's local D1 file (run-worker.mjs).
const dbFile = d => d.endsWith(".sqlite") ? d : path.join(d, "moneyplughub.db");

function client() {
  let cookie = "";
  return async (method, p, body, headers = {}) => {
    const res = await fetch(BASE + p, { method, headers: { "content-type": "application/json", "x-mph-request": "1", ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    for (const s of res.headers.getSetCookie?.() || []) { const v = s.split(";")[0]; if (v.startsWith("mph_session=")) cookie = v.endsWith("=") ? "" : v; }
    let data = {}; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: data };
  };
}
async function signedIn(name) {
  const c = client(), key = makeAuthenticator("p256");
  const o = await c("POST", "/api/auth/register/options", { displayName: name });
  await c("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: key.create(o.body.publicKey, { origin: BASE }) });
  await c("POST", "/api/events", { type: "profile.create", name, classId: "guardian" });
  return c;
}
const script = body => fetch(FAKE + "/__script", { method: "POST", body: JSON.stringify(body) });
const stateOf = async c => (await c("GET", "/api/state")).body.state;

// ---------- setup and access control
const health = (await client()("GET", "/api/health")).body;
check("health reports bank connections on (sandbox)", health.bank?.enabled === true && health.bank.env === "sandbox");
check("bank routes need a signed-in user", (await client()("GET", "/api/bank/items")).status === 401);
const A = await signedIn("Banker");
check("bank POSTs need the CSRF header", (await A("POST", "/api/bank/sandbox-link", {}, { "x-mph-request": "" })).status === 403);

// Money tasks done before linking: the bank should confirm them afterwards.
for (const taskId of ["task_micro_005", "task_structural_003", "task_weekly_034", "task_weekly_028", "task_micro_001"]) await A("POST", "/api/events", { type: "task.complete", taskId });
// Bank-required tasks claimed before linking: they pay nothing yet.
let claim = (await A("POST", "/api/events", { type: "task.complete", taskId: "task_structural_001" })).body;
check("a bank-required task is only a claim without a bank", claim.result?.ok && claim.result.pending === true && !claim.state.completions.some(c => c.taskId === "task_structural_001"));
check("'Automate your savings' is waiting for the bank too", claim.state.claims.some(c => c.taskId === "task_structural_003"));

// ---------- linking a (test) bank
let r = await A("POST", "/api/bank/sandbox-link");
check("linking a test bank syncs immediately", r.status === 200 && r.body.recorded > 0, JSON.stringify(r.body).slice(0, 200));
const item = r.body.items?.[0];
const roles = Object.fromEntries((item?.accounts || []).map(a => [a.subtype, a.role]));
check("savings counts as savings, checking doesn't", roles.savings === "general" && roles.checking === "ignore");
check("bank notices tell the player what was confirmed", (r.body.notices || []).some(n => /Your bank confirmed/.test(n.text)));

const db = new DatabaseSync(dbFile(DATA), { readOnly: true });
const row = db.prepare("SELECT access_token_enc, state_json FROM bank_items").get();
db.close();
check("the bank access token is encrypted at rest", row && /^v1:/.test(row.access_token_enc) && !row.access_token_enc.includes("access-sandbox"));
check("raw transactions aren't stored", !row.state_json.includes("Coffee") && !row.state_json.includes("Etsy"));

let st = await stateOf(A);
const ev = kind => st.evidence.filter(e => e.kind === kind && e.source === "bank:plaid");
check("a transfer into savings becomes a savings deposit", ev("savings-deposit").length === 1 && ev("savings-deposit")[0].amount === 250);
check("interest, wages and pending transfers aren't counted as deposits", !st.evidence.some(e => e.amount === 3.1 || e.amount === 999 || e.amount === 2000));
check("side income is recognized", ev("income").length === 1 && ev("income")[0].amount === 120);
check("a recurring transfer to savings counts as automated savings", ev("automation").some(e => e.what === "savings"));
check("recurring utilities count as bills on a schedule", ev("automation").some(e => e.what === "bills"));
check("card debt (not the mortgage) and recurring costs are recorded", ev("debt-balance")[0]?.amount === 500 && ev("monthly-expenses")[0]?.amount === 96);

const verified = id => st.completions.find(c => c.taskId === id)?.bankVerified;
check("'Move $5 to savings' is bank-verified", Boolean(verified("task_micro_005")));
check("'Automate your savings' is bank-verified", Boolean(verified("task_structural_003")));
check("'Earn a small side income' is bank-verified", Boolean(verified("task_weekly_034")));
check("tasks without a bank signal aren't verified", !verified("task_micro_001"));
check("verified savings achievements unlock from bank data", Boolean(st.achievements.ach_savings_250) && st.receipts.ach_savings_250?.payload?.evidenceLevel === "verified");

// ---------- re-syncing never double counts
r = await A("POST", "/api/bank/sync", { itemId: item.itemId });
st = await stateOf(A);
check("a re-sync with no changes records nothing", r.body.recorded === 0 && ev("savings-deposit").length === 1);

// ---------- later changes at the bank
await script({ action: "stopStream", streamPrefix: "out-netflix" });
await script({ action: "setBalance", accountPrefix: "cc-", current: 0 });
r = await A("POST", "/api/bank/sync", { itemId: item.itemId });
st = await stateOf(A);
check("a stopped subscription is detected, with its yearly saving", ev("subscription-cancelled")[0]?.amount === 186, JSON.stringify(ev("subscription-cancelled")));
check("'Cancel or pause one subscription' is then bank-verified", Boolean(verified("task_weekly_028")));
check("a card paid down to zero counts as a debt cleared", ev("debt-cleared").length === 1 && ev("debt-balance").some(e => e.amount === 0));

// ---------- account roles
check("cards can't be marked as savings", (await A("POST", "/api/bank/account-role", { itemId: item.itemId, accountId: item.accounts.find(a => a.type === "credit").id, role: "general" })).status === 400);
r = await A("POST", "/api/bank/account-role", { itemId: item.itemId, accountId: item.accounts.find(a => a.subtype === "savings").id, role: "emergency" });
check("savings can be marked as the emergency fund", r.body.items?.[0]?.accounts.find(a => a.subtype === "savings")?.role === "emergency");
await script({ action: "addTransaction", accountPrefix: "sav-", transaction: { transaction_id: "t-ef-1", amount: -400, name: "Emergency transfer" } });
await A("POST", "/api/bank/sync", { itemId: item.itemId });
st = await stateOf(A);
check("new deposits then count toward the emergency fund", st.evidence.some(e => e.ref === "txn:t-ef-1" && e.account === "emergency"));
check("the emergency fund's balance is recorded", st.evidence.some(e => e.kind === "emergency-balance" && e.amount >= 1000));
check("which confirms the claimed $1,000 emergency fund", Boolean(verified("task_structural_001")) && !st.claims.some(c => c.taskId === "task_structural_001"));
claim = (await A("POST", "/api/events", { type: "task.complete", taskId: "task_structural_025" })).body;
check("'whole money system' stays pending without debt autopay", claim.result?.pending === true);
claim = (await A("POST", "/api/events", { type: "task.complete", taskId: "task_structural_024" })).body;
check("'free of consumer debt' completes at once with the $0 balance on record", claim.result?.ok && claim.result.pending === false && claim.state.completions.some(c => c.taskId === "task_structural_024" && c.bankVerified));

// ---------- isolation and disconnecting
const B = await signedIn("Other");
check("another user can't sync your bank", (await B("POST", "/api/bank/sync", { itemId: item.itemId })).status === 404);
check("another user can't disconnect your bank", (await B("POST", "/api/bank/remove", { itemId: item.itemId })).status === 404);
check("another user doesn't see your bank", (await B("GET", "/api/bank/items")).body.items?.length === 0);
r = await A("POST", "/api/bank/remove", { itemId: item.itemId });
check("disconnecting removes the connection", r.status === 200 && r.body.items?.length === 0);
const fake = await (await fetch(FAKE + "/__state")).json();
check("disconnecting also revokes access at Plaid", fake.items.find(i => i.itemId === item.itemId)?.removed === true);
st = await stateOf(A);
check("progress earned from the bank is kept after disconnecting", Boolean(st.achievements.ach_savings_250));

done("bank");
