// Behavioural email funnel: an event-driven state machine over the `funnel_state` table.
//
//   node 0  at once     verification receipt (+ blueprint preview)   sent to every lead: it answers their request
//   node 1  +24 hours   how a toolpath is checked before it runs     marketing consent only
//   node 2  +72 hours   batch pricing / start a live session         marketing consent only
//
// One row per (lead, node):  pending -> sending -> sent
//                                          |-> pending   (retryable failure, due_at pushed out exponentially)
//                                          |-> dead      (permanent failure, or MAX_ATTEMPTS used up)
//                            pending/sending -> cancelled (unsubscribe, bounce or complaint)
//
// A step is taken with a lease (claim_due_funnel_steps, SKIP LOCKED). If this process dies mid-send
// the lease runs out and another tick takes the step; the provider idempotency key (the step id)
// stops that second attempt from sending a second copy.
//
// Run:  node src/funnelOrchestrator.mjs          (loops until SIGTERM)
//       node src/funnelOrchestrator.mjs --once   (one tick, then exit)
import { pathToFileURL } from "node:url";
import { bool, httpsUrl, int, need, opt } from "./lib/config.mjs";
import { backoffMs, fetchRetry, HttpRetryError } from "./lib/http.mjs";
import { unsubToken } from "./lib/provenance.mjs";
import { renderEmail } from "./lib/templates.mjs";

const HOUR = 3600e3;
export const NODES = [
  { node: 0, delayMs: 0, marketing: false },
  { node: 1, delayMs: 24 * HOUR, marketing: true },
  { node: 2, delayMs: 72 * HOUR, marketing: true },
];

/** The funnel rows a new lead starts with. No marketing consent: the receipt and nothing after it. */
export function planSteps(lead, nowMs) {
  return NODES.filter(n => !n.marketing || lead.consent_marketing)
    .map(n => ({ lead_id: lead.id, node: n.node, due_at: new Date(nowMs + n.delayMs).toISOString() }));
}

/** How long a failed step waits before its next try: 1 min, 2, 4, ... capped at 6 hours, jittered. */
export const retryDelayMs = (attempts, random = Math.random) => backoffMs(Math.max(0, attempts - 1), { baseMs: 60e3, capMs: 6 * HOUR, random });

export class MailError extends Error {
  constructor(message, { retryable, status = 0 }) { super(message); this.retryable = retryable; this.status = status; }
}

/** Resend, over its HTTP API. Retries in-process on network errors, 429 and 5xx; anything else is permanent. */
export function createResendMailer({ apiKey, from, replyTo, fetchImpl, sleep, retries = 3 }) {
  return {
    async send({ to, subject, html, text, headers, idempotencyKey }) {
      let res;
      try {
        res = await fetchRetry("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
          body: JSON.stringify({ from, to: [to], subject, html, text, headers, ...(replyTo ? { reply_to: replyTo } : {}) }),
        }, { fetchImpl, sleep, retries });
      } catch (e) {
        throw new MailError(e instanceof HttpRetryError ? e.message : `mail request failed: ${e?.message ?? e}`, { retryable: true, status: e?.status ?? 0 });
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new MailError(`Resend rejected the email (HTTP ${res.status}): ${String(body?.message ?? body?.name ?? "no reason given").slice(0, 300)}`, { retryable: false, status: res.status });
      if (!body?.id) throw new MailError("Resend answered without a message id", { retryable: true, status: res.status });
      return { id: String(body.id) };
    },
  };
}

