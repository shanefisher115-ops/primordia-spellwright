// Runs the real affiliate control panel locally with an in-memory store and sample data, so it can be
// tried without Supabase, an offer feed or a network account. Nothing is sent anywhere.
//   npm run panel:demo     then open http://127.0.0.1:8095/admin and sign in with the token it prints
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createIntakeApp } from "../src/autonomousIntake.ts";
import { createOfferCatalog } from "../src/lib/offers.mjs";
import { createSigner, generateSigningKeyPem } from "../src/lib/provenance.mjs";
import { createMemoryStore } from "../src/lib/store.mjs";
import { recordConversion } from "../src/lib/affiliate.mjs";

const PORT = Number(process.env.PORT || 8095);
const ADMIN = "demo-admin-token-not-for-production-use";
const INTAKE = "demo-intake-token-not-for-production-use";

const dbPath = join(mkdtempSync(join(tmpdir(), "growth-demo-")), "engine.db");
const db = new DatabaseSync(dbPath);
db.exec(`CREATE TABLE offers (network TEXT, external_id TEXT, title TEXT, payout_amount REAL, currency TEXT, landing_page_url TEXT, tracking_url TEXT,
  verticals TEXT, geo_restrictions TEXT, is_active INTEGER, last_synced_at TEXT, PRIMARY KEY (network, external_id))`);
const add = db.prepare("INSERT INTO offers VALUES (?,?,?,?,?,?,?,?,?,?,?)");
add.run("maxbounty", "101", "CAM software trial", 40, "USD", "https://example.com/l", "https://example.com/c?o=101&s2={clickid}", '["software","cam"]', "[]", 1, "");
add.run("maxbounty", "102", "Tooling marketplace", 25, "USD", "https://example.com/l", "https://example.com/c?o=102", '["tools"]', '["US"]', 1, "");
add.run("impact", "hysa-7", "High-yield savings account", 60, "USD", "https://example.com/l", "https://example.com/c?o=hysa&subid={clickid}", '["saving","banking"]', "[]", 1, "");
add.run("impact", "budget-3", "Budgeting app trial", 12, "USD", "https://example.com/l", "https://example.com/c?o=budget", '["budgeting","software"]', "[]", 1, "");
db.close();

const store = createMemoryStore();
const signer = createSigner({ privateKeyPem: generateSigningKeyPem() });
const catalog = createOfferCatalog({ dbPath, allowlist: { email: ["maxbounty:101"], content: [] } });
const app = createIntakeApp({
  store, signer, catalog, intakeToken: INTAKE, unsubSecret: "demo-unsubscribe-secret-not-for-production",
  publicBaseUrl: `http://127.0.0.1:${PORT}`, postbackSecret: "demo-postback-secret-not-for-production", adminToken: ADMIN, appToken: "demo-app-token-not-for-production-use",
  log: () => {},
});

// Sample history: approvals, links handed out by email, clicks and conversions.
await store.setApproval({ network: "maxbounty", offer_external_id: "102", channel: "email", tasks: [], note: null });
await store.setApproval({ network: "impact", offer_external_id: "hysa-7", channel: "app", tasks: ["task_structural_002", "task_structural_013"], note: null });
const server = app.listen(PORT, "127.0.0.1", async () => {
  const base = `http://127.0.0.1:${PORT}`;
  for (const email of ["ada@example.com", "bo@example.com", "cy@example.com", "di@example.com"]) {
    await fetch(`${base}/api/mesh/funnel-intake`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${INTAKE}` },
      body: JSON.stringify({ email, country: "US", consent: { marketing: true, source: "demo" }, specs: { quantity: 40 } }) });
  }
  const links = store._dump().ledger;
  for (const [i, l] of links.entries()) for (let n = 0; n < (i % 3) + 1; n++) await store.recordClick(l.click_token);
  for (const [i, l] of links.slice(0, 3).entries()) {
    await recordConversion(store, { network: l.network, clickToken: l.click_token, networkRef: `DEMO-${i}`, amount: l.payout_amount, status: i === 2 ? "pending" : "approved", source: "postback" });
  }
  console.log(`Affiliate control panel demo: ${base}/admin`);
  console.log(`Sign in with: ${ADMIN}`);
  console.log("In-memory only: nothing is saved or sent. Ctrl+C to stop.");
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
