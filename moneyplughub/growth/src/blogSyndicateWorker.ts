// Weekly engineering log, written from telemetry and syndicated.
//
// Once a week it reads the last complete Mon–Mon (UTC) window from the telemetry SQLite databases
// listed in TELEMETRY_SOURCES_FILE, compares it with the week before, and writes one markdown
// article. Every number in the article comes out of a query; no prose is invented around them, and
// a week with no telemetry produces no article.
//
// The article goes to:  sovereign  -> `syndicated_posts` (the site reads it) and BLOG_OUT_DIR/<slug>.md
//                       devto      -> DEV.to API, with canonical_url pointing home
//                       medium     -> Medium API, with canonicalUrl pointing home
// Each (article, platform) is one row, so a rerun only retries what has not succeeded.
// Everything is created as a DRAFT unless SYNDICATE_AUTOPUBLISH=true.
//
// Run:  node src/blogSyndicateWorker.ts --once     (or without --once to check hourly)
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { bool, httpsUrl, int, list, need, opt } from "./lib/config.mjs";
import { fetchRetry } from "./lib/http.mjs";
import { createOfferCatalog, DISCLOSURE, ledgerRow } from "./lib/offers.mjs";
import { approvedKeys, goUrl } from "./lib/affiliate.mjs";
import { loadSigner } from "./lib/provenance.mjs";
import { createSupabaseStore } from "./lib/store.mjs";
import type { Signer } from "./autonomousIntake.ts";

export interface TelemetrySource {
  id: string;
  label: string;
  dbPath: string;
  /** One SELECT returning columns (metric TEXT, value NUMBER, unit TEXT). Use :since and :until for the window. */
  sql: string;
  /** How this database stores time, so :since / :until are bound in the same form. Default "iso". */
  timeFormat?: "iso" | "epoch_ms" | "epoch_s";
}
export interface MetricRow { metric: string; unit: string; value: number; previous: number | null }
export interface Section { id: string; label: string; rows: MetricRow[] }
export interface Recommendation { title: string; url: string }
export interface Window { start: Date; end: Date; prevStart: Date; slug: string; label: string }

type Store = ReturnType<typeof createSupabaseStore>;
type Catalog = Pick<ReturnType<typeof createOfferCatalog>, "select" | "issue">;
type Platform = "devto" | "medium";

export interface SyndicatorConfig {
  brand: string;
  siteUrl: string;
  sources: TelemetrySource[];
  tags: string[];
  autopublish: boolean;
  maxRecommendations: number;
  /** Where /go/ links are served (the intake server's public address), so clicks are counted. */
  publicBaseUrl: string;
  maxAttempts: number;
  outDir?: string;
  devtoApiKey?: string;
  mediumToken?: string;
}
export interface SyndicatorDeps {
  store: Store; catalog: Catalog; signer: Signer; cfg: SyndicatorConfig;
  fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number; log?: (line: string) => void;
}

const DAY = 86_400e3;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The last complete ISO week before `nowMs`, and the one before it. */
export function lastCompleteWeek(nowMs: number): Window {
  const d = new Date(nowMs);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const end = new Date(midnight - ((d.getUTCDay() + 6) % 7) * DAY);          // Monday 00:00 UTC of the current week
  const start = new Date(end.getTime() - 7 * DAY);
  const thursday = new Date(start.getTime() + 3 * DAY);                       // ISO 8601: a week belongs to its Thursday's year
  const week = Math.floor((thursday.getTime() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / (7 * DAY)) + 1;
  return {
    start, end, prevStart: new Date(start.getTime() - 7 * DAY),
    slug: `engineering-log-${thursday.getUTCFullYear()}-w${String(week).padStart(2, "0")}`,
    label: start.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }),
  };
}

