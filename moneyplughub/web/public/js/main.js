// App entry: loads content, picks server (verified) or local (unverified demo) mode,
// and routes between views by URL hash.
import { loadContent } from "./data.js";
import { createGame } from "./game.js";
import { createRemoteGame, serverHealth, SignedOutError } from "./remote.js";
import { authApi, AUTH_ERRORS, LEGACY_TOKEN_KEY } from "./auth.js";
import * as V from "./views.js";
import { forge as forgeView } from "./forgeview.js";
import { esc, fmt, toast } from "./ui.js";
import { rememberRef, claimRememberedRef } from "./referralview.js";
import { loadOffers } from "./offerview.js";

// Results of the Google redirect arrive as ?authError=…, ?welcome=google, ?linked=google or ?claimed=1.
// Read them once and strip them from the address bar.
const redirect = (() => {
  const q = new URLSearchParams(location.search);
  const out = { error: AUTH_ERRORS[q.get("authError")] || (q.get("authError") ? "Sign-in didn't complete. Try again." : ""), welcome: q.get("welcome") === "google", linked: q.get("linked") === "google", claimed: q.get("claimed") === "1" };
  // An invite link (?ref=<userRef>) is kept until the visitor has signed in, then claimed once.
  rememberRef(q.get("ref"));
  if ([...q.keys()].length) history.replaceState(null, "", location.pathname + location.hash);
  if (out.claimed) { try { localStorage.removeItem(LEGACY_TOKEN_KEY); } catch { /* ignore */ } }
  return out;
})();

const MODE_KEY = "mph.mode";
const main = document.getElementById("main");
const nav = document.getElementById("nav");
const navFoot = document.getElementById("nav-foot");
const banner = document.getElementById("mode-banner");

const ROUTES = {
  today: V.today,
  tasks: V.tasks,
  sigils: V.sigils,
  achievements: V.achievements,
  profile: V.profile,
  forge: forgeView,
};

let game, current = null, currentKey = "";

export function switchMode(mode) {
  try { mode === "local" ? localStorage.setItem(MODE_KEY, "local") : localStorage.removeItem(MODE_KEY); } catch { /* ignore */ }
  location.hash = "#/today";
  location.reload();
}

function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  let [name, ...params] = parts;
  if (!game.state.profile) { name = "onboarding"; params = []; }
  else if (!name || name === "onboarding" || !ROUTES[name]) name = "today";
  const factory = name === "onboarding" ? V.onboarding : name === "sigils" && params[0] ? V.sigilDetail : ROUTES[name];
  const key = name + "/" + params.join("/");
  if (key === currentKey && current) return;
  currentKey = key;
  // A fresh host per view, so event listeners never pile up across navigations.
  const host = document.createElement("div");
  main.replaceChildren(host);
  current = factory(game);
  current.mount(host, params);
  nav.hidden = name === "onboarding";
  nav.querySelectorAll("[data-route]").forEach(a => a.setAttribute("aria-current", a.dataset.route === name ? "page" : "false"));
  document.title = name === "onboarding" ? "MoneyPlugHub" : `${name === "sigils" && params[0] ? game.sigil(params[0])?.name || "Sigil" : name[0].toUpperCase() + name.slice(1)} · MoneyPlugHub`;
  window.scrollTo(0, 0);
  main.focus({ preventScroll: true });
  renderNavFoot();
}

function renderNavFoot() {
  if (!game.state.profile) { navFoot.innerHTML = ""; return; }
  const info = game.levelInfo();
  const pct = info.xpToNext ? (100 * info.xpInto / info.xpToNext).toFixed(1) : 100;
  const badge = game.remote
    ? `<span class="mode-pill verified" title="Achievements are granted by the server and come with signed receipts">Verified${game.environment === "development" ? " · dev server" : ""}</span>`
    : `<span class="mode-pill unverified" title="Progress lives only in this browser">Unverified demo</span>`;
  navFoot.innerHTML = `${badge}<div class="lv"><b>Level ${info.level}</b><span class="muted num">${fmt(game.state.streak.current)}-day streak</span></div>
    <div class="bar"><i style="width:${pct}%"></i></div><span class="muted">${esc(info.title)}</span>`;
}

