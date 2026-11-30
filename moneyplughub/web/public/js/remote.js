// Server mode client. Reads come from a mirror of the server's state; every action is sent to
// POST /api/events and the server's answer replaces the mirror. The browser never decides what
// was earned. Authentication is the HttpOnly session cookie set by passkey sign-in, so no token
// is ever readable by page scripts.
import { createGame } from "./game.js";

const HEADERS = { "content-type": "application/json", "x-mph-request": "1" };

async function request(method, path, body) {
  const res = await fetch(path, { method, headers: HEADERS, credentials: "same-origin", body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

export class SignedOutError extends Error {}

export async function createRemoteGame(content, health, me) {
  const first = await request("GET", "/api/state");
  if (first.status === 401) throw new SignedOutError("Your session ended. Sign in again.");
  if (first.status !== 200) throw new Error(first.data.error || "Couldn't load your progress from the server.");

  const memory = { s: first.data.state, load() { return this.s; }, save(s) { this.s = s; } };
  const mirror = createGame(content, { mode: "mirror", storage: memory, allowTimeTravel: health.devTools });
  mirror.hydrate(first.data.state);

  const send = async (type, fields = {}) => {
    const { status, data } = await request("POST", "/api/events", { type, ...fields });
    if (status === 401) { location.reload(); return { ok: false, reason: "Your session ended. Sign in again." }; }
    if (status !== 200) return { ok: false, reason: data.error || "The server couldn't record that." };
    mirror.hydrate(data.state);
    return data.result;
  };

  const g = Object.create(mirror);
  Object.assign(g, {
    remote: true,
    userRef: first.data.userRef,
    account: me,
    environment: health.environment,
    devTools: health.devTools,
    googleSignIn: Boolean(health.googleSignIn),
    bank: health.bank || { enabled: false },
    async refresh() { const r = await request("GET", "/api/state"); if (r.status === 200) mirror.hydrate(r.data.state); },
    startJourney: ({ name, classId, monthlyExpenses }) => send("profile.create", { name, classId, monthlyExpenses }),
    updateProfile: patch => send("profile.update", patch),
    completeTask: (taskId, input = {}) => send("task.complete", { taskId, ...(input.note !== undefined ? { note: input.note } : {}) }),
    logSavings: ({ amount, kind, note }) => send("savings.self-report", { amount, kind, note }),
    equip: sigilId => send("sigil.equip", { sigilId }),
    unequip: sigilId => send("sigil.unequip", { sigilId }),
    evolve: sigilId => send("sigil.evolve", { sigilId }),
    invoke: sigilId => send("sigil.invoke", { sigilId }),
    verify: sigilId => send("sigil.verify", { sigilId }),
    forgeSigil: draft => send("sigil.forge", { draft }),
    advanceDay: () => send("clock.advance"),
    reset: () => send("account.reset"),
    importSave() { throw new Error("Saves can only be loaded in the offline demo. Verified progress lives on the server."); },
    async simulateBankSync(records) {
      const { status, data } = await request("POST", "/api/dev/evidence", { records });
      if (status !== 200) return { ok: false, reason: data.error || "Sync failed." };
      mirror.hydrate(data.state);
      return data.result;
    },
    async verifyReceipt(achievementId) {
      const receipt = mirror.state.receipts?.[achievementId];
      if (!receipt) return { valid: false, failures: ["No receipt for this achievement."] };
      const { data } = await request("POST", "/api/receipts/verify", { receipt });
      return data;
    },
    // Where a receipt came from, read from the server's event log (server/receipts.mjs#receiptStory).
    async receiptStory(achievementId) {
      const { status, data } = await request("GET", "/api/receipts/story?achievement=" + encodeURIComponent(achievementId));
      return status === 200 ? data : { error: data.error || "The server couldn't trace this receipt." };
    },
  });
  return g;
}

export async function serverHealth() {
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    if (!res.ok) return null;
    const h = await res.json();
    return h.mode === "server" ? h : null;
  } catch { return null; }
}
