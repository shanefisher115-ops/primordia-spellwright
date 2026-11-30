// Recommended offers (server/offers.mjs) against the fake growth service in fakegrowth.mjs.
// Started by run.mjs and run-worker.mjs.  Usage: node offers.test.mjs <baseUrl> <fakeGrowthUrl>
import { makeAuthenticator } from "./softauth.mjs";
import { check, done } from "./check.mjs";

const [BASE, FAKE] = process.argv.slice(2);
function client() {
  let cookie = "";
  return async (method, p, body, headers = {}) => {
    const res = await fetch(BASE + p, { method, redirect: "manual", headers: { "content-type": "application/json", "x-mph-request": "1", ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    for (const s of res.headers.getSetCookie?.() || []) { const v = s.split(";")[0]; if (v.startsWith("mph_session=")) cookie = v.endsWith("=") ? "" : v; }
    // Read the body exactly once: an unread body left open can crash Node on exit on Windows.
    const text = await res.text();
    let data = {}; try { data = JSON.parse(text); } catch { /* html or redirect */ }
    return { status: res.status, body: data, headers: res.headers };
  };
}
const mode = m => fetch(FAKE + "/__mode", { method: "POST", body: JSON.stringify({ mode: m }) }).then(r => r.text());
const P = client(), key = makeAuthenticator("p256");
const o = await P("POST", "/api/auth/register/options", { displayName: "Offer Tester" });
await P("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: key.create(o.body.publicKey, { origin: BASE }) });

check("health says offers are on", (await P("GET", "/api/health")).body.offers?.enabled === true);
check("the offer list needs a signed-in player", (await client()("GET", "/api/offers")).status === 401);
const { offers } = (await P("GET", "/api/offers")).body;
check("approved offers come through with their tasks", offers?.some(x => x.key === "maxbounty:hysa1" && x.tasks.join() === "task_structural_002"));
check("malformed offers and offers without a disclosure are dropped", offers?.length === 2 && !offers.some(x => x.key === "bad key" || x.key === "maxbounty:nodisclosure"));

let r = await P("GET", "/go/offer?key=maxbounty:hysa1&task=task_daily_001");
check("an offer only opens from a task it's approved for", r.status === 404);
r = await P("GET", "/go/offer?key=maxbounty:hysa1&task=task_structural_002");
const loc = r.headers.get("location") || "";
check("clicking redirects to growth's tracked link", r.status === 302 && loc.startsWith(FAKE + "/go/"), loc);
check("without passing on where it came from", r.headers.get("referrer-policy") === "no-referrer");
const calls = (await (await fetch(FAKE + "/__calls")).json()).calls;
const last = calls.at(-1);
check("growth is told only the offer and the task", JSON.stringify(Object.keys(last?.body || {}).sort()) === '["offerKey","taskId"]' && last.body.taskId === "task_structural_002");
check("no cookie or player detail goes to growth", !last.headers.cookie && !JSON.stringify(last).includes("Offer Tester"));

await mode("bad-link");
check("a link from growth that isn't growth's own /go/ is refused", (await P("GET", "/go/offer?key=maxbounty:hysa1&task=task_structural_002")).status === 502);
await mode("down");
check("if growth is down, the cached offers still show", (await P("GET", "/api/offers")).body.offers?.length === 2);
await mode("ok");

// Let the connections to the fake growth server finish closing: exiting mid-close aborts Node on
// Windows (libuv "UV_HANDLE_CLOSING" assertion), which would fail the suite after every check passed.
await new Promise(r => setTimeout(r, 300));
done("offers");