function renderBanner(health) {
  if (game.remote) {
    banner.hidden = game.environment !== "development";
    banner.className = "mode-banner dev";
    banner.innerHTML = `<span><b>Development server.</b> Time travel and simulated bank sync are on, and receipts are marked "development", so they don't count as production proof.</span>`;
    return;
  }
  banner.hidden = false;
  banner.className = "mode-banner local";
  banner.innerHTML = `<span><b>Unverified demo.</b> Progress lives only in this browser and anyone can edit it, so achievements here earn no receipts.</span>${health ? `<button class="btn sm" data-switch-mode="server">Switch to verified play</button>` : `<span class="muted">Start the server with <span class="mono">npm run web</span> for verified play.</span>`}`;
}

// Signed-out screen for server mode: create an account, sign in, or use a recovery code.
// After sign-up the recovery codes are shown once, then the page reloads into the game.
function showAuth(health) {
  nav.hidden = true;
  banner.hidden = health.environment !== "development";
  banner.className = "mode-banner dev";
  banner.innerHTML = `<span><b>Development server.</b> Receipts issued here are marked "development".</span>`;
  const host = document.createElement("div");
  main.replaceChildren(host);
  const view = V.auth({
    health,
    error: redirect.error,
    onDone(result) {
      if (!result?.recoveryCodes) { location.reload(); return; }
      const next = document.createElement("div");
      main.replaceChildren(next);
      V.recoveryCodes({ codes: result.recoveryCodes, intro: result.claimed ? "Your earlier progress is now tied to this passkey." : "Your account is ready.", onContinue: () => location.reload() }).mount(next);
    },
  });
  view.mount(host);
}

document.addEventListener("click", e => {
  const b = e.target.closest("[data-switch-mode]");
  if (b) switchMode(b.dataset.switchMode);
});

async function start() {
  let content, health;
  try {
    [content, health] = await Promise.all([loadContent(), serverHealth()]);
  } catch (err) {
    main.innerHTML = `<div class="page"><h1>Couldn't load the content</h1><p class="err">${esc(err.message)}</p></div>`;
    return;
  }
  let wantLocal = false;
  try { wantLocal = localStorage.getItem(MODE_KEY) === "local"; } catch { /* ignore */ }
  try {
    if (health && !wantLocal) {
      const me = await authApi.me();
      if (!me.signedIn) { showAuth(health); return; }
      game = await createRemoteGame(content, health, me);
      if (health.offers?.enabled) game.offers = await loadOffers();
    } else {
      game = createGame(content, { mode: "local" });
    }
  } catch (err) {
    if (err instanceof SignedOutError) { showAuth(health); return; }
    main.innerHTML = `<div class="page"><h1>Couldn't reach the server</h1><p class="err">${esc(err.message)}</p><div><button class="btn" data-switch-mode="local">Play the offline demo instead</button></div></div>`;
    return;
  }
  game.serverAvailable = Boolean(health);
  renderBanner(health);
  const notes = [];
  if (redirect.welcome) notes.push({ kind: "info", text: "You're signed in with Google. Add a passkey in Profile if you'd like a second way in." });
  if (redirect.linked) notes.push({ kind: "info", text: "Google is now linked to your account." });
  if (redirect.claimed) notes.push({ kind: "info", text: "Your earlier progress is now tied to your Google sign-in." });
  if (redirect.error && game.remote) notes.push({ kind: "info", text: redirect.error });
  if (notes.length) setTimeout(() => toast(notes, game), 300);
  if (game.remote) claimRememberedRef(game);
  game.subscribe(() => {
    if (!game.state.profile || currentKey.startsWith("onboarding")) { currentKey = ""; route(); return; }
    current?.update();
    renderNavFoot();
  });
  window.addEventListener("hashchange", route);
  route();
}

start();