export function parseSources(json: string): TelemetrySource[] {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch (e: any) { throw new Error(`Telemetry sources file is not valid JSON: ${e.message}`); }
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("Telemetry sources file must be a non-empty JSON array");
  const seen = new Set<string>();
  return raw.map((s: any, i) => {
    const at = `telemetry source #${i + 1}`;
    if (typeof s?.id !== "string" || !/^[a-z0-9_-]{1,40}$/.test(s.id) || seen.has(s.id)) throw new Error(`${at}: "id" must be a unique short id (a-z, 0-9, _ and -)`);
    seen.add(s.id);
    if (typeof s.label !== "string" || !s.label.trim() || s.label.length > 80) throw new Error(`${at}: "label" is required (80 characters or fewer)`);
    if (typeof s.dbPath !== "string" || !s.dbPath) throw new Error(`${at}: "dbPath" is required`);
    if (typeof s.sql !== "string" || !/^\s*(select|with)\b/i.test(s.sql) || /;\s*\S/.test(s.sql)) throw new Error(`${at}: "sql" must be a single SELECT statement`);
    if (s.timeFormat !== undefined && !["iso", "epoch_ms", "epoch_s"].includes(s.timeFormat)) throw new Error(`${at}: "timeFormat" must be iso, epoch_ms or epoch_s`);
    return { id: s.id, label: s.label.trim(), dbPath: s.dbPath, sql: s.sql, timeFormat: s.timeFormat ?? "iso" };
  });
}

/** Run one source's query for [since, until). The database is opened read-only. */
export function readMetrics(source: TelemetrySource, since: Date, until: Date): Map<string, { value: number; unit: string }> {
  const bind = (d: Date) => source.timeFormat === "epoch_ms" ? d.getTime() : source.timeFormat === "epoch_s" ? Math.floor(d.getTime() / 1000) : d.toISOString();
  const params: Record<string, string | number> = {};
  if (/[:@$]since\b/.test(source.sql)) params.since = bind(since);
  if (/[:@$]until\b/.test(source.sql)) params.until = bind(until);
  const db = new DatabaseSync(source.dbPath, { readOnly: true });
  try {
    const out = new Map<string, { value: number; unit: string }>();
    for (const r of db.prepare(source.sql).all(params) as Record<string, unknown>[]) {
      const metric = typeof r.metric === "string" ? r.metric.replace(/[|\r\n]/g, " ").trim().slice(0, 80) : "";
      const value = typeof r.value === "bigint" ? Number(r.value) : r.value;
      if (!metric || typeof value !== "number" || !Number.isFinite(value)) continue;       // NULL aggregates (no rows that week) are not metrics
      out.set(metric, { value, unit: typeof r.unit === "string" ? r.unit.replace(/[|\r\n]/g, " ").trim().slice(0, 20) : "" });
    }
    return out;
  } finally { db.close(); }
}

