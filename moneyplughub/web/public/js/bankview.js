// Profile panel for bank connections (server/bank.mjs). The bank sign-in itself happens in Plaid
// Link, Plaid's own window: MoneyPlugHub never sees bank usernames or passwords.
import { esc, toast } from "./ui.js";

const HEADERS = { "content-type": "application/json", "x-mph-request": "1" };
async function call(method, path, body) {
  const res = await fetch(path, { method, headers: HEADERS, credentials: "same-origin", body: method === "GET" ? undefined : JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
  return data;
}

let plaidScript;
function loadPlaidLink() {
  plaidScript ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
    s.onload = () => resolve(window.Plaid);
    s.onerror = () => { plaidScript = null; reject(new Error("Couldn't load Plaid Link. Check your connection and try again.")); };
    document.head.appendChild(s);
  });
  return plaidScript;
}

const ROLE_LABELS = { general: "Counts as savings", emergency: "Emergency fund", ignore: "Don't count" };
const when = ts => (ts ? new Date(ts).toLocaleString() : "never");

export const bankPanel = game => {
  let root, items = [], env = game.bank?.env, error = "", busy = "", confirmRemove = null;

  async function after(result) {
    if (result?.items) items = result.items;
    if (result?.error) error = result.error;
    if (result?.notices?.length) toast(result.notices, game);
    else if (result?.recorded === 0 && !result.error) toast([{ kind: "info", text: "Bank synced. Nothing new to count yet." }], game);
    await game.refresh();
  }
  async function run(label, fn) {
    busy = label; error = ""; render();
    try { await after(await fn()); } catch (err) { error = err.message; }
    busy = ""; render();
  }

  function render() {
    root.innerHTML = `
      <div class="panel bank"><div class="panel-head"><h2>Bank connection</h2>${env === "sandbox" ? '<span class="tag">Plaid sandbox · test data</span>' : ""}</div>
        <p class="muted" style="font-size:13.5px">Linking a bank lets MoneyPlugHub confirm money tasks (a transfer to savings, a cancelled subscription, a paid-off card) and unlock the verified savings achievements. You sign in to your bank in Plaid's own window; we never see your bank password. We keep an encrypted read-only access key and the facts we derive (like "deposited $50 to savings"), never your transaction history.</p>
        ${items.length ? items.map(i => `
          <div class="bank-item">
            <div class="panel-head"><b>${esc(i.institution)}</b><span class="count">last synced ${esc(when(i.lastSyncAt))}</span></div>
            ${i.lastError ? `<p class="err">${esc(i.lastError)}</p>` : ""}
            <ul class="ledger">${i.accounts.map(a => `<li><span>${esc(a.name)}${a.mask ? ` ··${esc(a.mask)}` : ""}<br><span class="muted" style="font-size:12px">${esc(a.subtype || a.type)}</span></span>
              ${a.type === "depository" ? `<select data-role="${esc(i.itemId)}|${esc(a.id)}" aria-label="How ${esc(a.name)} counts">${Object.entries(ROLE_LABELS).map(([v, l]) => `<option value="${v}" ${v === a.role ? "selected" : ""}>${l}</option>`).join("")}</select>` : `<span class="muted" style="font-size:12px">${a.type === "credit" || a.type === "loan" ? (["mortgage", "home equity"].includes(a.subtype) ? "Home loan, not counted" : "Tracked as debt") : ""}</span>`}</li>`).join("")}</ul>
            <div class="actions">
              <button class="btn sm" data-sync="${esc(i.itemId)}" ${busy ? "disabled" : ""}>${busy === "sync:" + i.itemId ? "Syncing…" : "Sync now"}</button>
              ${confirmRemove === i.itemId
                ? `<span class="confirm" style="padding:6px 10px">Disconnect ${esc(i.institution)}? Already-earned progress stays.<button class="btn danger sm" data-remove-yes="${esc(i.itemId)}">Disconnect</button><button class="btn sm" data-remove-no>Keep it</button></span>`
                : `<button class="btn sm" data-remove="${esc(i.itemId)}">Disconnect</button>`}
            </div>
          </div>`).join("") : ""}
        <div class="actions">
          <button class="btn primary" data-connect ${busy ? "disabled" : ""}>${busy === "connect" ? "Opening Plaid…" : items.length ? "Connect another bank" : "Connect your bank"}</button>
          ${env === "sandbox" ? `<button class="btn" data-sandbox ${busy ? "disabled" : ""}>${busy === "sandbox" ? "Linking test bank…" : "Connect a test bank"}</button>` : ""}
        </div>
        ${env === "sandbox" ? `<p class="muted small">Sandbox: in Plaid's window, pick any bank and sign in with <span class="mono">user_good</span> / <span class="mono">pass_good</span>. No real accounts are touched.</p>` : ""}
        ${error ? `<p class="err">${esc(error)}</p>` : ""}
      </div>`;
  }

  return {
    async mount(r) {
      root = r; render();
      try { const out = await call("GET", "/api/bank/items"); items = out.items; env = out.env; } catch (err) { error = err.message; }
      render();
      root.addEventListener("change", e => {
        const sel = e.target.closest("[data-role]"); if (!sel) return;
        const [itemId, accountId] = sel.dataset.role.split("|");
        run("role", () => call("POST", "/api/bank/account-role", { itemId, accountId, role: sel.value }));
      });
      root.addEventListener("click", async e => {
        const t = e.target;
        if (t.closest("[data-sync]")) run("sync:" + t.closest("[data-sync]").dataset.sync, () => call("POST", "/api/bank/sync", { itemId: t.closest("[data-sync]").dataset.sync }));
        else if (t.closest("[data-sandbox]")) run("sandbox", () => call("POST", "/api/bank/sandbox-link"));
        else if (t.closest("[data-remove]")) { confirmRemove = t.closest("[data-remove]").dataset.remove; render(); }
        else if (t.closest("[data-remove-no]")) { confirmRemove = null; render(); }
        else if (t.closest("[data-remove-yes]")) { const id = t.closest("[data-remove-yes]").dataset.removeYes; confirmRemove = null; run("remove", () => call("POST", "/api/bank/remove", { itemId: id })); }
        else if (t.closest("[data-connect]")) {
          busy = "connect"; error = ""; render();
          try {
            const [{ linkToken }, Plaid] = await Promise.all([call("POST", "/api/bank/link-token"), loadPlaidLink()]);
            Plaid.create({
              token: linkToken,
              onSuccess: (publicToken, metadata) => run("connect", () => call("POST", "/api/bank/exchange", { publicToken, institution: metadata?.institution?.name })),
              onExit: err => { busy = ""; if (err) error = err.display_message || err.error_message || "Bank linking was cancelled."; render(); },
            }).open();
          } catch (err) { busy = ""; error = err.message; render(); }
        }
      });
    },
    update() {},
  };
};
