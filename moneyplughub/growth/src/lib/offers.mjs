// Picks affiliate offers out of the catalog that moneyplughub-engine's OfferIngestionAgent keeps in
// SQLite (table `offers`, migration v3), and mints the per-link click token.
//
// Nothing is promoted unless it is on the allowlist. CPA networks approve each campaign per traffic
// type (email, content, ...), and sending unapproved email traffic is the usual way to lose an
// account, so "it is in the feed" is not treated as permission to mail it.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const DISCLOSURE = "Paid referral link — we earn a commission if you sign up.";   // same wording as moneyplughub-engine

const words = v => String(v ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const parseList = s => { try { const a = JSON.parse(s); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };

export function intentKeywords({ tier, precision, specs = {} }) {
  const k = new Set(["manufacturing", "cnc", "cad", "cam", "engineering", "machining", "tools", "hardware", "software", "industrial", "b2b"]);
  for (const w of [...words(specs.process), ...words(specs.material)]) k.add(w);
  if (tier === "prototype") ["prototyping", "maker", "3d", "printing"].forEach(w => k.add(w));
  if (tier === "production" || tier === "enterprise") ["automation", "erp", "supply", "logistics"].forEach(w => k.add(w));
  if (precision) ["metrology", "inspection", "precision"].forEach(w => k.add(w));
  return k;
}

/**
 * @param {{ dbPath: string, allowlist: { email: string[], content: string[] }, subIdParam?: string }} o
 *   allowlist entries are "network:external_id", one list per traffic type.
 */
export function createOfferCatalog({ dbPath, allowlist, subIdParam = "s2" }) {
  const allowed = { email: new Set(allowlist.email), content: new Set(allowlist.content) };

  function activeOffers() {
    if (!dbPath || !existsSync(dbPath)) return [];
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      // No catalog yet (the offer feed has never been ingested) means no offers, not a failed intake.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'offers'").get()) return [];
      return db.prepare("SELECT network, external_id, title, payout_amount, currency, tracking_url, verticals, geo_restrictions FROM offers WHERE is_active = 1").all()
        .map(r => ({ network: r.network, externalId: String(r.external_id), title: r.title, payoutAmount: Number(r.payout_amount), currency: r.currency, trackingUrl: r.tracking_url, verticals: parseList(r.verticals), geo: parseList(r.geo_restrictions).map(c => c.toUpperCase()) }));
    } finally { db.close(); }
  }

  return {
    /** Every active offer in the catalog, approved or not (for the control panel). */
    all: () => activeOffers(),
    /** The env allowlist for a channel, as "network:id" keys. */
    envAllowlist: channel => [...(allowed[channel] ?? [])],
    /**
     * Offers approved for this channel, legal in this country, best match for the intent first.
     * approved: extra "network:id" keys from the offer_approvals table, on top of the env allowlist.
     */
    select({ channel, country, intent, limit = 3, approved }) {
      const want = intent instanceof Set ? intent : new Set(intent ?? []);
      return activeOffers()
        .filter(o => allowed[channel]?.has(`${o.network}:${o.externalId}`) || approved?.has(`${o.network}:${o.externalId}`))
        .filter(o => { try { return new URL(o.trackingUrl).protocol === "https:"; } catch { return false; } })
        .filter(o => o.geo.length === 0 || (country && o.geo.includes(country)))      // geo-limited offers need a known country
        .map(o => ({ ...o, score: o.verticals.flatMap(words).filter(w => want.has(w)).length }))
        .sort((a, b) => b.score - a.score || b.payoutAmount - a.payoutAmount || a.externalId.localeCompare(b.externalId))
        .slice(0, limit);
    },
    /** A fresh 128-bit token and the tracking URL that carries it. The token holds no personal data. */
    issue(offer) {
      const clickToken = randomBytes(16).toString("base64url");
      let trackingUrl;
      if (/\{clickid\}/i.test(offer.trackingUrl) || /%7Bclickid%7D/i.test(offer.trackingUrl)) {
        trackingUrl = offer.trackingUrl.replace(/\{clickid\}|%7Bclickid%7D/gi, clickToken);
      } else {
        const u = new URL(offer.trackingUrl);
        u.searchParams.set(subIdParam, clickToken);
        trackingUrl = u.toString();
      }
      return { clickToken, trackingUrl };
    },
  };
}

/**
 * The ledger row for one issued link, signed so the record can be checked later.
 * @param {{ offer: any, link: { clickToken: string, trackingUrl: string }, signer: { sign(payload: unknown): object }, channel: "email" | "content" | "app",
 *           leadId?: string | null, postSlug?: string | null, funnelNode?: number | null, appTask?: string | null, issuedAt: string }} o
 */
export function ledgerRow({ offer, link, signer, channel, leadId = null, postSlug = null, funnelNode = null, appTask = null, issuedAt }) {
  const payload = { v: 1, kind: "affiliate_link", leadId, postSlug, channel, funnelNode, ...(appTask ? { appTask } : {}), network: offer.network, offerExternalId: offer.externalId, clickToken: link.clickToken, issuedAt };
  return {
    ...(appTask ? { app_task: appTask } : {}),
    lead_id: leadId, post_slug: postSlug, channel, funnel_node: funnelNode, network: offer.network, offer_external_id: offer.externalId, offer_title: offer.title,
    click_token: link.clickToken, tracking_url: link.trackingUrl, payout_amount: Math.round(offer.payoutAmount * 100) / 100, currency: offer.currency || "USD",
    signature: { ...signer.sign(payload), payload },
  };
}
