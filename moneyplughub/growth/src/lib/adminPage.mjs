// The affiliate control panel: one self-contained page (no build step, no external scripts). The
// script runs under a per-response CSP nonce and talks only to /api/admin/* on the same origin.
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const STYLE = `
  :root { color-scheme: light dark; --bg:#f6f7f8; --panel:#fff; --ink:#15191c; --muted:#5d6870; --line:#dde2e6; --accent:#1d7a63; --warn:#a4541b; --bad:#a32b2b; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1316; --panel:#171d21; --ink:#e7ecef; --muted:#93a0a8; --line:#2a3338; --accent:#5cb9a4; --warn:#e0a060; --bad:#ef7d7d; } }
  * { box-sizing: border-box; } body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.5 system-ui,Segoe UI,Arial,sans-serif; }
  main { max-width:1180px; margin:0 auto; padding:20px 16px 60px; } h1 { font-size:22px; margin:0 0 4px; } h2 { font-size:16px; margin:0 0 10px; }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:16px; margin:16px 0; overflow-x:auto; }
  .muted { color:var(--muted); } .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:10px; }
  .kpi { border:1px solid var(--line); border-radius:8px; padding:10px; } .kpi b { display:block; font-size:20px; }
  table { border-collapse:collapse; width:100%; } th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top; white-space:nowrap; }
  th { font-size:12px; color:var(--muted); font-weight:600; } td.num { text-align:right; font-variant-numeric:tabular-nums; }
  label.tog { display:inline-flex; gap:4px; align-items:center; margin-right:10px; } input[type=text], textarea, input[type=password] { font:inherit; padding:6px 8px; border:1px solid var(--line); border-radius:6px; background:transparent; color:inherit; }
  textarea { width:100%; min-height:90px; font-family:ui-monospace,Consolas,monospace; font-size:12px; }
  button { font:inherit; padding:6px 12px; border-radius:6px; border:1px solid var(--line); background:var(--panel); color:inherit; cursor:pointer; } button.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
  code, .mono { font-family:ui-monospace,Consolas,monospace; font-size:12px; word-break:break-all; white-space:normal; }
  .tag { font-size:11px; padding:1px 6px; border-radius:999px; border:1px solid var(--line); } .ok { color:var(--accent); } .warn { color:var(--warn); } .bad { color:var(--bad); }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; } .err { color:var(--bad); }
  @media (max-width:600px) { th, td { white-space:normal; } }`;

