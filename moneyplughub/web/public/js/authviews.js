// Account screens for server mode: sign up / sign in / recovery, the one-time recovery codes
// screen, and the account panel on Profile.
import { authApi, passkeysSupported, legacyToken } from "./auth.js";
// Google's "G" mark for the sign-in button (Google branding guidelines: the button shows the G and "Continue with Google").
const G_ICON = `<svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.6l6.7-6.7C35.6 2.4 30.2 0 24 0 14.6 0 6.6 5.4 2.7 13.3l7.8 6C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v8.5h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.5 5.8c4.4-4 6.8-10 6.8-16.7z"/><path fill="#FBBC05" d="M10.5 28.7c-.5-1.4-.8-3-.8-4.7s.3-3.2.8-4.7l-7.8-6C1 16.6 0 20.2 0 24s1 7.4 2.7 10.7l7.8-6z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.5-5.8c-2.1 1.4-4.8 2.3-8.4 2.3-6.3 0-11.6-4.1-13.5-9.8l-7.8 6C6.6 42.6 14.6 48 24 48z"/></svg>`;
import { esc, copyText } from "./ui.js";

const LEGAL = `<a href="/privacy.html" target="_blank" rel="noopener">Privacy</a> · <a href="/terms.html" target="_blank" rel="noopener">Terms</a>`;
async function accountCall(method, path, body) {
  const res = await fetch(path, { method, credentials: "same-origin", headers: { "content-type": "application/json", "x-mph-request": "1" }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Try again.");
  return data;
}

const dateText = ts => (ts ? new Date(ts).toLocaleDateString() : "never");

export const auth = ({ health, onDone, error = "" }) => {
  let root;
  const busy = (btn, on, label) => { btn.disabled = on; if (label) btn.textContent = label; };
  const show = (sel, msg) => { const el = root.querySelector(sel); el.textContent = msg || ""; el.hidden = !msg; };
  return {
    mount(r) {
      root = r;
      const supported = passkeysSupported();
      const legacy = Boolean(legacyToken());
      root.innerHTML = `
        <div class="onboard auth">
          <div class="eyebrow">MoneyPlugHub 2.0</div>
          <h1>Every habit you build leaves a sigil.</h1>
          <p class="lede">Your progress, achievements and signed receipts are kept on the server under your account. Sign in with ${health.googleSignIn ? "your Google account or " : ""}a passkey: your device's fingerprint, face or PIN. There's no password to remember or leak.</p>
          ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
          ${supported || health.googleSignIn ? "" : `<p class="err">This browser can't use passkeys here. Passkeys need a current browser and a secure (https) connection. You can still try the <button class="linkish" data-switch-mode="local">offline demo</button>.</p>`}
          ${legacy ? `<div class="panel notice"><b>You have progress from before accounts existed.</b><p class="muted">Sign in below${health.googleSignIn ? " with Google or a new passkey" : " with a new passkey"} and that progress becomes your account.</p></div>` : ""}
          ${health.invite?.codes ? `
          <label class="field invite-field">Invite code${health.invite.emails ? " (not needed if your Google email was invited)" : ""}<input type="text" id="invite-code" autocomplete="off" spellcheck="false" placeholder="From the person who invited you"></label>
          <p class="muted small">Already have an account? Just sign in; you don't need the code again.</p>` : ""}
          ${health.googleSignIn ? `
          <div class="google-row">
            <button class="btn google" id="g-go" type="button">${G_ICON}<span>Continue with Google</span></button>
            <span class="muted">${legacy ? "Your earlier progress moves to your Google sign-in." : "Works whether you're new or coming back."}</span>
            <p class="err" id="g-err" hidden></p>
          </div>
          <div class="or"><span>or use a passkey</span></div>` : ""}
          <div class="auth-grid">
            <form class="panel" id="signup" novalidate>
              <h2>${legacy ? "Keep your progress" : "Create your account"}</h2>
              <label class="field">Your name<input type="text" id="su-name" name="name" maxlength="32" autocomplete="nickname" required placeholder="What should we call you?"></label>
              <button class="btn primary" type="submit" id="su-go" ${supported ? "" : "disabled"}>${legacy ? "Save progress with a passkey" : "Create account with a passkey"}</button>
              <p class="err" id="su-err" hidden></p>
            </form>
            <div class="panel">
              <h2>Welcome back</h2>
              <button class="btn primary" id="si-go" ${supported ? "" : "disabled"}>Sign in with a passkey</button>
              <p class="err" id="si-err" hidden></p>
              <details>
                <summary>Lost your device? Use a recovery code</summary>
                <form id="recover" class="recover-form" novalidate>
                  <label class="field">Recovery code<input type="text" id="rc-code" name="code" autocomplete="one-time-code" placeholder="XXXX-XXXX-XXXX" spellcheck="false"></label>
                  <button class="btn" type="submit" id="rc-go">Sign in with code</button>
                  <p class="err" id="rc-err" hidden></p>
                </form>
              </details>
            </div>
          </div>
          <p class="muted" style="font-size:13.5px">Just looking? <button class="linkish" data-switch-mode="local">Try the offline demo</button>. It's unverified and nothing is signed.</p>
          <p class="muted" style="font-size:13.5px">${LEGAL}</p>
        </div>`;

      root.querySelector("#signup").addEventListener("submit", async e => {
        e.preventDefault();
        const btn = root.querySelector("#su-go"), name = root.querySelector("#su-name").value.trim();
        if (!name) { show("#su-err", "Add your name first."); return; }
        show("#su-err"); const label = btn.textContent; busy(btn, true, "Waiting for your passkey…");
        try { onDone(await authApi.register({ displayName: name, claimLegacy: legacy, inviteCode: root.querySelector("#invite-code")?.value })); }
        catch (err) { show("#su-err", err.message); busy(btn, false, label); }
      });
      root.querySelector("#si-go").addEventListener("click", async e => {
        const btn = e.currentTarget; show("#si-err"); busy(btn, true, "Waiting for your passkey…");
        try { onDone(await authApi.signIn()); }
        catch (err) { show("#si-err", err.message); busy(btn, false, "Sign in with a passkey"); }
      });
      root.querySelector("#recover").addEventListener("submit", async e => {
        e.preventDefault();
        const btn = root.querySelector("#rc-go"); show("#rc-err"); busy(btn, true, "Checking…");
        try {
          const out = await authApi.recover(root.querySelector("#rc-code").value);
          if (out.codesLeft <= 2) sessionStorage.setItem("mph.lowCodes", String(out.codesLeft));
          onDone(out);
        } catch (err) { show("#rc-err", err.message); busy(btn, false, "Sign in with code"); }
      });
      root.querySelector("#g-go")?.addEventListener("click", async e => {
        const btn = e.currentTarget; show("#g-err"); btn.disabled = true;
        try { await authApi.google({ mode: "login", claimLegacy: legacy, inviteCode: root.querySelector("#invite-code")?.value }); }
        catch (err) { show("#g-err", err.message); btn.disabled = false; }
      });
      if (!health.googleSignIn) root.querySelector("#su-name").focus();
    },
    update() {},
  };
};

export const recoveryCodes = ({ codes, intro, onContinue }) => ({
  mount(root) {
    const text = codes.join("\n");
    root.innerHTML = `
      <div class="onboard">
        <div class="eyebrow">One more step</div>
        <h1>Save your recovery codes</h1>
        <p class="lede">${esc(intro)} If you ever lose every device with your passkey, each of these codes signs you in once. This is the only time they're shown.</p>
        <div class="panel">
          <ol class="codes">${codes.map(c => `<li class="mono">${esc(c)}</li>`).join("")}</ol>
          <div class="actions"><button class="btn" id="rc-copy">Copy codes</button></div>
          <label class="check"><input type="checkbox" id="rc-saved"> I've saved these somewhere safe, like a password manager.</label>
        </div>
        <div><button class="btn primary" id="rc-continue" disabled>Continue</button></div>
      </div>`;
    root.querySelector("#rc-copy").addEventListener("click", e => copyText(text, e.currentTarget));
    root.querySelector("#rc-saved").addEventListener("change", e => { root.querySelector("#rc-continue").disabled = !e.target.checked; });
    root.querySelector("#rc-continue").addEventListener("click", onContinue);
  },
  update() {},
});

export const accountPanel = game => {
  let root, me = game.account, newCodes = null, error = "", confirmAll = false, confirmDelete = false;
  const refresh = async () => { try { me = await authApi.me(); } catch { /* keep the last copy */ } render(); };
  function render() {
    if (!me?.signedIn) { root.innerHTML = ""; return; }
    const googleId = (me.identities || []).find(i => i.provider === "google");
    const methods = me.passkeys.length + (googleId ? 1 : 0);
    const low = !googleId && me.recoveryCodesLeft <= 2;
    root.innerHTML = `
      <div class="panel"><div class="panel-head"><h2>Account &amp; sign-in</h2><span class="count mono">${esc(me.userRef)}</span></div>
        <div class="profile-grid">
          <div style="display:grid;gap:10px">
            ${googleId || game.googleSignIn ? `
            <span class="eyebrow">Google</span>
            ${googleId
              ? `<ul class="ledger"><li><span>${esc(googleId.email || "Google account")}<br><span class="muted" style="font-size:12px">Linked ${dateText(googleId.createdAt)} · last used ${dateText(googleId.lastUsedAt)}</span></span>${methods > 1 ? `<button class="btn sm" data-acct="unlink-google">Unlink</button>` : ""}</li></ul>`
              : `<div><button class="btn" data-acct="link-google">Link your Google account</button></div>`}` : ""}
            <span class="eyebrow">Passkeys</span>
            ${me.passkeys.length ? `<ul class="ledger">${me.passkeys.map(p => `<li><span>${esc(p.nickname || "Passkey")}${p.backedUp ? ' <span class="tag" title="Synced by your password manager or platform">synced</span>' : ""}<br><span class="muted" style="font-size:12px">Added ${dateText(p.createdAt)} · last used ${dateText(p.lastUsedAt)}</span></span>${methods > 1 ? `<button class="btn sm" data-remove="${esc(p.id)}">Remove</button>` : ""}</li>`).join("")}</ul>` : `<p class="muted" style="font-size:13.5px">No passkeys yet. A passkey lets you sign in even when Google isn't available.</p>`}
            <div><button class="btn" data-acct="add">Add a passkey on this device</button></div>
          </div>
          <div style="display:grid;gap:10px;align-content:start">
            <span class="eyebrow">Recovery codes</span>
            <p class="${low ? "err" : "muted"}" style="font-size:13.5px">${googleId && !me.recoveryCodesLeft ? "Optional: Google handles account recovery. Codes help if you ever lose access to your Google account." : `${me.recoveryCodesLeft} of 8 unused.${low ? " Make new ones soon." : ""}`}</p>
            ${newCodes ? `<ol class="codes">${newCodes.map(c => `<li class="mono">${esc(c)}</li>`).join("")}</ol><p class="muted" style="font-size:13px">Your old codes no longer work. Save these now: they won't be shown again.</p><div class="actions"><button class="btn sm" data-acct="copy-codes">Copy codes</button></div>` : `<div><button class="btn" data-acct="codes">Make new recovery codes</button></div>`}
            <span class="eyebrow" style="margin-top:6px">Sessions</span>
            <div class="actions"><button class="btn" data-acct="logout">Sign out</button>${confirmAll ? `<span class="confirm" style="padding:6px 10px">Sign out on every device?<button class="btn danger sm" data-acct="logout-all">Sign out everywhere</button><button class="btn sm" data-acct="cancel">Cancel</button></span>` : `<button class="btn" data-acct="ask-all">Sign out everywhere</button>`}</div>
          </div>
        </div>
        <div style="display:grid;gap:10px;margin-top:16px">
          <span class="eyebrow">Your data</span>
          <div class="actions"><button class="btn" data-acct="export">Download my data</button>${confirmDelete ? "" : `<button class="btn danger" data-acct="ask-delete">Delete my account</button>`}</div>
          ${confirmDelete ? `<div class="confirm" style="display:grid;gap:8px"><span>This permanently deletes your account, progress, notes and bank links, and revokes your receipts. It can't be undone.</span>
            <label class="field">Type DELETE to confirm<input type="text" id="delete-confirm" autocomplete="off" spellcheck="false"></label>
            <div class="actions"><button class="btn danger sm" data-acct="delete">Delete forever</button><button class="btn sm" data-acct="cancel">Keep my account</button></div></div>` : ""}
          <p class="muted" style="font-size:13px">${LEGAL}</p>
        </div>
        ${error ? `<p class="err">${esc(error)}</p>` : ""}
      </div>`;
  }
  return {
    mount(r) {
      root = r; render(); refresh();
      root.addEventListener("click", async e => {
        const rm = e.target.closest("[data-remove]");
        const b = e.target.closest("[data-acct]");
        if (!rm && !b) return;
        error = "";
        try {
          if (rm) { const out = await authApi.removePasskey(rm.dataset.remove); me = { ...me, passkeys: out.passkeys }; }
          const what = b?.dataset.acct;
          if (what === "add") { b.disabled = true; b.textContent = "Waiting for your passkey…"; const out = await authApi.addPasskey(); me = { ...me, passkeys: out.passkeys }; }
          if (what === "link-google") { b.disabled = true; await authApi.google({ mode: "link" }); return; }
          if (what === "unlink-google") { await authApi.unlinkGoogle(); await refresh(); return; }
          if (what === "codes") { newCodes = (await authApi.newRecoveryCodes()).recoveryCodes; await refresh(); return; }
          if (what === "copy-codes") { copyText(newCodes.join("\n"), b); return; }
          if (what === "ask-all") confirmAll = true;
          if (what === "cancel") { confirmAll = false; confirmDelete = false; }
          if (what === "ask-delete") confirmDelete = true;
          if (what === "export") {
            const url = URL.createObjectURL(new Blob([JSON.stringify(await accountCall("GET", "/api/account/export"), null, 2)], { type: "application/json" }));
            Object.assign(document.createElement("a"), { href: url, download: "moneyplughub-my-data.json" }).click();
            setTimeout(() => URL.revokeObjectURL(url), 10_000);
            return;
          }
          if (what === "delete") { await accountCall("POST", "/api/account/delete", { confirm: root.querySelector("#delete-confirm").value.trim() }); location.hash = ""; location.reload(); return; }
          if (what === "logout") { await authApi.logout(); location.hash = ""; location.reload(); return; }
          if (what === "logout-all") { await authApi.logoutAll(); location.hash = ""; location.reload(); return; }
        } catch (err) { error = err.message; }
        render();
      });
    },
    update() {},
  };
};
