// Invite links and "with someone" tasks (server/referrals.mjs), end to end over passkey sessions.
// Started by run.mjs and run-worker.mjs. Account ages are moved back in the database directly, since
// a production server has no time travel.
// Usage: node referrals.test.mjs <baseUrl> <dataDir or D1 .sqlite file>
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeAuthenticator } from "./softauth.mjs";
import { check, done } from "./check.mjs";

const [BASE, DATA] = process.argv.slice(2);
const dbFile = d => d.endsWith(".sqlite") ? d : path.join(d, "moneyplughub.db");
const DAY = 86400e3;

function client() {
  let cookie = "";
  return async (method, p, body, headers = {}) => {
    const res = await fetch(BASE + p, { method, headers: { "content-type": "application/json", "x-mph-request": "1", ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    for (const s of res.headers.getSetCookie?.() || []) { const v = s.split(";")[0]; if (v.startsWith("mph_session=")) cookie = v.endsWith("=") ? "" : v; }
    let data = {}; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: data };
  };
}
async function player(name, { profile = true } = {}) {
  const c = client(), key = makeAuthenticator("p256");
  const o = await c("POST", "/api/auth/register/options", { displayName: name });
  const v = await c("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: key.create(o.body.publicKey, { origin: BASE }) });
  if (profile) await c("POST", "/api/events", { type: "profile.create", name, classId: "guardian" });
  c.ref = v.body.userRef;
  return c;
}
// Moves an account's creation date back, as if it had existed for `days` days.
function age(ref, days) {
  const db = new DatabaseSync(dbFile(DATA));
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare("UPDATE users SET created_at = ? WHERE user_ref = ?").run(Date.now() - days * DAY, ref);
  db.close();
}
const claim = (c, code) => c("POST", "/api/referrals/claim", { code });
const start = (c, taskId, partnerRef) => c("POST", "/api/referrals/joint", { taskId, partnerRef });
const respond = (c, id, accept) => c("POST", "/api/referrals/joint/respond", { id, accept });
const completions = async (c, taskId) => (await c("GET", "/api/state")).body.state.completions.filter(x => x.taskId === taskId);
const TEACH = "task_lifestyle_024", WIN = "task_micro_040";

const A = await player("Alice"), B = await player("Bo"), C = await player("Cy");

// ---------- invite links
let r = await A("GET", "/api/referrals");
check("everyone gets an invite link with their code", r.status === 200 && r.body.code === A.ref && r.body.link.endsWith(`/?ref=${A.ref}`));
check("referrals need a signed-in user", (await client()("GET", "/api/referrals")).status === 401);
check("claiming needs the CSRF header", (await B("POST", "/api/referrals/claim", { code: A.ref }, { "x-mph-request": "" })).status === 403);
r = await claim(B, A.ref);
check("a new account can join through an invite link", r.status === 200 && r.body.referredBy?.displayName === "Alice");
r = await A("GET", "/api/referrals");
check("the inviter sees who joined", r.body.referred.some(p => p.displayName === "Bo"));
check("the invited person sees who invited them", (await B("GET", "/api/referrals")).body.referredBy?.displayName === "Alice");
check("internal account ids never leave the server", !/\bu_[0-9a-f]{20}\b/.test(JSON.stringify(r.body)));
check("an account joins through only one invite", (await claim(B, C.ref)).status === 409);
check("you can't use your own link", (await claim(C, C.ref)).status === 400);
check("you can't be invited by someone you invited", (await claim(A, B.ref)).status === 400);
check("made-up codes are refused", (await claim(C, "uh_0000000000000000")).status === 404 && (await claim(C, "x' OR 1=1")).status === 400);
const D = await player("Dee");
age(D.ref, 2);
check("an invite link only counts right after sign-up", (await claim(D, A.ref)).status === 400);

// ---------- "with someone" tasks need a confirming partner
r = await A("POST", "/api/events", { type: "task.complete", taskId: TEACH });
check("a with-someone task can't be completed with a tap", r.body.result?.ok === false && !r.body.state.completions.some(x => x.taskId === TEACH));
check("only with someone you're connected to", (await start(A, TEACH, C.ref)).status === 403);
check("not with a brand-new account", /too new/.test((await start(A, TEACH, B.ref)).body.error || ""));
age(B.ref, 4);
check("only with-someone tasks can be sent", (await start(A, "task_micro_005", B.ref)).status === 400);
r = await start(A, TEACH, B.ref);
check("you can ask your partner to confirm", r.status === 200 && r.body.request?.to?.displayName === "Bo" && r.body.request.title === "Teach someone a money skill");
const reqId = r.body.request.id;
check("one open request per task and pair", (await start(A, TEACH, B.ref)).status === 409);
age(A.ref, 4);
check("not even the other way round", (await start(B, TEACH, A.ref)).status === 409);
check("nothing counts before they confirm", (await completions(A, TEACH)).length === 0);

r = await B("GET", "/api/referrals");
check("the partner sees the request", r.body.incoming.some(j => j.id === reqId && j.from.displayName === "Alice"));
check("the asker sees it waiting", (await A("GET", "/api/referrals")).body.outgoing.some(j => j.id === reqId));
check("someone else can't answer it", (await respond(C, reqId, true)).status === 404);
check("the asker can't confirm their own request", (await respond(A, reqId, true)).status === 404);

r = await respond(B, reqId, true);
check("confirming completes it for the partner", r.status === 200 && r.body.status === "confirmed" && r.body.result?.ok && r.body.partnerCredited === true);
const bDone = await completions(B, TEACH), aDone = await completions(A, TEACH);
check("both get the task, each tagged with the other", aDone.length === 1 && aDone[0].with === B.ref && bDone.length === 1 && bDone[0].with === A.ref);
check("a request can only be answered once", (await respond(B, reqId, true)).status === 409);
check("and it's no longer listed", !(await B("GET", "/api/referrals")).body.incoming.length);

// ---------- declining
r = await start(A, WIN, B.ref);
r = await respond(B, r.body.request.id, false);
check("declining counts for nobody", r.body.status === "declined" && !(await completions(A, WIN)).length && !(await completions(B, WIN)).length);

// ---------- partners need a profile
const E = await player("Eli", { profile: false });
await claim(E, A.ref);
age(E.ref, 5);
check("a partner without a profile can't be asked", /profile/.test((await start(A, WIN, E.ref)).body.error || ""));

done("referrals");
