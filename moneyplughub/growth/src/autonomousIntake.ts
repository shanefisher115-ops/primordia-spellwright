// Lead intake for the mesh:  POST /api/mesh/funnel-intake
//
// Takes a lead from a trusted caller on the tailnet (Manufactor's backend, the web frontend's server),
// classifies the manufacturing tier, signs the profile with ECDSA P-256, records it in Supabase,
// issues affiliate links for the emails that lead agreed to receive, and queues the funnel.
//
// Also serves the three things that must be reachable from outside the tailnet:
//   GET|POST /unsubscribe?t=…        one-click unsubscribe (RFC 8058) and a confirmation page
//   POST     /webhooks/resend        bounce / complaint events, signature-checked
//   GET      /.well-known/alpp-key.json   the public key that verifies receipts
//
// Run:  node src/autonomousIntake.ts      (Node >= 23.6 runs TypeScript directly)
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import express from "express";
import type { Express, NextFunction, Request, Response } from "express";
import { applyEmailEvent, planSteps } from "./funnelOrchestrator.mjs";
import { httpsUrl, int, isHttps, list, need, opt } from "./lib/config.mjs";
import { createOfferCatalog, DISCLOSURE, intentKeywords, ledgerRow } from "./lib/offers.mjs";
import { approvedKeys, CHANNELS, CLICK_TOKEN, ConversionError, goUrl, offerStats, parseConversionCsv, recordConversion } from "./lib/affiliate.mjs";
import { loginPage, panelPage } from "./lib/adminPage.mjs";
import { loadSigner, readUnsubToken, verifySvix } from "./lib/provenance.mjs";
import { createSupabaseStore } from "./lib/store.mjs";

export type Tier = "prototype" | "small_batch" | "production" | "enterprise";

export interface Signer {
  kid: string;
  publicJwk: Record<string, unknown>;
  sign(payload: unknown): { alg: string; kid: string; digest: string; sig: string };
  verify(payload: unknown, envelope: unknown): boolean;
}
type Store = ReturnType<typeof createSupabaseStore>;
type Catalog = Pick<ReturnType<typeof createOfferCatalog>, "select" | "issue"> & Partial<Pick<ReturnType<typeof createOfferCatalog>, "all" | "envAllowlist">>;

export interface IntakeDeps {
  store: Store;
  signer: Signer;
  catalog: Catalog;
  intakeToken: string;
  unsubSecret: string;
  resendWebhookSecret?: string;
  brand?: string;
  /** Public address of this server: /go/ links, the postback URL and app links are built from it. */
  publicBaseUrl?: string;
  /** Networks call /postback/:network?token=… with this. Unset: postbacks are refused. */
  postbackSecret?: string;
  /** Signs in to the control panel at /admin. Unset: the panel is off. */
  adminToken?: string;
  /** MoneyPlugHub's server uses this for /api/app/*. Unset: app offers are off. */
  appToken?: string;
  now?: () => number;
  log?: (line: string) => void;
}

export interface Specs { process?: string; material?: string; quantity?: number; toleranceMm?: number; axes?: number; boundingBoxMm?: [number, number, number] }
export interface CadSummary { faces?: number; edges?: number; solids?: number; volumeMm3?: number; surfaceAreaMm2?: number }
export interface XrTelemetry { sessionSeconds?: number; interactions?: number; device?: string }

class BadRequest extends Error {
  field: string;
  constructor(field: string, message: string) { super(message); this.field = field; }
}

