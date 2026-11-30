import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { classifyTier, createIntakeApp } from "../src/autonomousIntake.ts";
import { buildArticle, createSyndicator, lastCompleteWeek, parseSources } from "../src/blogSyndicateWorker.ts";
import { applyEmailEvent, createOrchestrator, createResendMailer, MailError, planSteps } from "../src/funnelOrchestrator.mjs";
import { createOfferCatalog, DISCLOSURE } from "../src/lib/offers.mjs";
import { canonicalize, createSigner, generateSigningKeyPem, readUnsubToken, unsubToken, verifySvix } from "../src/lib/provenance.mjs";
import { createMemoryStore } from "../src/lib/store.mjs";

const HOUR = 3600e3;
const TOKEN = "t".repeat(40), UNSUB = "u".repeat(40), WHSEC = "whsec_" + Buffer.from("webhook-secret-bytes").toString("base64");
const signer = createSigner({ privateKeyPem: generateSigningKeyPem() });
const dir = mkdtempSync(join(tmpdir(), "growth-test-"));

// A catalog shaped like moneyplughub-engine's `offers` table.
const offersDb = join(dir, "engine.db");
{
  const db = new DatabaseSync(offersDb);
  db.exec(`CREATE TABLE offers (network TEXT, external_id TEXT, title TEXT, payout_amount REAL, currency TEXT, landing_page_url TEXT, tracking_url TEXT,
    verticals TEXT, geo_restrictions TEXT, is_active INTEGER, last_synced_at TEXT, PRIMARY KEY (network, external_id))`);
  const add = db.prepare("INSERT INTO offers VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  add.run("maxbounty", "101", "CAM software trial", 40, "USD", "https://x.example/l", "https://track.example/c?o=101&s2={clickid}", '["software","cam"]', "[]", 1, "");
  add.run("maxbounty", "102", "Tooling marketplace", 25, "USD", "https://x.example/l", "https://track.example/c?o=102", '["tools"]', '["US"]', 1, "");
  add.run("maxbounty", "103", "Sweepstakes", 90, "USD", "https://x.example/l", "https://track.example/c?o=103", '["sweeps"]', "[]", 1, "");       // in the feed, never approved
  add.run("maxbounty", "104", "Retired offer", 99, "USD", "https://x.example/l", "https://track.example/c?o=104", '["cam"]', "[]", 0, "");
  db.close();
}
const catalog = () => createOfferCatalog({ dbPath: offersDb, allowlist: { email: ["maxbounty:101", "maxbounty:102", "maxbounty:104"], content: ["maxbounty:101"] } });

const mailCfg = { brand: "Manufactor", publicBaseUrl: "https://pub.example", unsubSecret: UNSUB, postalAddress: "1 Mill Lane, Springfield", sessionUrl: "https://app.example/session", batchOfferText: "", maxAttempts: 3, batchSize: 20, leaseSeconds: 300, pollMs: 1000 };
const quiet = () => {};
const lead = (over = {}) => ({ email: "Ada@Example.com", name: "Ada", country: "US", consent: { marketing: true, source: "quote form" }, specs: { process: "CNC milling", material: "6061 aluminium", quantity: 50, toleranceMm: 0.005 }, ...over });

describe("provenance", () => {
  test("a signature covers the canonical form and breaks on any change", () => {
    assert.equal(canonicalize({ b: 1, a: [2, { d: undefined, c: null }] }), '{"a":[2,{"c":null}],"b":1}');
    const env = signer.sign({ b: 1, a: 2 });
    assert.ok(signer.verify({ a: 2, b: 1 }, env), "key order does not matter");
    assert.equal(signer.verify({ a: 2, b: 2 }, env), false);
    assert.equal(signer.verify({ a: 2, b: 1 }, { ...env, sig: env.sig.slice(0, -2) + "AA" }), false);
    assert.equal(createSigner({ privateKeyPem: generateSigningKeyPem() }).verify({ a: 2, b: 1 }, env), false, "another key does not verify it");
    assert.equal(signer.publicJwk.crv, "P-256"); assert.equal(signer.publicJwk.d, undefined, "the private part is never published");
  });
  test("unsubscribe tokens only work for the lead they were made for", () => {
    const t = unsubToken(UNSUB, "lead-1");
    assert.equal(readUnsubToken(UNSUB, t), "lead-1");
    for (const bad of [t.replace("lead-1", "lead-2"), t + "x", "", null, "lead-1.", unsubToken("other-secret".repeat(4), "lead-1")]) assert.equal(readUnsubToken(UNSUB, bad), null);
  });
});

describe("intake", () => {
  let server, base, store, clock = Date.UTC(2026, 10, 15, 12);
  const post = (path, body, headers = { Authorization: `Bearer ${TOKEN}` }) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  before(async () => {
    store = createMemoryStore({ now: () => clock });
    const app = createIntakeApp({ store, signer, catalog: catalog(), intakeToken: TOKEN, unsubSecret: UNSUB, resendWebhookSecret: WHSEC, now: () => clock, log: quiet });
    await new Promise(r => { server = app.listen(0, "127.0.0.1", r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  test("needs the bearer token, and says which field is wrong", async () => {
    assert.equal((await post("/api/mesh/funnel-intake", lead(), {})).status, 401);
    assert.equal((await post("/api/mesh/funnel-intake", lead(), { Authorization: "Bearer nope" })).status, 401);
    for (const [body, field] of [[lead({ email: "not-an-email" }), "email"], [lead({ consent: { source: "x" } }), "consent.marketing"], [lead({ consent: { marketing: true } }), "consent.source"],
      [lead({ specs: { quantity: 1.5 } }), "specs.quantity"], [lead({ previewUrl: "http://insecure.example/x" }), "previewUrl"], [lead({ country: "USA" }), "country"]]) {
      const res = await post("/api/mesh/funnel-intake", body);
      assert.equal(res.status, 400); assert.equal((await res.json()).field, field);
    }
    assert.equal((await post("/api/mesh/funnel-intake", "{not json")).status, 400);
    assert.equal(store._dump().leads.length, 0, "nothing was stored");
  });

  test("a consenting lead is classified, signed, given approved links only, and queued for three emails", async () => {
    const res = await post("/api/mesh/funnel-intake", lead({ quote: { currency: "USD", total: 1200 }, junk: "dropped" }));
    assert.equal(res.status, 201);
    const out = await res.json();
    assert.deepEqual([out.tier, out.precision, out.created], ["small_batch", true, true]);
    const { leads, steps, ledger } = store._dump();
    const saved = leads[0];
    assert.ok(signer.verify(saved.profile_signature.payload, saved.profile_signature), "the stored signature verifies against the stored payload");
    assert.equal(saved.profile_signature.payload.quote.total, 1200, "the quote is inside what was signed");
    assert.ok(!JSON.stringify(saved.profile_signature.payload).toLowerCase().includes("ada@example.com"), "the signed payload carries a hash, not the address");
    assert.deepEqual(steps.map(s => [s.node, (Date.parse(s.due_at) - clock) / HOUR]), [[0, 0], [1, 24], [2, 72]]);
    assert.deepEqual(ledger.map(l => l.offer_external_id).sort(), ["101", "102"], "103 is not allowlisted and 104 is inactive");
    for (const l of ledger) { assert.match(l.click_token, /^[A-Za-z0-9_-]{22}$/); assert.ok(l.tracking_url.includes(l.click_token)); assert.ok(signer.verify(l.signature.payload, l.signature)); }
    assert.ok(!ledger.find(l => l.offer_external_id === "101").tracking_url.includes("{clickid}"), "the network's click-id macro is filled in");
    assert.equal(new Set(ledger.map(l => l.click_token)).size, ledger.length);
  });

  test("the same address again changes nothing", async () => {
    const res = await post("/api/mesh/funnel-intake", lead({ email: "ADA@example.com", specs: { quantity: 99999 } }));
    assert.equal(res.status, 200); assert.equal((await res.json()).created, false);
    const { leads, steps, ledger } = store._dump();
    assert.deepEqual([leads.length, steps.length, ledger.length], [1, 3, 2]);
  });

  test("without marketing consent: the receipt only, and no affiliate links", async () => {
    const res = await post("/api/mesh/funnel-intake", lead({ email: "bo@example.com", consent: { marketing: false, source: "quote form" } }));
    const out = await res.json();
    assert.deepEqual(out.funnel.map(f => f.node), [0]); assert.deepEqual(out.affiliateLinks, []);
  });

  test("a geo-limited offer is not sent to someone outside it, or of unknown country", async () => {
    await post("/api/mesh/funnel-intake", lead({ email: "cy@example.com", country: undefined }));
    const mine = store._dump().ledger.filter(l => l.lead_id === store._dump().leads.find(x => x.email === "cy@example.com").id);
    assert.deepEqual(mine.map(l => l.offer_external_id), ["101"]);
  });

  test("opening the unsubscribe link does nothing; pressing the button stops the queue", async () => {
    const id = store._dump().leads[0].id, link = `${base}/unsubscribe?t=${unsubToken(UNSUB, id)}`;
    assert.equal((await fetch(link)).status, 200);
    assert.equal(store._dump().leads[0].unsubscribed_at, null, "a GET (mail scanners do these) never unsubscribes");
    assert.equal((await fetch(`${base}/unsubscribe?t=${id}.forged`, { method: "POST" })).status, 400);
    assert.equal((await fetch(link, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" })).status, 200);
    assert.equal(store._dump().leads[0].suppressed_reason, "unsubscribe");
    assert.ok(store._dump().steps.filter(s => s.lead_id === id).every(s => s.status === "cancelled"));
  });

  test("a bounce webhook is believed only with a valid signature, and only once", async () => {
    const body = JSON.stringify({ type: "email.bounced", data: { email_id: "m1", to: ["bo@example.com"], bounce: { type: "Permanent" } } });
    const ts = String(Math.floor(clock / 1000)), sig = "v1," + createHmac("sha256", Buffer.from(WHSEC.slice(6), "base64")).update(`evt_1.${ts}.${body}`).digest("base64");
    const hook = headers => fetch(`${base}/webhooks/resend`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
    assert.equal((await hook({ "svix-id": "evt_1", "svix-timestamp": ts, "svix-signature": "v1,AAAA" })).status, 401);
    assert.equal((await hook({ "svix-id": "evt_1", "svix-timestamp": String(Number(ts) - 3600), "svix-signature": sig })).status, 401, "old deliveries are refused");
    const bo = () => store._dump().leads.find(l => l.email === "bo@example.com");
    assert.equal(bo().unsubscribed_at, null);
    assert.equal((await hook({ "svix-id": "evt_1", "svix-timestamp": ts, "svix-signature": sig })).status, 200);
    assert.equal(bo().suppressed_reason, "bounce");
    assert.equal((await hook({ "svix-id": "evt_1", "svix-timestamp": ts, "svix-signature": sig })).status, 200);
    assert.equal(store._dump().events.length, 1, "a redelivered webhook is logged once");
    assert.equal(verifySvix({ secret: WHSEC, id: "evt_1", timestamp: ts, signature: sig, body: body + " ", now: clock }), false);
  });

  test("tiers", () => {
    assert.equal(classifyTier({}).tier, "prototype");
    assert.deepEqual([classifyTier({ quantity: 500 }).tier, classifyTier({ quantity: 10_000 }).tier], ["production", "enterprise"]);
    assert.equal(classifyTier({ axes: 5 }).precision, true); assert.equal(classifyTier({ toleranceMm: 0.05 }).precision, false);
  });
});

describe("funnel orchestrator", () => {
  let clock, store, sent, fail;
  const mailer = { async send(m) { if (fail) throw fail; sent.push(m); return { id: `msg_${sent.length}` }; } };
  const orch = () => createOrchestrator({ store, mailer, cfg: mailCfg, now: () => clock, random: () => 0, log: quiet });
  async function seed({ marketing = true } = {}) {
    clock = Date.UTC(2026, 10, 15); sent = []; fail = null; store = createMemoryStore({ now: () => clock });
    const { lead: l } = await store.upsertLead({ id: "lead-1", email: "ada@example.com", email_norm: "ada@example.com", name: "Ada", tier: "small_batch", precision_work: false, consent_marketing: marketing, consent_source: "quote form",
      preview_url: "https://cdn.example/p.png", profile_digest: "d".repeat(64), profile_signature: { kid: "k1", digest: "d".repeat(64) } });
    if (marketing) await store.addLedger([0, 1, 2].map(n => ({ lead_id: l.id, channel: "email", funnel_node: n, offer_title: `Offer ${n}`, tracking_url: `https://track.example/c?n=${n}`, click_token: `tok${n}` })));
    await store.addFunnelSteps(planSteps(l, clock));
  }

  test("emails go out on schedule, each with its own link, the disclosure, an address and one-click unsubscribe", async () => {
    await seed();
    assert.deepEqual(await orch().tick(), { claimed: 1, sent: 1, retried: 0, dead: 0, cancelled: 0, errors: 0 });
    assert.equal((await orch().tick()).claimed, 0, "nothing more until tomorrow");
    clock += 24 * HOUR; await orch().tick();
    clock += 47 * HOUR; assert.equal((await orch().tick()).claimed, 0);
    clock += HOUR; await orch().tick();
    assert.equal(sent.length, 3);
    sent.forEach((m, n) => {
      assert.equal(m.to, "ada@example.com"); assert.equal(m.idempotencyKey.startsWith("funnel-"), true);
      assert.ok(m.text.includes(`https://pub.example/go/tok${n}`) && !m.text.includes(`/go/tok${(n + 1) % 3}`), "each email links its own token through /go/");
      assert.ok(!m.text.includes("track.example"), "the network's URL is only reached through /go/, so the click is counted");
      assert.ok(m.text.includes(DISCLOSURE) && m.html.includes("Paid referral link"));
      assert.ok(m.text.includes("1 Mill Lane, Springfield") && m.text.includes("https://pub.example/unsubscribe?t="));
      assert.equal(m.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
      assert.equal(readUnsubToken(UNSUB, decodeURIComponent(m.headers["List-Unsubscribe"].slice(1, -1).split("t=")[1])), "lead-1");
    });
    assert.ok(sent[0].text.includes("d".repeat(64)) && sent[0].text.includes("https://cdn.example/p.png"), "email 1 is the receipt and the preview");
    assert.ok(!sent[2].text.toLowerCase().includes("batch pricing"), "no pricing section when no real offer is configured");
    assert.ok(store._dump().ledger.every(l => l.status === "sent") && store._dump().steps.every(s => s.status === "sent" && s.provider_message_id));
  });

  test("no marketing consent: one email, with no affiliate link or disclosure in it", async () => {
    await seed({ marketing: false });
    clock += 100 * HOUR; await orch().tick();
    assert.equal(sent.length, 1); assert.ok(!sent[0].text.includes("/go/") && !sent[0].text.includes(DISCLOSURE));
  });

  test("a temporary failure is retried later and later, then given up on", async () => {
    await seed({ marketing: false }); fail = new MailError("HTTP 503 from api.resend.com", { retryable: true, status: 503 });
    const waits = [];
    for (let i = 1; i <= 3; i++) {
      const before = clock, t = await orch().tick();
      const step = store._dump().steps[0];
      if (i < 3) { assert.equal(t.retried, 1); assert.equal(step.status, "pending"); waits.push(Date.parse(step.due_at) - before); clock = Date.parse(step.due_at); }
      else { assert.equal(t.dead, 1); assert.equal(step.status, "dead"); assert.match(step.last_error, /503/); }
    }
    assert.deepEqual(waits, [30e3, 60e3], "the wait doubles (at its jitter floor here)");
    assert.equal((await orch().tick()).claimed, 0, "a dead step is never picked up again");
  });

  test("a permanent rejection is not retried; a suppressed lead is not mailed", async () => {
    await seed({ marketing: false }); fail = new MailError("Resend rejected the email (HTTP 422)", { retryable: false, status: 422 });
    assert.equal((await orch().tick()).dead, 1);
    await seed(); await applyEmailEvent(store, { provider: "resend", eventId: "e1", type: "email.complained", to: "ADA@example.com" });
    clock += 100 * HOUR; assert.equal((await orch().tick()).claimed, 0); assert.equal(sent.length, 0);
    await seed(); await applyEmailEvent(store, { provider: "resend", eventId: "e2", type: "email.bounced", to: "ada@example.com", detail: { bounce: { type: "Transient" } } });
    assert.equal(store._dump().leads[0].unsubscribed_at, null, "a soft bounce does not suppress");
  });

  test("a worker that dies mid-send loses its lease and the step is taken again", async () => {
    await seed({ marketing: false });
    assert.equal((await store.claimDueSteps(10, 300)).length, 1); assert.equal((await store.claimDueSteps(10, 300)).length, 0);
    clock += 301e3; assert.equal((await orch().tick()).sent, 1);
  });

  test("the Resend client backs off on 5xx/429, stops on 4xx, and sends an idempotency key", async () => {
    const calls = [], sleeps = [], replies = [new Response("", { status: 500 }), new Response("", { status: 429, headers: { "retry-after": "2" } }), Response.json({ id: "abc" })];
    const m = createResendMailer({ apiKey: "re_test", from: "a@b.example", fetchImpl: async (u, init) => { calls.push(init); return replies.shift(); }, sleep: async ms => { sleeps.push(ms); } });
    assert.deepEqual(await m.send({ to: "x@y.example", subject: "s", html: "h", text: "t", headers: {}, idempotencyKey: "funnel-1" }), { id: "abc" });
    assert.equal(calls.length, 3); assert.equal(calls[0].headers["Idempotency-Key"], "funnel-1"); assert.equal(sleeps[1], 2000, "Retry-After is honoured");
    const bad = createResendMailer({ apiKey: "re_test", from: "a@b.example", fetchImpl: async () => Response.json({ message: "Invalid `to` field" }, { status: 422 }), sleep: async () => {} });
    await assert.rejects(bad.send({ to: "x", subject: "s", html: "h", text: "t", headers: {}, idempotencyKey: "k" }), e => e instanceof MailError && e.retryable === false && /Invalid `to`/.test(e.message));
    const down = createResendMailer({ apiKey: "re_test", from: "a@b.example", fetchImpl: async () => { throw new TypeError("fetch failed"); }, sleep: async () => {}, retries: 2 });
    await assert.rejects(down.send({ to: "x", subject: "s", html: "h", text: "t", headers: {}, idempotencyKey: "k" }), e => e instanceof MailError && e.retryable === true);
  });
});

describe("blog syndication", () => {
  const NOW = Date.UTC(2026, 10, 18, 9);                       // Wed 18 Nov 2026 -> last complete week is Mon 9 - Mon 16 Nov
  const telemetry = join(dir, "runs.sqlite"), outDir = join(dir, "out");
  const sources = parseSources(JSON.stringify([
    { id: "runs", label: "Manufacturing runs", dbPath: telemetry, sql: "SELECT 'Runs completed' AS metric, COUNT(*) AS value, 'runs' AS unit FROM runs WHERE at >= :since AND at < :until UNION ALL SELECT 'Mean cycle time', AVG(secs), 's' FROM runs WHERE at >= :since AND at < :until" },
    { id: "missing", label: "Not there", dbPath: join(dir, "nope.sqlite"), sql: "SELECT 1" },
  ]));
  before(() => {
    const db = new DatabaseSync(telemetry); db.exec("CREATE TABLE runs (at TEXT, secs REAL)");
    const add = db.prepare("INSERT INTO runs VALUES (?,?)");
    for (const [d, s] of [["2026-11-03", 100], ["2026-11-04", 100], ["2026-11-09", 60], ["2026-11-10", 60], ["2026-11-12", 60], ["2026-11-16", 999]]) add.run(`${d}T10:00:00.000Z`, s);
    db.close();
  });
  const cfg = over => ({ brand: "Manufactor", siteUrl: "https://site.example", publicBaseUrl: "https://pub.example", sources, tags: ["CNC", "manufacturing", "engineering", "devlog", "extra"], autopublish: false, maxRecommendations: 2, maxAttempts: 2, outDir, devtoApiKey: "dev_key", ...over });
  const worker = (store, fetchImpl, over) => createSyndicator({ store, catalog: catalog(), signer, cfg: cfg(over), fetchImpl, sleep: async () => {}, now: () => NOW, log: quiet });

  test("the window is the last complete Monday-to-Monday week", () => {
    const w = lastCompleteWeek(NOW);
    assert.deepEqual([w.start.toISOString(), w.end.toISOString(), w.slug], ["2026-11-09T00:00:00.000Z", "2026-11-16T00:00:00.000Z", "engineering-log-2026-w46"]);
    assert.equal(lastCompleteWeek(Date.UTC(2027, 0, 6)).slug, "engineering-log-2026-w53", "a week belongs to the year of its Thursday");
  });

  test("the article is the numbers, drafts by default, canonical at home, and reruns do not post twice", async () => {
    const store = createMemoryStore({ now: () => NOW }), calls = [];
    const devto = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return Response.json({ id: 77, url: "https://dev.to/x/77" }, { status: 201 }); };
    const out = await worker(store, devto).runOnce();
    assert.deepEqual(out, { slug: "engineering-log-2026-w46", outcome: "ok", results: { sovereign: "draft", devto: "draft" } });
    const a = calls[0].body.article;
    assert.equal(calls[0].url, "https://dev.to/api/articles"); assert.equal(calls[0].init.headers["api-key"], "dev_key");
    assert.deepEqual([a.published, a.canonical_url, a.tags], [false, "https://site.example/blog/engineering-log-2026-w46", ["cnc", "manufacturing", "engineering", "devlog"]]);
    assert.ok(a.body_markdown.includes("| Runs completed | 3 runs | 2 | +50% |") && a.body_markdown.includes("| Mean cycle time | 60 s | 100 | -40% |"), a.body_markdown);
    assert.ok(!a.body_markdown.includes("999"), "runs outside the window are not counted");
    const token = store._dump().ledger[0].click_token;
    assert.ok(a.body_markdown.startsWith("> This post contains paid referral links") && a.body_markdown.includes(`[CAM software trial](https://pub.example/go/${token})`), "disclosure comes first; the link goes through /go/");
    const file = readFileSync(join(outDir, "engineering-log-2026-w46.md"), "utf8");
    assert.ok(file.startsWith("---\ntitle: ") && file.includes("canonical_url: https://site.example/blog/engineering-log-2026-w46") && file.endsWith(a.body_markdown));
    const links = store._dump().ledger; assert.equal(links.length, 1, "only the offer approved for content traffic"); assert.equal(links[0].post_slug, out.slug);

    await worker(store, devto).runOnce();
    assert.equal(calls.length, 1, "already syndicated: not posted again"); assert.equal(store._dump().ledger.length, 1); assert.equal(store._dump().posts.length, 2);
  });

  test("a platform failure is recorded, retried on the next run with the same text, then abandoned", async () => {
    const store = createMemoryStore({ now: () => NOW }); let ok = false; const bodies = [];
    const devto = async (_u, init) => { bodies.push(JSON.parse(init.body).article.body_markdown); return ok ? Response.json({ id: 5 }, { status: 201 }) : new Response("bad key", { status: 401 }); };
    assert.equal((await worker(store, devto).runOnce()).results.devto, "failed");
    assert.match(store._dump().posts.find(p => p.platform === "devto").last_error, /HTTP 401: bad key/);
    ok = true; assert.equal((await worker(store, devto).runOnce()).results.devto, "draft");
    assert.equal(bodies[0], bodies[1]); assert.equal(store._dump().posts.find(p => p.platform === "devto").external_id, "5");

    const s2 = createMemoryStore({ now: () => NOW }), never = async () => new Response("", { status: 401 });
    await worker(s2, never).runOnce(); await worker(s2, never).runOnce();
    assert.equal((await worker(s2, never).runOnce()).results.devto, "gave_up");
  });

  test("Medium gets the canonical URL too; autopublish publishes", async () => {
    const store = createMemoryStore({ now: () => NOW }), seen = [];
    const f = async (url, init) => { seen.push({ url, body: init.body && JSON.parse(init.body) }); return url.endsWith("/v1/me") ? Response.json({ data: { id: "u1" } }) : Response.json({ data: { id: "p1", url: "https://medium.com/p/p1" } }, { status: 201 }); };
    const out = await worker(store, f, { devtoApiKey: undefined, mediumToken: "tok", autopublish: true, maxRecommendations: 0 }).runOnce();
    assert.deepEqual(out.results, { sovereign: "published", medium: "published" });
    const p = seen.find(s => s.url === "https://api.medium.com/v1/users/u1/posts").body;
    assert.deepEqual([p.publishStatus, p.canonicalUrl, p.contentFormat], ["public", "https://site.example/blog/engineering-log-2026-w46", "markdown"]);
    assert.ok(!p.content.includes("referral"), "no links, so no disclosure line");
  });

  test("a week with no telemetry produces no article", async () => {
    const store = createMemoryStore(), posted = [];
    const w = createSyndicator({ store, catalog: catalog(), signer, cfg: cfg(), fetchImpl: async () => { posted.push(1); return Response.json({ id: 1 }); }, now: () => Date.UTC(2027, 5, 2), log: quiet });
    assert.deepEqual(await w.runOnce(), { slug: "engineering-log-2027-w21", outcome: "no_telemetry" });
    assert.deepEqual([posted.length, store._dump().posts.length, store._dump().ledger.length], [0, 0, 0]);
  });

  test("source files are validated", () => {
    for (const bad of ["{}", "[]", '[{"id":"a","label":"A","dbPath":"x","sql":"DELETE FROM runs"}]', '[{"id":"a","label":"A","dbPath":"x","sql":"SELECT 1; DROP TABLE runs"}]', '[{"id":"A b","label":"A","dbPath":"x","sql":"SELECT 1"}]']) assert.throws(() => parseSources(bad));
    assert.ok(buildArticle({ window: lastCompleteWeek(NOW), sections: [{ id: "a", label: "A", rows: [{ metric: "m", unit: "", value: 1, previous: null }] }], recommendations: [], cfg: cfg() }).body.includes("| m | 1 | — | — |"));
  });
});

describe("affiliate control panel", () => {
  const ADMIN = "a".repeat(40), POSTBACK = "p".repeat(40), APP = "m".repeat(40);
  let server, base, store, clock = Date.UTC(2026, 10, 20, 12), jar = "";
  const go = path => fetch(base + path, { redirect: "manual" });
  const admin = (method, path, body, headers = {}) => fetch(base + path, {
    method, redirect: "manual", headers: { "content-type": "application/json", "x-growth-admin": "1", ...(jar ? { cookie: jar } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined,
  });
  const intake = body => fetch(base + "/api/mesh/funnel-intake", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
  const appCall = (method, path, body, token = APP) => fetch(base + path, { method, headers: { "content-type": "application/json", Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  before(async () => {
    store = createMemoryStore({ now: () => clock });
    const app = createIntakeApp({ store, signer, catalog: catalog(), intakeToken: TOKEN, unsubSecret: UNSUB, publicBaseUrl: "https://pub.example", postbackSecret: POSTBACK, adminToken: ADMIN, appToken: APP, now: () => clock, log: quiet });
    await new Promise(r => { server = app.listen(0, "127.0.0.1", r); });
    base = `http://127.0.0.1:${server.address().port}`;
    await intake(lead({ email: "bo@example.com" }));
  });
  after(() => server.close());
  const link = id => store._dump().ledger.find(l => l.offer_external_id === id);

  test("/go/ counts the click and forwards to the network, nothing else", async () => {
    const l = link("101");
    const res = await go(`/go/${l.click_token}`);
    assert.equal(res.status, 302); assert.equal(res.headers.get("location"), l.tracking_url);
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    await go(`/go/${l.click_token}`);
    assert.equal(link("101").click_count, 2); assert.ok(link("101").first_clicked_at);
    assert.equal((await go("/go/" + "x".repeat(22))).status, 404, "unknown token");
    assert.equal((await go("/go/not-a-token")).status, 404);
  });

  test("postbacks need the secret, match our click, and count once", async () => {
    const tok = link("101").click_token, pb = q => fetch(`${base}/postback/maxbounty?${new URLSearchParams(q)}`);
    assert.equal((await pb({ token: "wrong", click: tok, ref: "T1", amount: "40" })).status, 401);
    assert.equal((await pb({ token: POSTBACK, click: "y".repeat(22), ref: "T1" })).status, 404, "a click we never issued");
    assert.equal((await fetch(`${base}/postback/impact?${new URLSearchParams({ token: POSTBACK, click: tok, ref: "T1" })}`)).status, 400, "another network's click");
    assert.equal((await pb({ token: POSTBACK, click: tok, ref: "T1", status: "maybe" })).status, 400);
    let out = await (await pb({ token: POSTBACK, click: tok, ref: "T1", amount: "40", status: "pending" })).json();
    assert.deepEqual([out.created, out.changed], [true, true]);
    out = await (await pb({ token: POSTBACK, click: tok, ref: "T1", amount: "40", status: "pending" })).json();
    assert.deepEqual([out.created, out.changed], [false, false], "the same report again changes nothing");
    const form = await fetch(`${base}/postback/maxbounty`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: POSTBACK, click: tok, ref: "T1", amount: "40", status: "approved" }) });
    assert.equal((await form.json()).changed, true, "pending -> approved, by POST");
    assert.equal(store._dump().conversions.length, 1); assert.equal(store._dump().conversions[0].status, "approved");
    assert.equal(link("101").status, "converted");
  });

  test("the panel is invisible through the public proxy and needs the admin token", async () => {
    assert.equal((await admin("GET", "/admin", null, { "x-forwarded-for": "203.0.113.9" })).status, 404);
    assert.equal((await admin("GET", "/api/admin/overview", null, { "x-forwarded-for": "203.0.113.9" })).status, 404);
    let res = await admin("GET", "/admin");
    assert.equal(res.status, 200); assert.match(await res.text(), /Admin token/);
    assert.equal((await admin("GET", "/api/admin/overview")).status, 401);
    const login = token => fetch(`${base}/admin/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }) });
    assert.equal((await login("nope")).status, 401);
    res = await login(ADMIN);
    assert.equal(res.status, 303);
    const cookie = res.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/);
    jar = cookie.split(";")[0];
    res = await admin("GET", "/admin");
    const nonce = /nonce-([^']+)'/.exec(res.headers.get("content-security-policy"))?.[1];
    assert.ok(nonce && (await res.text()).includes(`nonce="${nonce}"`), "the panel's script runs under a per-response nonce");
    const forged = jar.replace(/\.[^.]+$/, ".forged");
    assert.equal((await admin("GET", "/api/admin/overview", null, { cookie: forged })).status, 401);
  });

  test("approvals in the panel decide what the funnel sends", async () => {
    assert.equal((await admin("POST", "/api/admin/approvals", { network: "maxbounty", externalId: "103", channel: "email", approved: true }, { "x-growth-admin": "" })).status, 403, "needs the CSRF header");
    assert.equal((await admin("POST", "/api/admin/approvals", { network: "maxbounty", externalId: "103", channel: "email", approved: true }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await admin("POST", "/api/admin/approvals", { network: "maxbounty", externalId: "999", channel: "email", approved: true })).status, 400, "not in the catalog");
    assert.equal((await admin("POST", "/api/admin/approvals", { network: "maxbounty", externalId: "103", channel: "fax", approved: true })).status, 400);
    assert.equal((await admin("POST", "/api/admin/approvals", { network: "maxbounty", externalId: "103", channel: "email", approved: true })).status, 200);
    await intake(lead({ email: "cy@example.com" }));
    assert.ok(store._dump().ledger.some(l => l.offer_external_id === "103"), "an offer approved in the panel is now sent");
    await admin("POST", "/api/admin/approvals", { network: "maxbounty", externalId: "103", channel: "email", approved: false });
    const before = store._dump().ledger.filter(l => l.offer_external_id === "103").length;
    await intake(lead({ email: "di@example.com" }));
    assert.equal(store._dump().ledger.filter(l => l.offer_external_id === "103").length, before, "and not after it's unticked");
  });

  test("CSV import records conversions once and reports bad lines", async () => {
    const tok = link("102").click_token;
    const csv = `click,amount,status,ref\n${tok},25,approved,R9\n${tok},25,approved,R9\n,1,approved,R10\n${"z".repeat(22)},5,approved,R11\n${tok},abc,approved,R12`;
    const out = await (await admin("POST", "/api/admin/conversions/import", { csv, network: "maxbounty" })).json();
    assert.deepEqual([out.recorded, out.unchanged, out.errors.map(e => e.line)], [1, 1, [4, 5, 6]]);
  });

  test("the overview adds it all up", async () => {
    await go(`/go/${link("102").click_token}`);
    const o = await (await admin("GET", "/api/admin/overview?days=30")).json();
    const s101 = o.offers.find(x => x.key === "maxbounty:101");
    assert.deepEqual([s101.stats.clicks, s101.stats.approved, s101.stats.revenue], [2, 1, 40]);
    assert.equal(s101.approvals.email.envAllowlisted, true);
    assert.deepEqual([o.totals.approved, o.totals.revenue], [2, 65]);
    assert.equal(o.totals.epc, Math.round((65 / o.totals.clicks) * 100) / 100);
    assert.ok(o.postbackTemplate.startsWith("https://pub.example/postback/<network>?token=<POSTBACK_SECRET>"), "the secret itself is never shown");
    assert.ok(!JSON.stringify(o).includes(POSTBACK) && !JSON.stringify(o).includes(ADMIN));
  });

  test("the app gets approved offers per task, and a fresh tracked link per click", async () => {
    assert.equal((await appCall("GET", "/api/app/offers", null, "wrong")).status, 401);
    assert.equal((await admin("POST", "/api/admin/approvals", { network: "maxbounty", externalId: "101", channel: "app", approved: true, tasks: "task_structural_002, nonsense" })).status, 400);
    await admin("POST", "/api/admin/approvals", { network: "maxbounty", externalId: "101", channel: "app", approved: true, tasks: "task_structural_002, task_monthly_027" });
    await admin("POST", "/api/admin/approvals", { network: "maxbounty", externalId: "102", channel: "app", approved: true, tasks: "task_structural_002" });
    const { offers } = await (await appCall("GET", "/api/app/offers")).json();
    assert.deepEqual(offers.map(o => [o.key, o.tasks]), [["maxbounty:101", ["task_structural_002", "task_monthly_027"]]], "102 is US-only, and the app doesn't know where players are");
    assert.ok(offers[0].disclosure && !("trackingUrl" in offers[0]) && !JSON.stringify(offers).includes("track.example"), "the network URL stays on this server");
    assert.equal((await appCall("POST", "/api/app/link", { offerKey: "maxbounty:101", taskId: "task_daily_001" })).status, 404, "not approved for that task");
    const res = await appCall("POST", "/api/app/link", { offerKey: "maxbounty:101", taskId: "task_structural_002" });
    assert.equal(res.status, 201);
    const { url } = await res.json();
    const row = store._dump().ledger.at(-1);
    assert.equal(url, `https://pub.example/go/${row.click_token}`);
    assert.deepEqual([row.channel, row.app_task, row.lead_id], ["app", "task_structural_002", null]);
    assert.ok(signer.verify(row.signature.payload, row.signature) && row.signature.payload.appTask === "task_structural_002");
  });
});