export function createOrchestrator({ store, mailer, cfg, now = () => Date.now(), random = Math.random, log = console.log }) {
  const say = (event, fields) => log(JSON.stringify({ at: new Date(now()).toISOString(), svc: "funnel", event, ...fields }));

  async function deliver(step) {
    const lead = await store.getLead(step.lead_id);
    if (!lead || lead.unsubscribed_at) {
      await store.updateStep(step.id, { status: "cancelled", lease_until: null, last_error: lead ? `suppressed: ${lead.suppressed_reason}` : "lead no longer exists" });
      return "cancelled";
    }
    const ledgerRow = lead.consent_marketing ? (await store.ledgerFor({ leadId: lead.id })).find(r => r.funnel_node === step.node) ?? null : null;
    const unsubUrl = `${cfg.publicBaseUrl}/unsubscribe?t=${encodeURIComponent(unsubToken(cfg.unsubSecret, lead.id))}`;
    const mail = renderEmail(step.node, { lead, cfg, ledgerRow, unsubUrl });

    try {
      const { id } = await mailer.send({
        to: lead.email, subject: mail.subject, html: mail.html, text: mail.text, idempotencyKey: `funnel-${step.id}`,
        headers: { "List-Unsubscribe": `<${unsubUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      });
      const kept = await store.updateStep(step.id, { status: "sent", sent_at: new Date(now()).toISOString(), lease_until: null, provider_message_id: id, last_error: null });
      if (mail.hasAffiliateLink) await store.markLedgerSent([ledgerRow.id]);
      say("sent", { step: step.id, lead: lead.id, node: step.node, message: id, ...(kept ? {} : { note: "step was cancelled while the email was in flight" }) });
      return "sent";
    } catch (e) {
      const permanent = e instanceof MailError && !e.retryable;
      const error = String(e?.message ?? e).slice(0, 500);
      if (permanent || step.attempts >= cfg.maxAttempts) {
        await store.updateStep(step.id, { status: "dead", lease_until: null, last_error: error });
        say("dead", { step: step.id, lead: lead.id, node: step.node, attempts: step.attempts, error });
        return "dead";
      }
      const dueAt = new Date(now() + retryDelayMs(step.attempts, random)).toISOString();
      await store.updateStep(step.id, { status: "pending", lease_until: null, due_at: dueAt, last_error: error });
      say("retry", { step: step.id, lead: lead.id, node: step.node, attempts: step.attempts, next: dueAt, error });
      return "retried";
    }
  }

  return {
    /** Claim what is due and send it. One bad step never stops the rest. */
    async tick() {
      const totals = { claimed: 0, sent: 0, retried: 0, dead: 0, cancelled: 0, errors: 0 };
      const steps = await store.claimDueSteps(cfg.batchSize, cfg.leaseSeconds);
      totals.claimed = steps.length;
      for (const step of steps) {
        try { totals[await deliver(step)]++; }
        catch (e) { totals.errors++; say("step_error", { step: step.id, error: String(e?.message ?? e).slice(0, 500) }); }   // lease expiry will retry it
      }
      return totals;
    },
    async run({ signal, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
      say("started", { pollMs: cfg.pollMs, batchSize: cfg.batchSize });
      while (!signal?.aborted) {
        let busy = false;
        try { const t = await this.tick(); busy = t.claimed === cfg.batchSize; if (t.claimed) say("tick", t); }
        catch (e) { say("tick_error", { error: String(e?.message ?? e).slice(0, 500) }); }
        if (!busy && !signal?.aborted) {
          let wake;
          const aborted = new Promise(r => { wake = r; signal?.addEventListener("abort", r, { once: true }); });
          await Promise.race([sleep(cfg.pollMs), aborted]);       // a stop request does not wait out the poll interval
          signal?.removeEventListener("abort", wake);
        }
      }
      say("stopped", {});
    },
  };
}

/**
 * Apply one mail-provider webhook event (already signature-checked by the caller).
 * Hard bounces and complaints suppress the address for good and cancel what is still queued.
 */
export async function applyEmailEvent(store, { provider, eventId, type, messageId, to, detail = {} }) {
  const lead = to ? await store.findLeadByEmail(String(to).trim().toLowerCase()) : null;
  const fresh = await store.addEmailEvent({ lead_id: lead?.id ?? null, provider, provider_event_id: eventId, provider_message_id: messageId ?? null, type, detail });
  if (!fresh || !lead) return { logged: fresh, suppressed: false };
  const transient = /transient|temporary|soft/i.test(`${detail?.bounce?.type ?? ""} ${detail?.bounce?.subType ?? ""}`);
  const reason = type === "email.complained" ? "complaint" : type === "email.bounced" && !transient ? "bounce" : null;
  return { logged: true, suppressed: reason ? await store.suppressLead(lead.id, reason) : false };
}

export function mailConfig(env = process.env) {
  return {
    brand: opt(env, "BRAND_NAME", "Manufactor"),
    publicBaseUrl: httpsUrl(env, "PUBLIC_BASE_URL"),
    unsubSecret: need(env, "UNSUB_SECRET"),
    postalAddress: need(env, "MAIL_POSTAL_ADDRESS"),         // a physical address is a legal requirement for commercial email
    sessionUrl: httpsUrl(env, "MANUFACTOR_SESSION_URL", { required: false }),
    batchOfferText: opt(env, "BATCH_OFFER_TEXT", ""),
    maxAttempts: int(env, "FUNNEL_MAX_ATTEMPTS", 6, { min: 1, max: 20 }),
    batchSize: int(env, "FUNNEL_BATCH_SIZE", 20, { min: 1, max: 200 }),
    leaseSeconds: int(env, "FUNNEL_LEASE_SECONDS", 300, { min: 30, max: 3600 }),
    pollMs: int(env, "FUNNEL_POLL_MS", 30_000, { min: 1000, max: 3600e3 }),
  };
}

async function main() {
  const env = process.env;
  const cfg = mailConfig(env);
  if (cfg.unsubSecret.length < 32) throw new Error("UNSUB_SECRET must be at least 32 characters");
  const [{ createClient }, { createSupabaseStore }] = await Promise.all([import("@supabase/supabase-js"), import("./lib/store.mjs")]);
  const store = createSupabaseStore({ client: createClient(httpsUrl(env, "SUPABASE_URL"), need(env, "SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } }) });
  const mailer = createResendMailer({ apiKey: need(env, "RESEND_API_KEY"), from: need(env, "MAIL_FROM"), replyTo: opt(env, "MAIL_REPLY_TO", undefined) });
  const orchestrator = createOrchestrator({ store, mailer, cfg });

  if (process.argv.includes("--once") || bool(env, "FUNNEL_ONCE")) { console.log(JSON.stringify(await orchestrator.tick())); return; }
  const stop = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => stop.abort());
  await orchestrator.run({ signal: stop.signal });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(`funnelOrchestrator: ${e?.message ?? e}`); process.exit(1); });
}