const fmt = (n: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(n);
const change = (r: MetricRow) => r.previous === null || r.previous === 0 ? null : ((r.value - r.previous) / Math.abs(r.previous)) * 100;
const fmtChange = (r: MetricRow) => { const c = change(r); return c === null ? "—" : `${c > 0 ? "+" : ""}${fmt(Math.round(c * 10) / 10)}%`; };
const yamlStr = (s: string) => JSON.stringify(s);      // a JSON string is a valid YAML double-quoted scalar

export function buildArticle({ window, sections, recommendations, cfg }: { window: Window; sections: Section[]; recommendations: Recommendation[]; cfg: Pick<SyndicatorConfig, "brand" | "siteUrl" | "tags"> }) {
  const metricCount = sections.reduce((n, s) => n + s.rows.length, 0);
  const title = `${cfg.brand} engineering log: week of ${window.label}`;
  const description = `${metricCount} measurement${metricCount === 1 ? "" : "s"} from ${sections.length} system${sections.length === 1 ? "" : "s"} for the week of ${window.label}, compared with the week before.`;
  const canonicalUrl = `${cfg.siteUrl}/blog/${window.slug}`;

  const notable = sections.flatMap(s => s.rows.map(r => ({ s, r, c: change(r) })))
    .filter((x): x is typeof x & { c: number } => x.c !== null && Math.abs(x.c) >= 20)
    .sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, 5);

  const lines: string[] = [];
  if (recommendations.length) lines.push(`> ${DISCLOSURE.replace("Paid referral link", "This post contains paid referral links")}`, "");
  lines.push(
    `This log is generated from run telemetry for ${window.start.toISOString().slice(0, 10)} to ${new Date(window.end.getTime() - DAY).toISOString().slice(0, 10)} (UTC). ` +
    `Every figure below comes straight from the run records; "previous" is the seven days before.`, "");
  if (notable.length) {
    lines.push("## What moved", "");
    for (const { s, r } of notable) lines.push(`- **${r.metric}** (${s.label}): ${fmt(r.previous!)} → ${fmt(r.value)}${r.unit ? " " + r.unit : ""} (${fmtChange(r)})`);
    lines.push("");
  }
  for (const s of sections) {
    lines.push(`## ${s.label}`, "", "| Metric | This week | Previous | Change |", "|---|---:|---:|---:|");
    for (const r of s.rows) lines.push(`| ${r.metric} | ${fmt(r.value)}${r.unit ? " " + r.unit : ""} | ${r.previous === null ? "—" : fmt(r.previous)} | ${fmtChange(r)} |`);
    lines.push("");
  }
  if (recommendations.length) {
    lines.push("## Tools we'd point you to", "");
    for (const rec of recommendations) lines.push(`- [${rec.title.replace(/[\[\]]/g, "")}](${rec.url})`);
    lines.push("", `_${DISCLOSURE}_`, "");
  }
  const body = lines.join("\n").trimEnd() + "\n";
  const frontmatter = ["---", `title: ${yamlStr(title)}`, `description: ${yamlStr(description)}`, `date: ${window.end.toISOString()}`, `slug: ${window.slug}`,
    `canonical_url: ${canonicalUrl}`, `tags: [${cfg.tags.map(yamlStr).join(", ")}]`, "---", ""].join("\n");
  return { title, description, canonicalUrl, body, frontmatter };
}