const shell = (brand, title, nonce, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} · ${esc(brand)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;

export function loginPage({ brand, error = "" }) {
  return shell(brand, "Affiliate control panel", "", `
    <h1>Affiliate control panel</h1><p class="muted">Sign in with the admin token (ADMIN_TOKEN in the server's .env).</p>
    <form class="panel" method="post" action="/admin/login" style="max-width:420px">
      <label>Admin token<br><input type="password" name="token" autocomplete="current-password" required style="width:100%;margin-top:4px"></label>
      ${error ? `<p class="err">${esc(error)}</p>` : ""}
      <p><button class="primary">Sign in</button></p>
    </form>`);
}

export function panelPage({ brand, nonce }) {
  return shell(brand, "Affiliate control panel", nonce, `
    <div class="row" style="justify-content:space-between"><div><h1>Affiliate control panel</h1><p class="muted" id="sub">Loading…</p></div>
      <form method="post" action="/admin/logout"><button>Sign out</button></form></div>
    <div id="app"></div>
    <script nonce="${esc(nonce)}">${CLIENT}</script>`);
}

// Runs in the browser. Kept as plain ES2020 with no dependencies.
const CLIENT = `
const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money = (n, cur = "USD") => n == null ? "–" : new Intl.NumberFormat(undefined, { style: "currency", currency: cur }).format(n);
const pct = n => n == null ? "–" : n + "%";
let days = 30, data = null, note = "";
async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { "content-type": "application/json", "x-growth-admin": "1" }, body: body ? JSON.stringify(body) : undefined });
  const out = await res.json().catch(() => ({}));
  if (res.status === 401) { location.href = "/admin"; throw new Error("signed out"); }
  if (!res.ok) throw new Error(out.error || "HTTP " + res.status);
  return out;
}
async function load() { data = await api("GET", "/api/admin/overview?days=" + days); render(); }
function approvalCell(o, ch) {
  const a = o.approvals[ch];
  const env = a.envAllowlisted ? ' <span class="tag" title="Also allowed by the CPA_' + ch.toUpperCase() + '_ALLOWLIST env variable">env</span>' : "";
  return '<label class="tog"><input type="checkbox" data-approve="' + esc(o.key) + '|' + ch + '" ' + (a.approved ? "checked" : "") + '>' + ch + '</label>' + env;
}
function render() {
  const t = data.totals;
  $("#sub").textContent = "Last " + data.days + " days · " + data.offers.length + " offers in the catalog";
  $("#app").innerHTML =
    '<div class="panel"><div class="row" style="justify-content:space-between"><h2>Totals</h2><span>Period: ' + [7, 30, 90, 365].map(d => '<button data-days="' + d + '"' + (d === days ? ' class="primary"' : "") + '>' + d + ' days</button>').join(" ") + '</span></div>' +
    '<div class="kpis">' + [["Links issued", t.issued], ["Clicks", t.clicks], ["Approved conversions", t.approved], ["Pending", t.pending], ["Revenue (approved)", money(t.revenue)], ["Pending revenue", money(t.pendingRevenue)], ["EPC", t.epc == null ? "–" : money(t.epc)], ["Reversed", t.reversed]]
      .map(([k, v]) => '<div class="kpi"><span class="muted">' + k + '</span><b>' + v + '</b></div>').join("") + '</div></div>' +
    '<div class="panel"><h2>Offers</h2><p class="muted">Tick the traffic each network has approved an offer for. Unapproved offers are never sent. App offers show on the MoneyPlugHub tasks you list.</p>' +
    '<table><thead><tr><th>Offer</th><th>Approved for</th><th>App tasks</th><th class="num">Payout</th><th class="num">Links</th><th class="num">Clicks</th><th class="num">Conv.</th><th class="num">Conv. rate</th><th class="num">Revenue</th><th class="num">EPC</th></tr></thead><tbody>' +
    data.offers.map(o => '<tr><td><b>' + esc(o.title) + '</b><br><span class="muted mono">' + esc(o.key) + '</span>' + (o.geo.length ? '<br><span class="muted">only ' + esc(o.geo.join(", ")) + '</span>' : "") + '</td>' +
      '<td>' + ["email", "content", "app"].map(ch => approvalCell(o, ch)).join("<br>") + '</td>' +
      '<td><input type="text" size="22" placeholder="task_weekly_011, …" data-tasks="' + esc(o.key) + '" value="' + esc(o.approvals.app.tasks.join(", ")) + '" ' + (o.approvals.app.approved ? "" : "disabled") + '></td>' +
      '<td class="num">' + money(o.payoutAmount, o.currency) + '</td><td class="num">' + o.stats.issued + '</td><td class="num">' + o.stats.clicks + '</td><td class="num">' + o.stats.approved + (o.stats.pending ? ' <span class="muted">+' + o.stats.pending + '</span>' : "") + '</td>' +
      '<td class="num">' + pct(o.stats.conversionRate) + '</td><td class="num">' + money(o.stats.revenue) + '</td><td class="num">' + (o.stats.epc == null ? "–" : money(o.stats.epc)) + '</td></tr>').join("") +
    '</tbody></table>' + (data.offers.length ? "" : '<p class="muted">The catalog is empty. Run moneyplughub-engine\\'s offer ingestion, and check MPH_ENGINE_DB points at its database.</p>') + '</div>' +
    '<div class="panel"><h2>Recent conversions</h2>' + (data.conversions.length ? '<table><thead><tr><th>When</th><th>Offer</th><th>Channel</th><th>Status</th><th class="num">Amount</th><th>Network ref</th><th>Source</th></tr></thead><tbody>' +
      data.conversions.map(c => '<tr><td>' + new Date(c.received_at).toLocaleString() + '</td><td class="mono">' + esc(c.network + ":" + c.offer_external_id) + '</td><td>' + esc(c.channel) + '</td><td class="' + (c.status === "approved" ? "ok" : c.status === "reversed" ? "bad" : "warn") + '">' + esc(c.status) + '</td><td class="num">' + money(Number(c.amount), c.currency) + '</td><td class="mono">' + esc(c.network_ref) + '</td><td>' + esc(c.source) + '</td></tr>').join("") +
      '</tbody></table>' : '<p class="muted">None yet. They arrive by postback or CSV import.</p>') + '</div>' +
    '<div class="panel"><h2>Postback URL</h2><p class="muted">Give each network this URL, with its own macros for the click id, transaction id, payout and status. ' + (data.postbackConfigured ? "" : '<b class="warn">POSTBACK_SECRET isn\\'t set, so postbacks are refused.</b>') + '</p>' +
      '<p class="mono">' + esc(data.postbackTemplate) + '</p><p class="muted">Replace &lt;network&gt; with the network name used in the catalog, and keep the token secret.</p></div>' +
    '<div class="panel"><h2>Import conversions (CSV)</h2><p class="muted">One per line: <code>click,amount,status,ref[,currency][,network]</code>. A header row is fine. Importing the same report twice changes nothing.</p>' +
      '<textarea id="csv" placeholder="click,amount,status,ref"></textarea><div class="row" style="margin-top:8px"><input type="text" id="csv-network" placeholder="network (if not in the CSV)"><button class="primary" id="import">Import</button><span id="import-out"></span></div></div>' +
    (note ? '<p class="err">' + esc(note) + '</p>' : "");
}
document.addEventListener("click", async e => {
  const d = e.target.closest("[data-days]");
  if (d) { days = Number(d.dataset.days); await load(); return; }
  if (e.target.id === "import") {
    const out = $("#import-out"); out.textContent = "Importing…";
    try { const r = await api("POST", "/api/admin/conversions/import", { csv: $("#csv").value, network: $("#csv-network").value.trim() || undefined });
      out.textContent = r.recorded + " recorded, " + r.unchanged + " unchanged" + (r.errors.length ? ", " + r.errors.length + " skipped: " + r.errors.slice(0, 5).map(x => "line " + x.line + " (" + x.error + ")").join("; ") : "");
      await load(); $("#import-out").textContent = out.textContent;
    } catch (err) { out.textContent = err.message; }
  }
});
document.addEventListener("change", async e => {
  const a = e.target.closest("[data-approve]"), t = e.target.closest("[data-tasks]");
  try {
    if (a) { const [key, channel] = a.dataset.approve.split("|"); const [network, externalId] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
      const tasks = channel === "app" ? (document.querySelector('[data-tasks="' + CSS.escape(key) + '"]')?.value || "") : "";
      await api("POST", "/api/admin/approvals", { network, externalId, channel, approved: a.checked, tasks }); note = ""; await load(); }
    if (t) { const key = t.dataset.tasks; await api("POST", "/api/admin/approvals", { network: key.slice(0, key.indexOf(":")), externalId: key.slice(key.indexOf(":") + 1), channel: "app", approved: true, tasks: t.value }); note = ""; await load(); }
  } catch (err) { note = err.message; render(); }
});
load().catch(err => { $("#app").innerHTML = '<p class="err">' + esc(err.message) + '</p>'; });
`;
