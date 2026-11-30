// The ledger the three services share. Two implementations with one contract:
//   createSupabaseStore — production, against the tables in schema.sql (service_role key)
//   createMemoryStore   — the same behaviour in memory, used by the tests
import { randomUUID } from "node:crypto";

export class StoreError extends Error {}
const must = ({ data, error }, what) => { if (error) throw new StoreError(`${what}: ${error.message}`); return data; };

export function createSupabaseStore({ client }) {
  const t = name => client.from(name);
  return {
    async upsertLead(row) {
      const { data, error } = await t("leads").insert(row).select().single();
      if (!error) return { lead: data, created: true };
      if (error.code !== "23505") throw new StoreError(`insert lead: ${error.message}`);
      return { lead: must(await t("leads").select().eq("email_norm", row.email_norm).single(), "load existing lead"), created: false };
    },
    async getLead(id) { return must(await t("leads").select().eq("id", id).maybeSingle(), "load lead"); },
    async findLeadByEmail(emailNorm) { return must(await t("leads").select().eq("email_norm", emailNorm).maybeSingle(), "find lead"); },
    async suppressLead(id, reason) {       // the trigger in schema.sql cancels what has not been sent
      const rows = must(await t("leads").update({ unsubscribed_at: new Date().toISOString(), suppressed_reason: reason }).eq("id", id).is("unsubscribed_at", null).select("id"), "suppress lead");
      return rows.length > 0;
    },
    async addFunnelSteps(rows) { if (rows.length) must(await t("funnel_state").upsert(rows, { onConflict: "lead_id,node", ignoreDuplicates: true }), "add funnel steps"); },
    async claimDueSteps(limit, leaseSeconds) { return must(await client.rpc("claim_due_funnel_steps", { p_limit: limit, p_lease_seconds: leaseSeconds }), "claim funnel steps") ?? []; },
    // Only a row this worker still holds ('sending') can be moved on, so a cancel that lands mid-send wins.
    async updateStep(id, patch) { return must(await t("funnel_state").update(patch).eq("id", id).eq("status", "sending").select("id"), "update funnel step").length > 0; },
    async addLedger(rows) { if (rows.length) must(await t("monetization_ledger").insert(rows), "add ledger rows"); },
    /** @param {{ leadId?: string, postSlug?: string }} by */
    async ledgerFor({ leadId, postSlug }) {
      const q = t("monetization_ledger").select();
      return must(await (leadId ? q.eq("lead_id", leadId) : q.eq("post_slug", postSlug)), "load ledger");
    },
    async markLedgerSent(ids) { if (ids.length) must(await t("monetization_ledger").update({ status: "sent" }).in("id", ids).eq("status", "issued"), "mark ledger sent"); },
    async addEmailEvent(row) {
      const { error } = await t("email_events").insert(row);
      if (error && error.code !== "23505") throw new StoreError(`log email event: ${error.message}`);
      return !error;                        // false: we had already seen this webhook delivery
    },
    async postsBySlug(slug) { return must(await t("syndicated_posts").select().eq("slug", slug), "load posts"); },
    async upsertPost(row) { return must(await t("syndicated_posts").upsert(row, { onConflict: "slug,platform" }).select().single(), "save post"); },

    // ---------- affiliate control panel (lib/affiliate.mjs holds the rules)
    async approvals() { return must(await t("offer_approvals").select(), "load approvals"); },
    async setApproval(row) { return must(await t("offer_approvals").upsert(row, { onConflict: "network,offer_external_id,channel" }).select().single(), "save approval"); },
    async removeApproval({ network, offer_external_id, channel }) {
      must(await t("offer_approvals").delete().eq("network", network).eq("offer_external_id", offer_external_id).eq("channel", channel), "remove approval");
    },
    /** Counts a click (atomically, in the database) and returns where the link goes, or null. */
    async recordClick(token) {
      const url = must(await client.rpc("record_ledger_click", { p_token: token }), "record click");
      return (Array.isArray(url) ? url[0] : url) ?? null;
    },
    async ledgerByToken(token) { return must(await t("monetization_ledger").select().eq("click_token", token).maybeSingle(), "load link"); },
    async setLedgerStatus(id, status) { must(await t("monetization_ledger").update({ status }).eq("id", id), "update link status"); },
    async findConversion(network, networkRef) { return must(await t("conversions").select().eq("network", network).eq("network_ref", networkRef).maybeSingle(), "find conversion"); },
    /** Inserts a conversion; returns null when (network, network_ref) already exists. */
    async insertConversion(row) {
      const { data, error } = await t("conversions").insert(row).select().single();
      if (!error) return data;
      if (error.code === "23505") return null;
      throw new StoreError(`record conversion: ${error.message}`);
    },
    async updateConversion(id, patch) { return must(await t("conversions").update(patch).eq("id", id).select().single(), "update conversion"); },
    async linksSince(sinceIso) {
      return must(await t("monetization_ledger").select("network,offer_external_id,offer_title,channel,app_task,click_count,status,created_at").gte("created_at", sinceIso), "load links");
    },
    async conversionsSince(sinceIso) { return must(await t("conversions").select().gte("received_at", sinceIso).order("received_at", { ascending: false }), "load conversions"); },
  };
}

