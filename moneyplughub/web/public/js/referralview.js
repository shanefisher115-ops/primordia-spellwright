// Invite links and "with someone" tasks (server/referrals.mjs): the Profile panel, the partner picker
// on task cards, and claiming an invite link after sign-up.
import { esc, toast, copyText } from "./ui.js";

const HEADERS = { "content-type": "application/json", "x-mph-request": "1" };
async function call(method, path, body) {
  const res = await fetch(path, { method, headers: HEADERS, credentials: "same-origin", body: method === "GET" ? undefined : JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
  return data;
}
export const referralApi = {
  get: () => call("GET", "/api/referrals"),
  claim: code => call("POST", "/api/referrals/claim", { code }),
  start: (taskId, partnerRef) => call("POST", "/api/referrals/joint", { taskId, partnerRef }),
  respond: (id, accept) => call("POST", "/api/referrals/joint/respond", { id, accept }),
};

// ---------- invite links: ?ref= is kept until the visitor is signed in, then claimed once
export const REF_KEY = "mph.ref";
export function rememberRef(code) {
  if (!/^uh_[0-9a-f]{16}$/.test(code || "")) return;
  try { localStorage.setItem(REF_KEY, code); } catch { /* storage unavailable */ }
}
export async function claimRememberedRef(game) {
  let code = null;
  try { code = localStorage.getItem(REF_KEY); } catch { return; }
  if (!code || !game.remote) return;
  try {
    const r = await referralApi.claim(code);
    toast([{ kind: "info", text: `You joined through ${r.referredBy?.displayName || "a friend"}'s invite. You can now do "with someone" tasks together.` }], game);
  } catch { /* own link, already claimed, or too late: nothing to tell the player */ }
  try { localStorage.removeItem(REF_KEY); } catch { /* ignore */ }
}

const date = ts => new Date(ts).toLocaleDateString();

// ---------- Profile panel
export const referralPanel = game => {
  let root, data = null, error = "", busy = "";
  async function load() {
    try { data = await referralApi.get(); error = ""; } catch (err) { error = err.message; }
    render();
  }
  function render() {
    if (!data) { root.innerHTML = `<div class="panel"><h2>Invite friends</h2>${error ? `<p class="err">${esc(error)}</p>` : `<p class="muted">Loading…</p>`}</div>`; return; }
    const people = [...(data.referredBy ? [{ ...data.referredBy, rel: "invited you" }] : []), ...data.referred.map(p => ({ ...p, rel: "you invited" }))];
    root.innerHTML = `
      <div class="panel referrals"><h2>Invite friends</h2>
        <p class="muted" style="font-size:13.5px">Share your link. Anyone who joins through it can do the "with someone" tasks with you, like sharing a money win or teaching a money skill. Those count when the other person confirms, and you both get them.</p>
        <div class="ref-link"><input type="text" readonly value="${esc(data.link)}" aria-label="Your invite link" id="ref-link"><button class="btn sm" data-ref-copy>Copy link</button></div>
        ${data.incoming.length ? `<h3>Waiting for you to confirm</h3><ul class="ledger">${data.incoming.map(j => `<li><span><b>${esc(j.from.displayName)}</b> says you did <b>${esc(j.title)}</b> together<br><span class="muted" style="font-size:12px">asked ${date(j.createdAt)} · open until ${date(j.expiresAt)}</span></span>
          <span class="actions"><button class="btn primary sm" data-joint-yes="${esc(j.id)}" ${busy ? "disabled" : ""}>Confirm</button><button class="btn sm" data-joint-no="${esc(j.id)}" ${busy ? "disabled" : ""}>Decline</button></span></li>`).join("")}</ul>` : ""}
        ${data.outgoing.length ? `<h3>Waiting for them</h3><ul class="ledger">${data.outgoing.map(j => `<li><span>${esc(j.title)} with <b>${esc(j.to.displayName)}</b><br><span class="muted" style="font-size:12px">asked ${date(j.createdAt)} · open until ${date(j.expiresAt)}</span></span></li>`).join("")}</ul>` : ""}
        <h3>Your people</h3>
        <ul class="ledger">${people.map(p => `<li><span>${esc(p.displayName)}</span><span class="muted" style="font-size:12px">${p.rel}${p.since ? ` · ${date(p.since)}` : ""}</span></li>`).join("") || `<li class="muted">Nobody yet. Send someone your link.</li>`}</ul>
        ${error ? `<p class="err">${esc(error)}</p>` : ""}
      </div>`;
  }
  return {
    mount(r) {
      root = r;
      root.addEventListener("click", async e => {
        if (e.target.closest("[data-ref-copy]")) { copyText(data.link, e.target.closest("[data-ref-copy]")); return; }
        const yes = e.target.closest("[data-joint-yes]"), no = e.target.closest("[data-joint-no]");
        if (!yes && !no) return;
        busy = "respond"; render();
        try {
          const r = await referralApi.respond((yes || no).dataset[yes ? "jointYes" : "jointNo"], Boolean(yes));
          if (r.status === "confirmed") {
            toast(r.result?.ok ? r.result.notices : [{ kind: "info", text: `Confirmed. You've already done "${r.title}" as often as it pays for now, but your partner gets it.` }], game);
          } else toast([{ kind: "info", text: "Declined." }], game);
          await game.refresh();
        } catch (err) { error = err.message; }
        busy = ""; await load();
      });
      render(); load();
    },
    update() {},
  };
};

// ---------- partner picker on a "with someone" task card
export async function openPartnerPicker(game, task, host) {
  if (host.querySelector(`[data-joint-for="${task.id}"]`)) return;
  host.insertAdjacentHTML("beforeend", `<div class="note-editor" data-joint-for="${task.id}"><p class="muted">Loading your people…</p></div>`);
  const box = host.querySelector(`[data-joint-for="${task.id}"]`);
  let data;
  try { data = await referralApi.get(); } catch (err) { box.innerHTML = `<p class="err">${esc(err.message)}</p>`; return; }
  const people = [...(data.referredBy ? [data.referredBy] : []), ...data.referred];
  if (!people.length) {
    box.innerHTML = `<p class="avail">This one counts when someone you invited, or who invited you, confirms it. Invite someone from Profile first.</p><div><a class="btn sm" href="#/profile">Get your invite link</a> <button class="btn sm" type="button" data-joint-cancel>Close</button></div>`;
  } else {
    box.innerHTML = `<label class="field"><span>Who did you do this with? They'll be asked to confirm, and you both get it.</span>
      <select data-joint-partner>${people.map(p => `<option value="${esc(p.userRef)}">${esc(p.displayName)}</option>`).join("")}</select></label>
      <div class="note-foot"><span class="muted">Open for 14 days.</span><span class="note-actions"><button class="btn sm" type="button" data-joint-cancel>Cancel</button><button class="btn primary sm" type="button" data-joint-send="${task.id}">Ask them to confirm</button></span></div>`;
  }
  box.addEventListener("click", async e => {
    if (e.target.closest("[data-joint-cancel]")) { box.remove(); return; }
    const send = e.target.closest("[data-joint-send]");
    if (!send) return;
    send.disabled = true;
    try {
      const r = await referralApi.start(task.id, box.querySelector("[data-joint-partner]").value);
      toast([{ kind: "info", text: `Asked ${r.request.to.displayName} to confirm "${task.title}". It counts when they do.` }], game);
      box.remove();
    } catch (err) {
      send.disabled = false;
      box.querySelector(".err")?.remove();
      box.insertAdjacentHTML("beforeend", `<p class="err">${esc(err.message)}</p>`);
    }
  });
}