export function createSyndicator({ store, catalog, signer, cfg, fetchImpl = globalThis.fetch, sleep, now = Date.now, log = console.log }: SyndicatorDeps) {
  const say = (event: string, fields: Record<string, unknown>) => log(JSON.stringify({ at: new Date(now()).toISOString(), svc: "blog", event, ...fields }));
  const http = (url: string, init: RequestInit) => fetchRetry(url, init, { fetchImpl, sleep, retries: 3 });
  const tags = cfg.tags.map(t => t.toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean);

  async function failure(res: Response, who: string) {
    const body = await res.text().catch(() => "");
    return new Error(`${who} answered HTTP ${res.status}: ${body.slice(0, 300) || "no body"}`);
  }

  const publishers: Record<Platform, (a: { title: string; description: string; canonicalUrl: string; body: string }) => Promise<{ id: string; url: string | null }>> = {
    async devto(a) {
      const res = await http("https://dev.to/api/articles", {
        method: "POST", headers: { "api-key": cfg.devtoApiKey!, "Content-Type": "application/json", Accept: "application/vnd.forem.api-v1+json" },
        body: JSON.stringify({ article: { title: a.title, body_markdown: a.body, published: cfg.autopublish, tags: tags.slice(0, 4), canonical_url: a.canonicalUrl, description: a.description.slice(0, 150) } }),
      });
      if (!res.ok) throw await failure(res, "DEV.to");
      const j: any = await res.json();
      if (!j?.id) throw new Error("DEV.to answered without an article id");
      return { id: String(j.id), url: typeof j.url === "string" ? j.url : null };
    },
    async medium(a) {
      const auth = { Authorization: `Bearer ${cfg.mediumToken!}`, Accept: "application/json" };
      const me = await http("https://api.medium.com/v1/me", { headers: auth });
      if (!me.ok) throw await failure(me, "Medium");
      const userId = ((await me.json()) as any)?.data?.id;
      if (!userId) throw new Error("Medium did not return an account id for this token");
      const res = await http(`https://api.medium.com/v1/users/${encodeURIComponent(userId)}/posts`, {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ title: a.title, contentFormat: "markdown", content: `# ${a.title}\n\n${a.body}`, canonicalUrl: a.canonicalUrl, tags: tags.slice(0, 5), publishStatus: cfg.autopublish ? "public" : "draft" }),
      });
      if (!res.ok) throw await failure(res, "Medium");
      const d = ((await res.json()) as any)?.data;
      if (!d?.id) throw new Error("Medium answered without a post id");
      return { id: String(d.id), url: typeof d.url === "string" ? d.url : null };
    },
  };

  return {
    async runOnce() {
      const window = lastCompleteWeek(now());
      const existing = await store.postsBySlug(window.slug);
      let home = existing.find((p: any) => p.platform === "sovereign");
      const status = cfg.autopublish ? "published" : "draft";

      if (!home) {
        const sections: Section[] = [];
        for (const source of cfg.sources) {
          try {
            const cur = readMetrics(source, window.start, window.end), prev = readMetrics(source, window.prevStart, window.start);
            const rows = [...cur].map(([metric, m]) => ({ metric, unit: m.unit, value: m.value, previous: prev.get(metric)?.value ?? null }));
            if (rows.length) sections.push({ id: source.id, label: source.label, rows });
          } catch (e: any) { say("source_failed", { source: source.id, error: String(e?.message ?? e).slice(0, 300) }); }   // one broken database does not sink the log
        }
        // COUNT(*) over an empty week is 0, not absent: a log where every figure is zero is not worth publishing.
        if (!sections.some(s => s.rows.some(r => r.value !== 0))) { say("no_telemetry", { slug: window.slug }); return { slug: window.slug, outcome: "no_telemetry" as const }; }

        // Affiliate links: reuse any already issued for this article, so a retry never mints a second set.
        let links = await store.ledgerFor({ postSlug: window.slug });
        if (!links.length && cfg.maxRecommendations > 0) {
          const approved = approvedKeys(await store.approvals(), "content");
          const offers = catalog.select({ channel: "content", country: undefined, intent: new Set(["manufacturing", "cnc", "cad", "cam", "engineering", "machining", "tools", "software", "hardware", "industrial"]), limit: cfg.maxRecommendations, approved });
          const rows = offers.map(offer => ledgerRow({ offer, link: catalog.issue(offer), signer, channel: "content", postSlug: window.slug, issuedAt: new Date(now()).toISOString() }));
          await store.addLedger(rows);
          links = rows;
        }
        const article = buildArticle({ window, sections, recommendations: links.map((l: any) => ({ title: l.offer_title, url: goUrl(cfg.publicBaseUrl, l.click_token) })), cfg });
        home = await store.upsertPost({
          slug: window.slug, platform: "sovereign", title: article.title, description: article.description, canonical_url: article.canonicalUrl, tags,
          body_markdown: article.body, content_sha256: sha256(article.body), period_start: window.start.toISOString().slice(0, 10), period_end: window.end.toISOString().slice(0, 10),
          status, external_id: window.slug, external_url: article.canonicalUrl, attempts: 1, last_error: null,
        });
        if (cfg.outDir) { mkdirSync(cfg.outDir, { recursive: true }); writeFileSync(join(cfg.outDir, `${window.slug}.md`), article.frontmatter + article.body); }
        say("written", { slug: window.slug, status, metrics: sections.reduce((n, s) => n + s.rows.length, 0), affiliateLinks: links.length });
      }

      // Syndicate the stored article, so every platform gets exactly the text the site has.
      const article = { title: home.title as string, description: (home.description ?? "") as string, canonicalUrl: home.canonical_url as string, body: home.body_markdown as string };
      const results: Record<string, string> = { sovereign: home.status };
      const wanted: Platform[] = [...(cfg.devtoApiKey ? ["devto" as const] : []), ...(cfg.mediumToken ? ["medium" as const] : [])];
      for (const platform of wanted) {
        const prior: any = existing.find((p: any) => p.platform === platform);
        if (prior && prior.status !== "failed") { results[platform] = prior.status; continue; }
        if (prior && prior.attempts >= cfg.maxAttempts) { results[platform] = "gave_up"; continue; }
        const base = { slug: window.slug, platform, title: article.title, description: article.description, canonical_url: article.canonicalUrl, tags, content_sha256: home.content_sha256, period_start: home.period_start, period_end: home.period_end, attempts: (prior?.attempts ?? 0) + 1 };
        try {
          const out = await publishers[platform](article);
          await store.upsertPost({ ...base, status, external_id: out.id, external_url: out.url, last_error: null });
          results[platform] = status;
          say("syndicated", { slug: window.slug, platform, status, id: out.id });
        } catch (e: any) {
          const error = String(e?.message ?? e).slice(0, 500);
          await store.upsertPost({ ...base, status: "failed", last_error: error });
          results[platform] = "failed";
          say("syndication_failed", { slug: window.slug, platform, attempt: base.attempts, error });
        }
      }
      return { slug: window.slug, outcome: "ok" as const, results };
    },
  };
}

