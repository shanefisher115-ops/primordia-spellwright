// Server mode client. Reads come from a mirror of the server's state; every action is sent to
// POST /api/events and the server's answer replaces the mirror. The browser never decides
// what was earned.
import { createGame } from "./game.js";

const TOKEN_KEY = "mph.session.v1";
const getToken = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };
const setToken = t => { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch { /* session lasts for this tab */ } };

export async function createRemoteGame(content, health) {
  let token = getToken();
  const request = async (method, path, body) => {
    const res = await fetch(path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };
  async function newSession() {
    const { status, data } = await request("POST", "/api/session");
    if (status !== 201) throw new Error(data.error || "Couldn't start a session with the server.");
    token = data.token; setToken(token);
  }

  if (!token) await newSession();
  let first = await request("GET", "/api/state");
  if (first.status === 401) { await newSession(); first = await request("GET", "/api/state"); }
  if (first.status !== 200) throw new Error(first.data.error || "Couldn't load your progress from the server.");

  const memory = { s: first.data.state, load() { return this.s; }, save(s) { this.s = s; } };
  const mirror = createGame(content, { mode: "mirror", storage: memory, allowTimeTravel: health.devTools });
  mirror.hydrate(first.data.state);

  const send = async (type, fields = {}) => {
    const { status, data } = await request("POST", "/api/events", { type, ...fields });
    if (status !== 200) return { ok: false, reason: data.error || "The server couldn't record that." };
    mirror.hydrate(data.state);
    return data.result;
  };

  const g = Object.create(mirror);
  Object.assign(g, {
    remote: true,
    userRef: first.data.userRef,
    environment: health.environment,
    devTools: health.devTools,
    startJourney: ({ name, classId, monthlyExpenses }) => send("profile.create", { name, classId, monthlyExpenses }),
    updateProfile: patch => send("profile.update", patch),
    completeTask: taskId => send("task.complete", { taskId }),
    logSavings: ({ amount, kind, note }) => send("savings.self-report", { amount, kind, note }),
    equip: sigilId => send("sigil.equip", { sigilId }),
    unequip: sigilId => send("sigil.unequip", { sigilId }),
    evolve: sigilId => send("sigil.evolve", { sigilId }),
    invoke: sigilId => send("sigil.invoke", { sigilId }),
    verify: sigilId => send("sigil.verify", { sigilId }),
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