export function createMemoryStore({ now = () => Date.now() } = {}) {
  const leads = new Map(), steps = new Map(), ledger = [], events = new Map(), posts = new Map(), approvals = new Map(), conversions = [];
  const iso = () => new Date(now()).toISOString();
  return {
    _dump: () => ({ leads: [...leads.values()], steps: [...steps.values()], ledger, events: [...events.values()], posts: [...posts.values()], approvals: [...approvals.values()], conversions }),
    async upsertLead(row) {
      const existing = [...leads.values()].find(l => l.email_norm === row.email_norm);
      if (existing) return { lead: existing, created: false };
      const lead = { unsubscribed_at: null, suppressed_reason: null, created_at: iso(), updated_at: iso(), ...row };
      leads.set(lead.id, lead);
      return { lead, created: true };
    },
    async getLead(id) { return leads.get(id) ?? null; },
    async findLeadByEmail(emailNorm) { return [...leads.values()].find(l => l.email_norm === emailNorm) ?? null; },
    async suppressLead(id, reason) {
      const lead = leads.get(id);
      if (!lead || lead.unsubscribed_at) return false;
      Object.assign(lead, { unsubscribed_at: iso(), suppressed_reason: reason });
      for (const s of steps.values()) if (s.lead_id === id && (s.status === "pending" || s.status === "sending")) Object.assign(s, { status: "cancelled", lease_until: null });
      return true;
    },
    async addFunnelSteps(rows) {
      for (const r of rows) {
        if ([...steps.values()].some(s => s.lead_id === r.lead_id && s.node === r.node)) continue;
        const id = randomUUID();
        steps.set(id, { id, status: "pending", attempts: 0, lease_until: null, provider_message_id: null, last_error: null, sent_at: null, ...r });
      }
    },
    async claimDueSteps(limit, leaseSeconds) {
      const t = now();
      const due = [...steps.values()]
        .filter(s => (s.status === "pending" && Date.parse(s.due_at) <= t) || (s.status === "sending" && Date.parse(s.lease_until) < t))
        .sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at)).slice(0, limit);
      for (const s of due) Object.assign(s, { status: "sending", attempts: s.attempts + 1, lease_until: new Date(t + Math.max(leaseSeconds, 30) * 1000).toISOString() });
      return due.map(s => ({ ...s }));
    },
    async updateStep(id, patch) {
      const s = steps.get(id);
      if (!s || s.status !== "sending") return false;
      Object.assign(s, patch);
      return true;
    },
    async addLedger(rows) {
      for (const r of rows) {
        if (ledger.some(l => l.click_token === r.click_token)) throw new StoreError("add ledger rows: duplicate click_token");
        ledger.push({ id: randomUUID(), status: "issued", click_count: 0, first_clicked_at: null, last_clicked_at: null, app_task: null, created_at: iso(), ...r });
      }
    },
    /** @param {{ leadId?: string, postSlug?: string }} by */
    async ledgerFor({ leadId, postSlug }) { return ledger.filter(l => (leadId ? l.lead_id === leadId : l.post_slug === postSlug)); },
    async markLedgerSent(ids) { for (const l of ledger) if (ids.includes(l.id) && l.status === "issued") l.status = "sent"; },
    async addEmailEvent(row) {
      const k = `${row.provider}:${row.provider_event_id}`;
      if (events.has(k)) return false;
      events.set(k, { id: randomUUID(), created_at: iso(), ...row });
      return true;
    },
    async postsBySlug(slug) { return [...posts.values()].filter(p => p.slug === slug); },
    async upsertPost(row) {
      const k = `${row.slug}:${row.platform}`;
      const saved = { id: posts.get(k)?.id ?? randomUUID(), ...posts.get(k), ...row };
      posts.set(k, saved);
      return saved;
    },

    // ---------- affiliate control panel
    async approvals() { return [...approvals.values()].map(a => ({ ...a })); },
    async setApproval(row) {
      const k = `${row.network}:${row.offer_external_id}:${row.channel}`;
      const saved = { tasks: [], note: null, approved_at: approvals.get(k)?.approved_at ?? iso(), ...row };
      approvals.set(k, saved);
      return { ...saved };
    },
    async removeApproval({ network, offer_external_id, channel }) { approvals.delete(`${network}:${offer_external_id}:${channel}`); },
    async recordClick(token) {
      const l = ledger.find(x => x.click_token === token);
      if (!l) return null;
      l.click_count += 1; l.first_clicked_at ??= iso(); l.last_clicked_at = iso();
      return l.tracking_url;
    },
    async ledgerByToken(token) { return ledger.find(x => x.click_token === token) ?? null; },
    async setLedgerStatus(id, status) { const l = ledger.find(x => x.id === id); if (l) l.status = status; },
    async findConversion(network, networkRef) { return conversions.find(c => c.network === network && c.network_ref === networkRef) ?? null; },
    async insertConversion(row) {
      if (conversions.some(c => c.network === row.network && c.network_ref === row.network_ref)) return null;
      const saved = { id: randomUUID(), received_at: iso(), updated_at: iso(), ...row };
      conversions.push(saved);
      return { ...saved };
    },
    async updateConversion(id, patch) { const c = conversions.find(x => x.id === id); Object.assign(c, patch, { updated_at: iso() }); return { ...c }; },
    async linksSince(sinceIso) { return ledger.filter(l => l.created_at >= sinceIso).map(l => ({ ...l })); },
    async conversionsSince(sinceIso) { return conversions.filter(c => c.received_at >= sinceIso).sort((a, b) => b.received_at.localeCompare(a.received_at)).map(c => ({ ...c })); },
  };
}