async function main() {
  const env = process.env;
  const cfg: SyndicatorConfig = {
    brand: opt(env, "BRAND_NAME", "Manufactor"), siteUrl: httpsUrl(env, "SITE_URL")!, publicBaseUrl: httpsUrl(env, "PUBLIC_BASE_URL")!,
    sources: parseSources(readFileSync(need(env, "TELEMETRY_SOURCES_FILE"), "utf8")),
    tags: list(env, "BLOG_TAGS").length ? list(env, "BLOG_TAGS") : ["cnc", "manufacturing", "engineering", "devlog"],
    autopublish: bool(env, "SYNDICATE_AUTOPUBLISH", false), maxRecommendations: int(env, "BLOG_MAX_RECOMMENDATIONS", 2, { max: 5 }),
    maxAttempts: int(env, "SYNDICATE_MAX_ATTEMPTS", 5, { min: 1, max: 20 }),
    outDir: opt(env, "BLOG_OUT_DIR", undefined), devtoApiKey: opt(env, "DEVTO_API_KEY", undefined), mediumToken: opt(env, "MEDIUM_TOKEN", undefined),
  };
  const { createClient } = await import("@supabase/supabase-js");
  const worker = createSyndicator({
    cfg, signer: loadSigner(env),
    store: createSupabaseStore({ client: createClient(httpsUrl(env, "SUPABASE_URL")!, need(env, "SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } }) }),
    catalog: createOfferCatalog({ dbPath: opt(env, "MPH_ENGINE_DB", ""), subIdParam: opt(env, "CPA_SUBID_PARAM", "s2"), allowlist: { email: list(env, "CPA_EMAIL_ALLOWLIST"), content: list(env, "CPA_CONTENT_ALLOWLIST") } }),
  });
  if (process.argv.includes("--once")) { console.log(JSON.stringify(await worker.runOnce())); return; }

  const everyMs = int(env, "BLOG_CHECK_MINUTES", 60, { min: 5, max: 1440 }) * 60e3;
  let timer: NodeJS.Timeout | undefined, stopped = false;
  const loop = async () => {
    try { await worker.runOnce(); } catch (e: any) { console.error(JSON.stringify({ at: new Date().toISOString(), svc: "blog", event: "run_error", error: String(e?.message ?? e).slice(0, 500) })); }
    if (!stopped) timer = setTimeout(loop, everyMs);
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { stopped = true; clearTimeout(timer); });
  await loop();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(`blogSyndicateWorker: ${e?.message ?? e}`); process.exit(1); });
}