// ── validation: every field is checked and bounded; unknown fields are dropped, not stored ──────────
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function text(src: Record<string, unknown>, key: string, field: string, max: number): string | undefined {
  const v = src[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new BadRequest(field, `${field} must be text`);
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (s.length > max) throw new BadRequest(field, `${field} must be ${max} characters or fewer`);
  return s || undefined;
}
function num(src: Record<string, unknown>, key: string, field: string, min: number, max: number, whole = false): number | undefined {
  const v = src[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || (whole && !Number.isInteger(v))) {
    throw new BadRequest(field, `${field} must be a ${whole ? "whole " : ""}number between ${min} and ${max}`);
  }
  return v;
}
const section = (body: Record<string, unknown>, key: string): Record<string, unknown> => {
  const v = body[key];
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new BadRequest(key, `${key} must be an object`);
  return v;
};
const compact = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const EMAIL = /^[^\s@<>(),;:"\\]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export function parseIntake(body: unknown, nowMs: number) {
  if (!isObj(body)) throw new BadRequest("body", "The request body must be a JSON object");
  const email = text(body, "email", "email", 254);
  if (!email || !EMAIL.test(email)) throw new BadRequest("email", "email must be a valid address");

  const c = section(body, "consent");
  if (typeof c.marketing !== "boolean") throw new BadRequest("consent.marketing", "consent.marketing must be true or false: say whether this person asked for follow-up emails");
  const source = text(c, "source", "consent.source", 200);
  if (!source) throw new BadRequest("consent.source", "consent.source is required: where the person submitted this (form name or URL)");
  const at = text(c, "capturedAt", "consent.capturedAt", 40);
  const consentAt = at === undefined ? nowMs : Date.parse(at);
  if (!Number.isFinite(consentAt) || consentAt > nowMs + 5 * 60e3) throw new BadRequest("consent.capturedAt", "consent.capturedAt must be an ISO timestamp that is not in the future");
  const ip = text(c, "ip", "consent.ip", 45);
  if (ip !== undefined && isIP(ip) === 0) throw new BadRequest("consent.ip", "consent.ip must be an IP address");

  const s = section(body, "specs");
  const box = s.boundingBoxMm;
  if (box !== undefined && !(Array.isArray(box) && box.length === 3 && box.every(n => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 100_000))) {
    throw new BadRequest("specs.boundingBoxMm", "specs.boundingBoxMm must be three positive numbers [x, y, z] in millimetres");
  }
  const specs: Specs = compact({
    process: text(s, "process", "specs.process", 80), material: text(s, "material", "specs.material", 80),
    quantity: num(s, "quantity", "specs.quantity", 1, 100_000_000, true), toleranceMm: num(s, "toleranceMm", "specs.toleranceMm", 0.0001, 100),
    axes: num(s, "axes", "specs.axes", 2, 9, true), boundingBoxMm: box as Specs["boundingBoxMm"],
  });

  const k = section(body, "cad");
  const cad: CadSummary = compact({
    faces: num(k, "faces", "cad.faces", 0, 1e9, true), edges: num(k, "edges", "cad.edges", 0, 1e9, true), solids: num(k, "solids", "cad.solids", 0, 1e6, true),
    volumeMm3: num(k, "volumeMm3", "cad.volumeMm3", 0, 1e15), surfaceAreaMm2: num(k, "surfaceAreaMm2", "cad.surfaceAreaMm2", 0, 1e13),
  });

  const x = section(body, "telemetry");
  const telemetry: XrTelemetry = compact({
    sessionSeconds: num(x, "sessionSeconds", "telemetry.sessionSeconds", 0, 86_400), interactions: num(x, "interactions", "telemetry.interactions", 0, 1e6, true),
    device: text(x, "device", "telemetry.device", 80),
  });

  const country = text(body, "country", "country", 2)?.toUpperCase();
  if (country !== undefined && !/^[A-Z]{2}$/.test(country)) throw new BadRequest("country", "country must be a two-letter ISO code");
  const previewUrl = text(body, "previewUrl", "previewUrl", 2000);
  if (previewUrl !== undefined && !isHttps(previewUrl)) throw new BadRequest("previewUrl", "previewUrl must be an https URL");

  const quote = body.quote;
  if (quote !== undefined && quote !== null) {
    if (!isObj(quote)) throw new BadRequest("quote", "quote must be an object");
    if (JSON.stringify(quote).length > 8000) throw new BadRequest("quote", "quote is too large (8 kB limit)");
  }

  return {
    email, emailNorm: email.toLowerCase(), name: text(body, "name", "name", 120), company: text(body, "company", "company", 160), country, previewUrl,
    consent: { marketing: c.marketing, source, at: new Date(consentAt).toISOString(), ip },
    specs, cad, telemetry, quote: (quote ?? null) as Record<string, unknown> | null,
  };
}

/** Which kind of job this is. Rules, not a model: the reasons are returned so a person can check them. */
export function classifyTier(specs: Specs, cad: CadSummary = {}): { tier: Tier; precision: boolean; reasons: string[] } {
  const q = specs.quantity ?? 1;
  const tier: Tier = q >= 10_000 ? "enterprise" : q >= 500 ? "production" : q >= 10 ? "small_batch" : "prototype";
  const reasons = [specs.quantity === undefined ? "no quantity given, treated as a one-off" : `quantity ${q}`];
  let precision = false;
  if (specs.toleranceMm !== undefined && specs.toleranceMm <= 0.01) { precision = true; reasons.push(`tolerance ±${specs.toleranceMm} mm`); }
  if ((specs.axes ?? 0) >= 5) { precision = true; reasons.push(`${specs.axes}-axis work`); }
  if ((cad.faces ?? 0) >= 2000) reasons.push(`complex model (${cad.faces} faces)`);
  return { tier, precision, reasons };
}

const sameSecret = (a: string, b: string) => {
  const x = createHash("sha256").update(a).digest(), y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
};

function rateLimit(perMinute: number, now: () => number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const t = now(), key = req.ip ?? "unknown";
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset <= t) hits.delete(k);
    const h = hits.get(key);
    if (!h || h.reset <= t) { hits.set(key, { n: 1, reset: t + 60e3 }); return next(); }
    if (++h.n > perMinute) { res.setHeader("Retry-After", String(Math.ceil((h.reset - t) / 1000))); res.status(429).json({ error: "Too many requests. Try again in a minute." }); return; }
    next();
  };
}

