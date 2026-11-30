// The three emails. Each is built as a list of blocks and rendered twice (plain text and HTML) so
// the two versions cannot drift apart. Every email ends with the postal address, why it was sent,
// and an unsubscribe link; any email carrying an affiliate link carries the disclosure next to it.
import { DISCLOSURE } from "./offers.mjs";
import { goUrl } from "./affiliate.mjs";

const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const TIER = { prototype: "prototype / one-off", small_batch: "small batch", production: "production run", enterprise: "high-volume production" };

const p = text => ({ kind: "p", text });
const h = text => ({ kind: "h", text });
const link = (label, url) => ({ kind: "link", label, url });
const mono = rows => ({ kind: "mono", rows });

// The link goes through our /go/ URL, which counts the click and forwards to the network.
function affiliateBlocks(row, lead, cfg) {
  if (!row || !lead.consent_marketing) return [];
  return [h("A tool worth a look"), link(row.offer_title, goUrl(cfg.publicBaseUrl, row.click_token)), p(DISCLOSURE)];
}

const BODY = {
  0({ lead, cfg, ledgerRow }) {
    const sig = lead.profile_signature;
    return {
      subject: `Your ${cfg.brand} request is recorded`,
      blocks: [
        p(`Hi${lead.name ? " " + lead.name : ""},`),
        p(`We have your request and filed it as: ${TIER[lead.tier]}${lead.precision_work ? ", tight-tolerance work" : ""}.`),
        h("Verification receipt"),
        p("The record of your request is signed (ECDSA P-256), so you can check later that it has not been altered:"),
        mono([["Record", lead.id], ["SHA-256", sig.digest], ["Key id", sig.kid], ["Public key", `${cfg.publicBaseUrl}/.well-known/alpp-key.json`]]),
        ...(lead.preview_url ? [h("Your blueprint preview"), link("Open the preview", lead.preview_url)] : []),
        ...affiliateBlocks(ledgerRow, lead, cfg),
      ],
    };
  },
  1({ lead, cfg, ledgerRow }) {
    return {
      subject: `How ${cfg.brand} checks a toolpath before it reaches the machine`,
      blocks: [
        p(`Hi${lead.name ? " " + lead.name : ""},`),
        p("Most crashes are decided long before the spindle starts: a retract that is too short, a work offset from the last job, a tool that is longer than the program thinks."),
        h("What happens to your program first"),
        p(`${cfg.brand} checks what the G-code will actually do against what the part was meant to be, before a single line is streamed. Moves that leave the stock envelope or cut where the model has no material are flagged while they are still cheap to fix.`),
        h("What runs is what was checked"),
        p("The validated program is signed. The machine session streams that signed artifact, so a file edited after validation does not get streamed as if it had passed."),
        p("No check removes the need for a dry run on a new setup. It does mean the dry run is confirming, not discovering."),
        ...affiliateBlocks(ledgerRow, lead, cfg),
      ],
    };
  },
  2({ lead, cfg, ledgerRow }) {
    return {
      subject: cfg.batchOfferText ? `Batch pricing for your ${TIER[lead.tier]} job` : `Ready to run your ${TIER[lead.tier]} job?`,
      blocks: [
        p(`Hi${lead.name ? " " + lead.name : ""},`),
        p("This is the last email in this series."),
        ...(cfg.batchOfferText ? [h("Batch pricing"), p(cfg.batchOfferText)] : []),
        ...(cfg.sessionUrl ? [h("Run it live"), p("Start a streaming session from your browser and watch the job run against the validated program."), link("Start a session", cfg.sessionUrl)] : []),
        ...affiliateBlocks(ledgerRow, lead, cfg),
        p("Reply to this email if you want to talk through the job with a person."),
      ],
    };
  },
};

function footer({ lead, cfg, unsubUrl, node }) {
  const why = node === 0
    ? `You are receiving this because you submitted a request to ${cfg.brand} (${lead.consent_source}).`
    : `You are receiving this because you asked to hear from ${cfg.brand} when you submitted your request (${lead.consent_source}).`;
  return [p(why), link("Unsubscribe", unsubUrl), p(`${cfg.brand} · ${cfg.postalAddress}`)];
}

const toText = blocks => blocks.map(b =>
  b.kind === "h" ? `\n${b.text.toUpperCase()}`
  : b.kind === "link" ? `${b.label}: ${b.url}`
  : b.kind === "mono" ? b.rows.map(([k, v]) => `  ${k}: ${v}`).join("\n")
  : b.text).join("\n\n");

const toHtml = blocks => blocks.map(b =>
  b.kind === "h" ? `<h2 style="font-size:16px;margin:24px 0 8px">${esc(b.text)}</h2>`
  : b.kind === "link" ? `<p style="margin:0 0 12px"><a href="${esc(b.url)}">${esc(b.label)}</a></p>`
  : b.kind === "mono" ? `<table style="font-family:ui-monospace,Consolas,monospace;font-size:12px;margin:0 0 12px">${b.rows.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#555">${esc(k)}</td><td style="word-break:break-all">${esc(v)}</td></tr>`).join("")}</table>`
  : `<p style="margin:0 0 12px">${esc(b.text)}</p>`).join("\n");

export function renderEmail(node, ctx) {
  const build = BODY[node];
  if (!build) throw new Error(`There is no email for funnel node ${node}`);
  const { subject, blocks } = build(ctx);
  const foot = footer({ ...ctx, node });
  return {
    subject,
    text: `${toText(blocks)}\n\n--\n${toText(foot)}\n`,
    html: `<!doctype html><html><body style="font-family:system-ui,Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#111;max-width:560px;margin:0 auto;padding:16px">\n${toHtml(blocks)}\n<hr style="border:0;border-top:1px solid #ddd;margin:24px 0 12px">\n<div style="font-size:12px;color:#555">${toHtml(foot)}</div>\n</body></html>`,
    hasAffiliateLink: Boolean(ctx.ledgerRow) && blocks.some(b => b.kind === "link" && b.url === goUrl(ctx.cfg.publicBaseUrl, ctx.ledgerRow.click_token)),
  };
}
