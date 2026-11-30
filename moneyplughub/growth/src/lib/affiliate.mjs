// Affiliate tracking rules shared by the intake server, the blog worker and the control panel:
// tracked link URLs, which offers are approved for which traffic, conversions from the networks,
// and the numbers the panel shows. The store only holds rows; every decision is made here.

export const CLICK_TOKEN = /^[A-Za-z0-9_-]{22}$/;
export const CHANNELS = ["email", "content", "app"];
const NETWORK = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** The link people actually get: our /go/ URL, which counts the click and then forwards to the network. */
export const goUrl = (publicBaseUrl, clickToken) => `${publicBaseUrl}/go/${clickToken}`;

/** "network:id" keys approved for a channel: rows from offer_approvals plus the env allowlist. */
export function approvedKeys(approvalRows, channel, envList = []) {
  return new Set([...envList, ...approvalRows.filter(a => a.channel === channel).map(a => `${a.network}:${a.offer_external_id}`)]);
}

// Networks name the same three states many ways.
const STATUS = {
  approved: ["approved", "approve", "paid", "confirmed", "valid", "1", "a"],
  pending: ["pending", "new", "open", "received", "0", "p"],
  reversed: ["reversed", "rejected", "declined", "denied", "chargeback", "refunded", "cancelled", "canceled", "invalid", "fraud", "2", "r"],
};
export function parseStatus(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "approved";                                   // a bare postback means "a conversion happened"
  return Object.keys(STATUS).find(k => STATUS[k].includes(s)) ?? null;
}

export class ConversionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/**
 * Records what a network reported, once per (network, network_ref). A repeat with the same values
 * changes nothing; a later status (pending -> approved, approved -> reversed) updates the row.
 * The link's ledger status follows: 'converted', or 'reversed' when the network takes it back.
 */
export async function recordConversion(store, { network, clickToken, networkRef, amount, currency, status, source }) {
  network = String(network ?? "").trim().toLowerCase();
  if (!NETWORK.test(network)) throw new ConversionError("network", "network must be a short lowercase name like maxbounty");
  if (!CLICK_TOKEN.test(String(clickToken ?? ""))) throw new ConversionError("click", "click must be the 22-character click token we issued");
  const st = parseStatus(status);
  if (!st) throw new ConversionError("status", `status "${String(status).slice(0, 40)}" isn't one we recognise (use approved, pending or reversed)`);
  const amt = amount === undefined || amount === null || amount === "" ? 0 : Number(amount);
  if (!Number.isFinite(amt) || amt < 0 || amt > 1e7) throw new ConversionError("amount", "amount must be a number of zero or more");
  const cur = String(currency || "USD").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(cur)) throw new ConversionError("currency", "currency must be a three-letter code like USD");
  const link = await store.ledgerByToken(clickToken);
  if (!link) throw new ConversionError("unknown_click", "No link was issued with that click token.");
  if (link.network !== network) throw new ConversionError("network_mismatch", "That click token belongs to a different network.");
  // Without the network's own transaction id, one conversion per click and status is the best we can do.
  const ref = String(networkRef ?? "").trim().slice(0, 200) || `${clickToken}:${st}`;

  const row = { ledger_id: link.id, click_token: clickToken, network, network_ref: ref, offer_external_id: link.offer_external_id, channel: link.channel, amount: Math.round(amt * 100) / 100, currency: cur, status: st, source };
  let conversion = await store.insertConversion(row), created = Boolean(conversion), changed = created;
  if (!conversion) {
    const existing = await store.findConversion(network, ref);
    if (existing.status !== row.status || Number(existing.amount) !== row.amount || existing.currency !== row.currency) {
      conversion = await store.updateConversion(existing.id, { status: row.status, amount: row.amount, currency: row.currency });
      changed = true;
    } else conversion = existing;
  }
  if (changed) await store.setLedgerStatus(link.id, st === "reversed" ? "reversed" : "converted");
  return { conversion, created, changed };
}

/** CSV from a network's report: click,amount,status,ref[,currency][,network]. A header row is optional. */
export function parseConversionCsv(text, defaultNetwork) {
  const rows = [], errors = [];
  const lines = String(text ?? "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length > 5000) return { rows, errors: [{ line: 0, error: "Import at most 5,000 rows at a time." }] };
  lines.forEach((line, i) => {
    const cells = line.split(",").map(c => c.trim().replace(/^"(.*)"$/, "$1"));
    if (i === 0 && /click/i.test(cells[0])) return;           // header
    const [clickToken, amount, status, networkRef, currency, network] = cells;
    if (!clickToken) { errors.push({ line: i + 1, error: "missing click token" }); return; }
    rows.push({ line: i + 1, clickToken, amount, status, networkRef, currency: currency || undefined, network: network || defaultNetwork });
  });
  return { rows, errors };
}

/**
 * Per-offer numbers for the panel. links: ledger rows; conversions: conversion rows; offers: the catalog.
 * EPC (earnings per click) and conversion rate use approved conversions only.
 */
export function offerStats({ links, conversions, offers = [] }) {
  const by = new Map();
  const get = (network, id, title) => {
    const key = `${network}:${id}`;
    if (!by.has(key)) by.set(key, { key, network, externalId: id, title: title ?? id, issued: 0, clicks: 0, clickedLinks: 0, byChannel: {}, byTask: {}, approved: 0, pending: 0, reversed: 0, revenue: 0, pendingRevenue: 0 });
    const s = by.get(key);
    if (title && s.title === id) s.title = title;
    return s;
  };
  for (const o of offers) get(o.network, o.externalId, o.title);
  for (const l of links) {
    const s = get(l.network, l.offer_external_id, l.offer_title);
    s.issued += 1; s.clicks += l.click_count || 0; if (l.click_count) s.clickedLinks += 1;
    const ch = (s.byChannel[l.channel] ||= { issued: 0, clicks: 0 }); ch.issued += 1; ch.clicks += l.click_count || 0;
    if (l.app_task) { const t = (s.byTask[l.app_task] ||= { issued: 0, clicks: 0 }); t.issued += 1; t.clicks += l.click_count || 0; }
  }
  for (const c of conversions) {
    const s = get(c.network, c.offer_external_id);
    s[c.status] += 1;
    if (c.status === "approved") s.revenue += Number(c.amount);
    if (c.status === "pending") s.pendingRevenue += Number(c.amount);
  }
  const round = n => Math.round(n * 100) / 100;
  return [...by.values()].map(s => ({
    ...s, revenue: round(s.revenue), pendingRevenue: round(s.pendingRevenue),
    conversionRate: s.clickedLinks ? round((100 * s.approved) / s.clickedLinks) : null,      // % of clicked links that converted
    epc: s.clicks ? round(s.revenue / s.clicks) : null,
  })).sort((a, b) => b.revenue - a.revenue || b.clicks - a.clicks || a.key.localeCompare(b.key));
}