// Express 4 does not catch a rejected async handler; this hands it to the error middleware.
const safe = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

const page = (brand: string, title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} · ${brand}</title></head><body style="font-family:system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px;line-height:1.5"><h1 style="font-size:20px">${title}</h1>${body}</body></html>`;

export function createIntakeApp(deps: IntakeDeps): Express {
  const now = deps.now ?? Date.now;
  const brand = (deps.brand ?? "Manufactor").replace(/[<>&"]/g, "");
  const say = (event: string, fields: Record<string, unknown>) => (deps.log ?? console.log)(JSON.stringify({ at: new Date(now()).toISOString(), svc: "intake", event, ...fields }));
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => { res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("Cache-Control", "no-store"); next(); });
  app.use(rateLimit(120, now));

  app.get("/health", (_req, res) => { res.json({ ok: true, kid: deps.signer.kid }); });
  app.get("/.well-known/alpp-key.json", (_req, res) => { res.setHeader("Cache-Control", "public, max-age=3600"); res.json({ keys: [deps.signer.publicJwk] }); });

  // The webhook needs the exact bytes that were signed, so it is mounted before the JSON parser.
  app.post("/webhooks/resend", express.raw({ type: "*/*", limit: "256kb" }), safe(async (req, res) => {
    if (!deps.resendWebhookSecret) { res.status(503).json({ error: "Webhook secret is not configured." }); return; }
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    const ok = verifySvix({ secret: deps.resendWebhookSecret, id: req.get("svix-id"), timestamp: req.get("svix-timestamp"), signature: req.get("svix-signature"), body: raw, now: now() });
    if (!ok) { res.status(401).json({ error: "Bad signature." }); return; }
    let evt: any;
    try { evt = JSON.parse(raw); } catch { res.status(400).json({ error: "Body is not JSON." }); return; }
    const to = Array.isArray(evt?.data?.to) ? evt.data.to[0] : evt?.data?.to;
    const out = await applyEmailEvent(deps.store, {
      provider: "resend", eventId: String(req.get("svix-id")), type: String(evt?.type ?? "unknown"), messageId: evt?.data?.email_id, to,
      detail: { bounce: evt?.data?.bounce ?? null, subject: evt?.data?.subject ?? null },
    });
    if (out.suppressed) say("suppressed", { type: evt.type, message: evt?.data?.email_id });
    res.json({ ok: true });
  }));

  app.get("/unsubscribe", (req, res) => {
    const token = String(req.query.t ?? "");
    if (!readUnsubToken(deps.unsubSecret, token)) { res.status(400).type("html").send(page(brand, "That link isn't valid", "<p>Reply to any of our emails and we will remove you by hand.</p>")); return; }
    // A GET never unsubscribes: mail scanners follow links. The button posts back to this URL.
    res.type("html").send(page(brand, "Unsubscribe?", `<p>Stop all further emails from ${brand} to this address.</p><form method="post" action="/unsubscribe?t=${encodeURIComponent(token)}"><button style="font-size:16px;padding:8px 16px">Unsubscribe</button></form>`));
  });
  app.post("/unsubscribe", safe(async (req, res) => {
    const leadId = readUnsubToken(deps.unsubSecret, String(req.query.t ?? ""));
    if (!leadId) { res.status(400).type("html").send(page(brand, "That link isn't valid", "<p>Reply to any of our emails and we will remove you by hand.</p>")); return; }
    const changed = await deps.store.suppressLead(leadId, "unsubscribe");
    if (changed) say("unsubscribed", { lead: leadId });
    res.type("html").send(page(brand, "You're unsubscribed", "<p>You will not get any more emails from us.</p>"));
  }));

  app.post("/api/mesh/funnel-intake", express.json({ limit: "64kb" }), safe(async (req, res) => {
    const auth = req.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ") || !sameSecret(auth.slice(7), deps.intakeToken)) { res.setHeader("WWW-Authenticate", "Bearer"); res.status(401).json({ error: "Missing or wrong bearer token." }); return; }

    const t = now();
    const input = parseIntake(req.body, t);
    const { tier, precision, reasons } = classifyTier(input.specs, input.cad);
    const id = randomUUID(), issuedAt = new Date(t).toISOString();

    // What gets signed. The email goes in as a hash, so a receipt can be shown without exposing it.
    const payload = {
      v: 1, kind: "lead_profile", leadId: id, emailSha256: createHash("sha256").update(input.emailNorm).digest("hex"), tier, precision,
      specs: input.specs, cad: input.cad, quote: input.quote, consent: { marketing: input.consent.marketing, source: input.consent.source, at: input.consent.at }, issuedAt,
    };
    const envelope = deps.signer.sign(payload);

    const { lead, created } = await deps.store.upsertLead({
      id, email: input.email, email_norm: input.emailNorm, name: input.name ?? null, company: input.company ?? null, country: input.country ?? null,
      tier, precision_work: precision, specs: input.specs, cad: input.cad, telemetry: input.telemetry, quote: input.quote, preview_url: input.previewUrl ?? null,
      consent_marketing: input.consent.marketing, consent_source: input.consent.source, consent_at: input.consent.at, consent_ip: input.consent.ip ?? null,
      profile_digest: envelope.digest, profile_signature: { ...envelope, payload },
    });
    if (!created) {     // same address again: nothing is re-signed or re-mailed
      // Idempotent repair: if the first request died between saving the lead and queueing its emails, queue them now.
      await deps.store.addFunnelSteps(planSteps(lead, Date.parse(lead.created_at)));
      say("duplicate", { lead: lead.id });
      res.status(200).json({ leadId: lead.id, created: false, tier: lead.tier, receipt: { digest: lead.profile_digest, kid: lead.profile_signature?.kid } });
      return;
    }

    // One affiliate link per email this person agreed to get. No marketing consent, no links.
    const steps = planSteps(lead, t);
    let links: ReturnType<typeof ledgerRow>[] = [];
    if (lead.consent_marketing) {
      const approved = approvedKeys(await deps.store.approvals(), "email");
      const offers = deps.catalog.select({ channel: "email", country: lead.country ?? undefined, intent: intentKeywords({ tier, precision, specs: input.specs }), limit: steps.length, approved });
      links = offers.map((offer, i) => ledgerRow({ offer, link: deps.catalog.issue(offer), signer: deps.signer, channel: "email", leadId: lead.id, funnelNode: steps[i].node, issuedAt }));
    }
    await deps.store.addLedger(links);
    await deps.store.addFunnelSteps(steps);       // last, so an email is never queued ahead of its links

    say("accepted", { lead: lead.id, tier, precision, marketing: lead.consent_marketing, emails: steps.length, links: links.length });
    res.status(201).json({
      leadId: lead.id, created: true, tier, precision, reasons,
      receipt: { ...envelope, issuedAt }, funnel: steps.map(s => ({ node: s.node, dueAt: s.due_at })),
      affiliateLinks: links.map(l => ({ node: l.funnel_node, network: l.network, offerId: l.offer_external_id, clickToken: l.click_token })),
    });
  }));

  // ── affiliate tracking ──────────────────────────────────────────────────────────────────────────
  // /go/<click token>: count the click, then forward to the network. Nothing about the person is logged.
  app.get("/go/:token", safe(async (req, res) => {
    const token = String(req.params.token);
    const url = CLICK_TOKEN.test(token) ? await deps.store.recordClick(token) : null;
    if (!url || !isHttps(url)) { res.status(404).type("html").send(page(brand, "This link has expired", "<p>The offer behind it is no longer available.</p>")); return; }
    res.redirect(302, url);
  }));

  // Networks report conversions here (GET or POST, query string or form fields).
  const postback = safe(async (req, res) => {
    if (!deps.postbackSecret) { res.status(503).json({ error: "Postbacks are not configured." }); return; }
    const q = { ...(isObj(req.body) ? req.body : {}), ...req.query } as Record<string, unknown>;
    if (!sameSecret(String(q.token ?? ""), deps.postbackSecret)) { res.status(401).json({ error: "Bad token." }); return; }
    try {
      const out = await recordConversion(deps.store, {
        network: req.params.network, clickToken: String(q.click ?? q.clickid ?? q.subid ?? ""), networkRef: q.ref ?? q.transaction_id ?? q.txid,
        amount: q.amount ?? q.payout, currency: q.currency, status: q.status, source: "postback",
      });
      say("conversion", { network: req.params.network, status: out.conversion.status, created: out.created, changed: out.changed });
      res.json({ ok: true, created: out.created, changed: out.changed });
    } catch (e) {
      if (!(e instanceof ConversionError)) throw e;
      res.status(e.code === "unknown_click" ? 404 : 400).json({ error: e.message, code: e.code });
    }
  });
  app.get("/postback/:network", postback);
  app.post("/postback/:network", express.urlencoded({ extended: false, limit: "16kb" }), postback);

  // ── control panel ───────────────────────────────────────────────────────────────────────────────
  // Signed in with ADMIN_TOKEN, and only reachable directly on the tailnet: anything that came in
  // through the public proxy (it adds X-Forwarded-For) gets a 404, as if the panel did not exist.
  const ADMIN_COOKIE = "growth_admin", SESSION_MS = 12 * 3600e3;
  const viaProxy = (req: Request) => Boolean(req.get("x-forwarded-for") || req.get("forwarded") || req.get("x-real-ip"));
  const sessionMac = (exp: number) => createHmac("sha256", deps.adminToken!).update(`growth-admin:${exp}`).digest("base64url");
  const cookieOf = (req: Request, name: string) => (req.get("cookie") ?? "").split(";").map(s => s.trim()).find(s => s.startsWith(name + "="))?.slice(name.length + 1) ?? "";
  const signedIn = (req: Request) => {
    const [exp, mac] = cookieOf(req, ADMIN_COOKIE).split(".");
    return Number(exp) > now() && Boolean(mac) && sameSecret(mac, sessionMac(Number(exp)));
  };
  const adminGate = (req: Request, res: Response, next: NextFunction) => {
    if (!deps.adminToken || viaProxy(req)) { res.status(404).json({ error: "Not found." }); return; }
    next();
  };
  const adminApi = (req: Request, res: Response, next: NextFunction) => {
    if (!signedIn(req)) { res.status(401).json({ error: "Sign in at /admin." }); return; }
    // CSRF: the cookie is SameSite=Strict, and changes also need a custom header and a same-origin Origin.
    if (req.method !== "GET") {
      const origin = req.get("origin");
      if (req.get("x-growth-admin") !== "1" || (origin && (() => { try { return new URL(origin).host !== req.get("host"); } catch { return true; } })())) { res.status(403).json({ error: "Cross-site request refused." }); return; }
    }
    next();
  };

  app.get("/admin", adminGate, (req, res) => {
    if (!signedIn(req)) { res.type("html").send(loginPage({ brand })); return; }
    const nonce = randomBytes(16).toString("base64");
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
    res.type("html").send(panelPage({ brand, nonce }));
  });
  app.post("/admin/login", adminGate, rateLimit(10, now), express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    if (!sameSecret(String(req.body?.token ?? ""), deps.adminToken!)) { say("admin_login_failed", {}); res.status(401).type("html").send(loginPage({ brand, error: "That token isn't right." })); return; }
    const exp = now() + SESSION_MS;
    res.setHeader("Set-Cookie", `${ADMIN_COOKIE}=${exp}.${sessionMac(exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${req.secure ? "; Secure" : ""}`);
    say("admin_login", {});
    res.redirect(303, "/admin");
  });
  app.post("/admin/logout", adminGate, (_req, res) => {
    res.setHeader("Set-Cookie", `${ADMIN_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    res.redirect(303, "/admin");
  });

  const catalogOffers = (): any[] => deps.catalog.all?.() ?? [];
  const keyOf = (network: string, id: string) => `${network}:${id}`;

  app.get("/api/admin/overview", adminGate, adminApi, safe(async (req, res) => {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const since = new Date(now() - days * 86400e3).toISOString();
    const [approvals, links, conversions] = await Promise.all([deps.store.approvals(), deps.store.linksSince(since), deps.store.conversionsSince(since)]);
    const offers = catalogOffers();
    const stats = new Map<string, any>(offerStats({ links, conversions, offers } as any).map((s: any) => [s.key, s]));
    const env = Object.fromEntries(CHANNELS.map(ch => [ch, new Set(deps.catalog.envAllowlist?.(ch) ?? [])]));
    const approvalOf = (key: string, ch: string) => approvals.find((a: any) => keyOf(a.network, a.offer_external_id) === key && a.channel === ch);
    const rows = offers.map(o => {
      const key = keyOf(o.network, o.externalId);
      return {
        key, network: o.network, externalId: o.externalId, title: o.title, payoutAmount: o.payoutAmount, currency: o.currency || "USD", geo: o.geo,
        approvals: Object.fromEntries(CHANNELS.map(ch => { const a = approvalOf(key, ch); return [ch, { approved: Boolean(a), envAllowlisted: env[ch].has(key), tasks: a?.tasks ?? [] }]; })),
        stats: stats.get(key),
      };
    });
    const all = [...stats.values()];
    const sum = (k: string) => all.reduce((n, s: any) => n + (s[k] || 0), 0);
    const revenue = Math.round(sum("revenue") * 100) / 100, clicks = sum("clicks");
    res.json({
      days, offers: rows, conversions: conversions.slice(0, 25),
      totals: { issued: sum("issued"), clicks, approved: sum("approved"), pending: sum("pending"), reversed: sum("reversed"), revenue, pendingRevenue: Math.round(sum("pendingRevenue") * 100) / 100, epc: clicks ? Math.round((revenue / clicks) * 100) / 100 : null },
      postbackConfigured: Boolean(deps.postbackSecret),
      postbackTemplate: `${deps.publicBaseUrl ?? "https://<your public address>"}/postback/<network>?token=<POSTBACK_SECRET>&click={clickid}&ref={transaction_id}&amount={payout}&status={status}`,
    });
  }));

  app.post("/api/admin/approvals", adminGate, adminApi, express.json({ limit: "16kb" }), safe(async (req, res) => {
    const b = isObj(req.body) ? req.body : {};
    const network = String(b.network ?? ""), externalId = String(b.externalId ?? ""), channel = String(b.channel ?? "");
    if (!CHANNELS.includes(channel)) throw new BadRequest("channel", "channel must be email, content or app");
    if (!catalogOffers().some(o => o.network === network && o.externalId === externalId)) throw new BadRequest("externalId", "That offer isn't in the catalog.");
    if (b.approved === false) {
      await deps.store.removeApproval({ network, offer_external_id: externalId, channel });
      say("approval_removed", { offer: keyOf(network, externalId), channel });
      res.json({ ok: true, approved: false });
      return;
    }
    const tasks = channel === "app" ? [...new Set(String(b.tasks ?? "").split(/[\s,]+/).filter(Boolean))] : [];
    if (tasks.length > 50 || tasks.some(t => !/^task_[a-z]+_[0-9]{3}$/.test(t))) throw new BadRequest("tasks", "tasks must be MoneyPlugHub task ids like task_weekly_011, at most 50");
    const note = text(b, "note", "note", 500) ?? null;
    const saved = await deps.store.setApproval({ network, offer_external_id: externalId, channel, tasks, note });
    say("approval_set", { offer: keyOf(network, externalId), channel, tasks: tasks.length });
    res.json({ ok: true, approved: true, approval: saved });
  }));

  app.post("/api/admin/conversions/import", adminGate, adminApi, express.json({ limit: "1mb" }), safe(async (req, res) => {
    const b = isObj(req.body) ? req.body : {};
    const { rows, errors } = parseConversionCsv(b.csv, typeof b.network === "string" ? b.network : undefined);
    let recorded = 0, unchanged = 0;
    for (const r of rows) {
      try {
        const out = await recordConversion(deps.store, { ...r, source: "import" });
        if (out.changed) recorded += 1; else unchanged += 1;
      } catch (e) {
        if (!(e instanceof ConversionError)) throw e;
        errors.push({ line: r.line, error: e.message });
      }
    }
    say("conversions_imported", { recorded, unchanged, errors: errors.length });
    res.json({ ok: true, recorded, unchanged, errors: errors.sort((x, y) => x.line - y.line) });
  }));

  // ── MoneyPlugHub app ────────────────────────────────────────────────────────────────────────────
  // The app's server (not the browser) asks which offers are approved for which tasks, and asks for a
  // fresh tracked link when a player clicks one. It never sends anything about the player.
  const appAuth = (req: Request, res: Response, next: NextFunction) => {
    const auth = req.get("authorization") ?? "";
    if (!deps.appToken || !auth.startsWith("Bearer ") || !sameSecret(auth.slice(7), deps.appToken)) { res.setHeader("WWW-Authenticate", "Bearer"); res.status(401).json({ error: "Missing or wrong bearer token." }); return; }
    next();
  };
  const appOffers = async (): Promise<{ key: string; title: string; tasks: string[]; disclosure: string; offer: any }[]> => {
    const approvals = (await deps.store.approvals()).filter((a: any) => a.channel === "app" && a.tasks?.length);
    const offers = catalogOffers().filter(o => isHttps(o.trackingUrl) && o.geo.length === 0);       // the app doesn't know where players are, so no geo-limited offers
    return approvals.flatMap((a: any) => {
      const o = offers.find(x => x.network === a.network && x.externalId === a.offer_external_id);
      return o ? [{ key: keyOf(o.network, o.externalId), title: o.title, tasks: a.tasks, disclosure: DISCLOSURE, offer: o }] : [];
    });
  };
  app.get("/api/app/offers", appAuth, safe(async (_req, res) => {
    res.json({ offers: (await appOffers()).map(({ offer, ...rest }) => rest) });
  }));
  app.post("/api/app/link", appAuth, express.json({ limit: "4kb" }), safe(async (req, res) => {
    if (!deps.publicBaseUrl) { res.status(503).json({ error: "PUBLIC_BASE_URL is not set." }); return; }
    const b = isObj(req.body) ? req.body : {};
    const key = String(b.offerKey ?? ""), task = String(b.taskId ?? "");
    const found = (await appOffers()).find(x => x.key === key && x.tasks.includes(task));
    if (!found) { res.status(404).json({ error: "That offer isn't approved for that task." }); return; }
    const row = ledgerRow({ offer: found.offer, link: deps.catalog.issue(found.offer), signer: deps.signer, channel: "app", appTask: task, issuedAt: new Date(now()).toISOString() });
    await deps.store.addLedger([row]);
    res.status(201).json({ url: goUrl(deps.publicBaseUrl, row.click_token) });
  }));

  app.use((_req, res) => { res.status(404).json({ error: "Not found." }); });
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof BadRequest) { res.status(400).json({ error: err.message, field: err.field }); return; }
    if (err?.type === "entity.too.large") { res.status(413).json({ error: "Request body is too large." }); return; }
    if (err?.type === "entity.parse.failed") { res.status(400).json({ error: "Request body is not valid JSON." }); return; }
    const ref = randomUUID();
    say("error", { ref, error: String(err?.message ?? err).slice(0, 500) });
    res.status(500).json({ error: "Something went wrong on our side.", ref });
  });
  return app;
}

