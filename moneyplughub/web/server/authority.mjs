// The server-side game authority. Clients send events ("I completed task X"); this module runs the
// same rules as the browser against the server's copy of the account, and only it can unlock
// achievements and sign receipts.
import { createGame } from "../public/js/game.js";
import { chainEvents, issueReceipt, journal } from "./receipts.mjs";
import { sealMessage, SEALED_FIELDS } from "../public/js/forge.js";

// Seals a forged sigil with the server's Ed25519 key (same key as receipts; the "mph-seal-v2"
// message prefix keeps the two kinds of signature from ever being confused).
export function sigilSealer(keys) {
  return {
    seal(sigil) {
      const { payloadDigest, lineageRoot, message } = sealMessage(sigil);
      return { alg: "Ed25519", canonicalization: "JCS-RFC8785", keyId: keys.keyId, sealedFields: SEALED_FIELDS, payloadDigest,
        signature: keys.sign(message), sealedAt: new Date().toISOString(), lineageRoot, prevSealDigest: null };
    },
    // True only for sigils this server sealed whose signature checks out over the recomputed digests.
    check(sigil) {
      const seal = sigil?.cryptographicSeal;
      if (!seal || seal.keyId !== keys.keyId || JSON.stringify(seal.sealedFields) !== JSON.stringify(SEALED_FIELDS)) return false;
      const { payloadDigest, lineageRoot, message } = sealMessage(sigil);
      return payloadDigest === seal.payloadDigest && lineageRoot === seal.lineageRoot && keys.verify(message, seal.signature);
    },
  };
}

const SAVINGS_KINDS = ["general", "emergency", "side-income", "subscription"];
const str = (v, max) => String(v ?? "").trim().slice(0, max);
const num = v => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Each handler validates its own input and calls one game action. Nothing else is reachable.
const HANDLERS = {
  "profile.create": (g, b) => {
    if (g.state.profile) throw new HttpError(409, "This account already has a profile.");
    const name = str(b.name, 32);
    if (!name) throw new HttpError(400, "A name is required.");
    if (!g.classes.some(c => c.id === b.classId)) throw new HttpError(400, "Unknown identity class.");
    return g.startJourney({ name, classId: b.classId, monthlyExpenses: num(b.monthlyExpenses) });
  },
  "profile.update": (g, b) => {
    requireProfile(g);
    const patch = {};
    if (b.name !== undefined && str(b.name, 32)) patch.name = str(b.name, 32);
    if (b.classId !== undefined) {
      if (!g.classes.some(c => c.id === b.classId)) throw new HttpError(400, "Unknown identity class.");
      patch.classId = b.classId;
    }
    if (b.monthlyExpenses !== undefined) patch.monthlyExpenses = num(b.monthlyExpenses);
    return g.updateProfile(patch);
  },
  // A note (for note-proven tasks) is checked by the game rules; anything longer than they allow is refused there.
  "task.complete": (g, b) => { requireProfile(g); return g.completeTask(str(b.taskId, 40), { note: typeof b.note === "string" ? b.note.slice(0, 8000) : undefined }); },
  "savings.self-report": (g, b) => {
    requireProfile(g);
    if (!SAVINGS_KINDS.includes(b.kind)) throw new HttpError(400, "Unknown savings type.");
    return g.logSavings({ amount: b.amount, kind: b.kind, note: str(b.note, 120) });
  },
  "sigil.equip": (g, b) => { requireProfile(g); return g.equip(str(b.sigilId, 40)); },
  "sigil.unequip": (g, b) => { requireProfile(g); return g.unequip(str(b.sigilId, 40)); },
  "sigil.evolve": (g, b) => { requireProfile(g); return g.evolve(str(b.sigilId, 40)); },
  "sigil.invoke": (g, b) => { requireProfile(g); return g.invoke(str(b.sigilId, 40)); },
  "sigil.forge": (g, b) => {
    requireProfile(g);
    if (!b.draft || typeof b.draft !== "object" || Array.isArray(b.draft)) throw new HttpError(400, "A sigil draft is required.");
    // Only the draft is read. Rarity, realm, id, seal and owner are always computed here.
    return g.forgeSigil(b.draft);
  },
  "sigil.verify": async (g, b) => {
    requireProfile(g);
    const id = str(b.sigilId, 40);
    if (!g.sigil(id)) throw new HttpError(404, "Unknown sigil.");
    return g.verify(id);
  },
};
function requireProfile(g) { if (!g.state.profile) throw new HttpError(409, "Create a profile first."); }

export function createAuthority({ store, keys, loadContent, dev }) {
  const environment = dev ? "development" : "production";
  const sealer = sigilSealer(keys);

  async function open(user) {
    const content = await loadContent();
    const game = createGame(content, {
      mode: "authority",
      allowTimeTravel: dev,
      storage: { load: () => user.state, save: s => { user.state = s; } },
      onUnlock: (achievement, bindings, state) => issueReceipt({ keys, userRef: user.userRef, achievement, bindings, state, environment }),
      // Every event is recorded through the chronicle; the receipt key is named as the issuer of receipts.
      chronicle: journal,
      issuer: "server:" + keys.keyId,
      ownerRef: user.userRef,
      sealSigil: sealer.seal,
      checkSealSignature: sealer.check,
    });
    return game;
  }
  async function commit(user, game) {
    user.state = game.state;
    chainEvents(user.state);
    await store.save(user);
  }

  return {
    environment,
    async state(userId) {
      return store.withUser(userId, async () => {
        const user = await store.load(userId);
        const game = await open(user);
        return { userRef: user.userRef, state: game.state };
      });
    },

    async event(userId, body) {
      return store.withUser(userId, async () => {
        const user = await store.load(userId);
        const game = await open(user);
        let result;
        if (body.type === "account.reset") {
          // Starting over revokes every receipt the old progress earned.
          await store.revoke(Object.values(game.state.receipts || {}).map(r => r.payload.receiptId));
          game.reset();
          result = { ok: true, notices: [] };
        } else if (body.type === "clock.advance") {
          if (!dev) throw new HttpError(403, "Time travel is disabled on this server.");
          result = game.advanceDay();
        } else {
          const handler = HANDLERS[body.type];
          if (!handler) throw new HttpError(400, `Unknown event type: ${String(body.type).slice(0, 40)}`);
          result = await handler(game, body);
        }
        await commit(user, game);
        return { result, state: game.state };
      });
    },

    // A "with someone" task, after the partner confirmed it (server/referrals.mjs). With check: true it
    // only reports whether this player could still be paid for the task, without changing anything.
    async withPartner(userId, taskId, partner, { check = false } = {}) {
      return store.withUser(userId, async () => {
        const user = await store.load(userId);
        const game = await open(user);
        if (!game.state.profile) throw new HttpError(409, "Create a profile first.");
        const task = game.content.taskById[taskId];
        if (check) return { ok: Boolean(task) && game.repeatIndex(task) < 3 };
        const result = game.completeWith(taskId, partner);
        if (result.ok) await commit(user, game);
        return { result, state: game.state };
      });
    },

    // From a linked-account provider (or the dev simulator). The client can never call this path
    // with source "provider": it requires the provider token.
    async evidence(userId, records, source) {
      return store.withUser(userId, async () => {
        const user = await store.load(userId);
        const game = await open(user);
        if (!game.state.profile) throw new HttpError(409, "That account has no profile yet.");
        const result = game.addEvidence(records, source);
        if (!result.ok) throw new HttpError(400, result.reason);
        await commit(user, game);
        return { result, state: game.state };
      });
    },
  };
}
