// Sigil Forge end-to-end on a production-mode server: forging over a passkey session, real Ed25519
// seals, the public verify endpoint, and tamper attempts. Started by run.mjs.
// Usage: node forge.server.test.mjs <baseUrl>
import { makeAuthenticator } from "./softauth.mjs";
import { check, done } from "./check.mjs";

const [BASE] = process.argv.slice(2);

function client() {
  let cookie = "";
  return async (method, p, body, headers = {}) => {
    const res = await fetch(BASE + p, { method, headers: { "content-type": "application/json", "x-mph-request": "1", ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    for (const s of res.headers.getSetCookie?.() || []) { const v = s.split(";")[0]; if (v.startsWith("mph_session=")) cookie = v.endsWith("=") ? "" : v; }
    let data = {}; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: data };
  };
}

const draft = {
  name: "Ledger of Small Tides", family: "flow",
  intent: { statement: "Put $25 aside every Friday before the weekend.", linkedGoal: { kind: "savings", targetAmount: 1300, targetDate: "2027-09-01" } },
  glyph: { baseShape: "star", primaryMotif: "tide", secondaryMotifs: ["channel"], strokes: 10, symmetry: "radial-4", palette: ["#23869F"] },
  realmTuning: { heart: 50, tensionShape: "staircase", volatility: 0.25, noise: 0.2, surrealism: 0.35, inversion: 0.1, contrast: 0.6 },
  lore: "",
};

const A = client(), key = makeAuthenticator("p256");
const o = await A("POST", "/api/auth/register/options", { displayName: "Forger" });
await A("POST", "/api/auth/register/verify", { challengeId: o.body.challengeId, credential: key.create(o.body.publicKey, { origin: BASE }) });
const ev = body => A("POST", "/api/events", body);
await ev({ type: "profile.create", name: "Forger", classId: "navigator" });

let r = await ev({ type: "sigil.forge", draft });
check("forging is refused below level 5", r.status === 200 && r.body.result.ok === false && /level 5/.test(r.body.result.reason));
check("a missing draft is a bad request", (await ev({ type: "sigil.forge", draft: "x" })).status === 400);

// Level up with real, distinct tasks (no time travel on a production server). Note tasks are left out: they need a written note.
const tasks = ["task_weekly_018", "task_weekly_019", "task_weekly_003", "task_weekly_005", "task_weekly_006", "task_weekly_007", "task_weekly_008", "task_weekly_009",
  "task_weekly_010", "task_weekly_011", "task_weekly_012", "task_weekly_013", "task_weekly_014", "task_weekly_015", "task_weekly_016", "task_weekly_017"];
for (const t of tasks) await ev({ type: "task.complete", taskId: t });

r = await ev({ type: "sigil.forge", draft: { ...draft, rarity: "primordial", id: "usig_injected_00000000", ownerRef: "uh_ffffffffffffffff" } });
check("forging works once the player reaches level 5", r.body.result?.ok === true, JSON.stringify(r.body.result).slice(0, 200));
const id = r.body.result.id;
const sigil = r.body.state.forged[id];
check("server ignores injected rarity, id and owner", r.body.result.rarity === "common" && id !== "usig_injected_00000000" && sigil.ownerRef !== "uh_ffffffffffffffff" && /^uh_[0-9a-f]{16}$/.test(sigil.ownerRef));
check("forged sigil is sealed with the server's key", sigil.cryptographicSeal.keyId === (await A("GET", "/api/health")).body.keyId && !sigil.cryptographicSeal.signature.startsWith("PLACEHOLDER"));
check("forged sigil is owned and a charge is spent", Boolean(r.body.state.sigils[id]) && r.body.state.forge.spent === 1);

const anyone = client();
let v = await anyone("POST", "/api/sigils/verify", { sigil });
check("anyone can verify the forged sigil, signature included", v.status === 200 && v.body.intact === true && v.body.checks.signature === true, JSON.stringify(v.body.checks));
v = await anyone("POST", "/api/sigils/verify", { sigil: { ...sigil, rarity: "mythic" } });
check("raising its rarity breaks the seal", v.body.intact === false && v.body.checks.digest === false && v.body.checks.signature === false);
v = await anyone("POST", "/api/sigils/verify", { sigil: { ...sigil, ownerRef: "uh_ffffffffffffffff" } });
check("changing its owner breaks the seal", v.body.intact === false);
v = await anyone("POST", "/api/sigils/verify", { sigil: { ...sigil, cryptographicSeal: { ...sigil.cryptographicSeal, signature: sigil.cryptographicSeal.signature.slice(0, -4) + "AAAA" } } });
check("an altered signature fails", v.body.checks.signature === false && v.body.intact === false);
const lib = (await (await fetch(BASE + "/content/data/sigils.json")).json())[0];
v = await anyone("POST", "/api/sigils/verify", { sigil: lib });
check("library sigils still report their signature as unsigned", v.body.checks.signature === "unsigned" && v.body.checks.digest === true);

r = await ev({ type: "sigil.verify", sigilId: id });
check("in-app seal check passes for the forged sigil", r.body.result?.result?.intact === true && r.body.result.result.checks.signature === true);
check("forged sigil can be invoked", (await ev({ type: "sigil.invoke", sigilId: id })).body.result.ok === true);
check("a second forge without a charge is refused", /no forge charges/.test((await ev({ type: "sigil.forge", draft: { ...draft, name: "Second Tide" } })).body.result.reason));
check("forging needs a signed-in user", (await client()("POST", "/api/events", { type: "sigil.forge", draft })).status === 401);

done("forge-server");