// Optional secrets: off when unset, and refused at start-up when set but too short to be safe.
function longSecret(env: NodeJS.ProcessEnv, name: string) {
  const v = opt(env, name, undefined);
  if (v !== undefined && v.length < 32) throw new Error(`${name} must be at least 32 characters (or unset to turn it off)`);
  return v;
}

async function main() {
  const env = process.env;
  const intakeToken = need(env, "MESH_INTAKE_TOKEN"), unsubSecret = need(env, "UNSUB_SECRET");
  if (intakeToken.length < 32 || unsubSecret.length < 32) throw new Error("MESH_INTAKE_TOKEN and UNSUB_SECRET must each be at least 32 characters");
  const { createClient } = await import("@supabase/supabase-js");
  const app = createIntakeApp({
    store: createSupabaseStore({ client: createClient(httpsUrl(env, "SUPABASE_URL")!, need(env, "SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } }) }),
    signer: loadSigner(env),
    catalog: createOfferCatalog({
      dbPath: opt(env, "MPH_ENGINE_DB", ""), subIdParam: opt(env, "CPA_SUBID_PARAM", "s2"),
      allowlist: { email: list(env, "CPA_EMAIL_ALLOWLIST"), content: list(env, "CPA_CONTENT_ALLOWLIST") },
    }),
    intakeToken, unsubSecret, resendWebhookSecret: opt(env, "RESEND_WEBHOOK_SECRET", undefined), brand: opt(env, "BRAND_NAME", "Manufactor"),
    publicBaseUrl: httpsUrl(env, "PUBLIC_BASE_URL", { required: false }),
    postbackSecret: longSecret(env, "POSTBACK_SECRET"), adminToken: longSecret(env, "ADMIN_TOKEN"), appToken: longSecret(env, "APP_TOKEN"),
  });
  app.set("trust proxy", int(env, "TRUST_PROXY_HOPS", 0, { max: 5 }));
  const host = opt(env, "HOST", "100.71.9.113"), port = int(env, "PORT", 8090, { min: 1, max: 65535 });
  const server = app.listen(port, host, () => console.log(JSON.stringify({ at: new Date().toISOString(), svc: "intake", event: "listening", host, port })));
  server.on("error", (e: Error) => { console.error(`autonomousIntake: cannot listen on ${host}:${port}: ${e.message}`); process.exit(1); });
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => server.close(() => process.exit(0)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(`autonomousIntake: ${e?.message ?? e}`); process.exit(1); });
}
