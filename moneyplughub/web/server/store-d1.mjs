// Account store on Cloudflare D1, for the Worker (worker/index.mjs). Same interface and tables as the
// SQLite store in store.mjs, so the app, auth, bank and authority code don't know which one they use.
//
// D1 has no interactive transactions. Multi-row writes go through db.batch() (atomic), and
// read-then-write steps are single statements (DELETE ... RETURNING, conditional UPDATE/DELETE), so
// two requests can't both take the same challenge or use the same recovery code.
import { createHmac, randomBytes } from "node:crypto";
import { ConflictError } from "./errors.mjs";
import { TABLES_SQL, sha256, recoveryCode, normalizeCode, personRow, jointRow, JOINT_SELECT, DELETE_USER_SQL, SESSIONS_SQL, JOINT_EXPORT_SQL } from "./store-common.mjs";

export { ConflictError };

const now = () => Date.now();
const MAX_PARAMS = 90; // D1 allows 100 bound parameters per statement

// Creates the tables on first use in each isolate (CREATE TABLE IF NOT EXISTS is cheap and idempotent).
let schemaReady = null;
function ensureSchema(db) {
  // Drop "--" comments first: some contain semicolons.
  const statements = TABLES_SQL.replace(/--[^\n]*/g, "").split(";").map(s => s.trim()).filter(Boolean);
  schemaReady ||= db.batch(statements.map(s => db.prepare(s))).catch(err => { schemaReady = null; throw err; });
  return schemaReady;
}

export async function openD1Store(db, { sessionTtlMs = 30 * 86400e3 } = {}) {
  await ensureSchema(db);
  const q = (sql, ...args) => db.prepare(sql).bind(...args);
  const first = (sql, ...args) => q(sql, ...args).first();
  const all = async (sql, ...args) => (await q(sql, ...args).all()).results;
  const run = async (sql, ...args) => (await q(sql, ...args).run()).meta;

  // Server-wide salt for userRef, created once.
  await run("INSERT OR IGNORE INTO meta (key, value) VALUES ('salt', ?)", randomBytes(32).toString("hex"));
  const salt = (await first("SELECT value FROM meta WHERE key = 'salt'")).value;
  const userRefFor = id => "uh_" + createHmac("sha256", salt).update(id).digest("hex").slice(0, 16);

  const rowToUser = r => r && {
    id: r.id, userRef: r.user_ref, userHandle: r.user_handle, displayName: r.display_name, createdAt: r.created_at,
    state: r.state_json ? JSON.parse(r.state_json) : null, version: r.state_version,
  };
  const loadUser = async id => rowToUser(await first("SELECT * FROM users WHERE id = ?", id));

  // Per-user queue within this isolate. The version check in save() catches everything else.
  const queues = new Map();
  const serialize = (id, fn) => {
    const run = (queues.get(id) || Promise.resolve()).then(fn, fn);
    queues.set(id, run.catch(() => {}));
    run.finally(() => { if (queues.get(id) === run) queues.delete(id); }).catch(() => {});
    return run;
  };
  const insertCredential = (userId, c) => q(
    "INSERT INTO credentials (id, user_id, public_key_jwk, alg, sign_count, transports, backed_up, nickname, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    c.id, userId, JSON.stringify(c.publicKeyJwk), c.alg, c.signCount, (c.transports || []).join(","), c.backedUp ? 1 : 0, c.nickname || null, now());
  const insertUser = (userId, userHandle, displayName) => q(
    "INSERT INTO users (id, user_ref, user_handle, display_name, created_at) VALUES (?, ?, ?, ?, ?)", userId, userRefFor(userId), userHandle, displayName, now());
  const chunks = list => { const out = []; for (let i = 0; i < list.length; i += MAX_PARAMS) out.push(list.slice(i, i + MAX_PARAMS)); return out; };

  const store = {
    userRefFor,
    async revokedSet() { return new Set((await all("SELECT receipt_id FROM revoked_receipts")).map(r => r.receipt_id)); },
    async sweep() {
      await db.batch([
        ...["challenges", "sessions", "oauth_states"].map(t => q(`DELETE FROM ${t} WHERE expires_at < ?`, now())),
        q("UPDATE joint_tasks SET status = 'expired' WHERE status = 'pending' AND expires_at < ?", now()),
      ]);
    },

    // ---------- users and game state
    load: loadUser,
    async save(user) {
      const meta = await run("UPDATE users SET state_json = ?, state_version = state_version + 1 WHERE id = ? AND state_version = ?", JSON.stringify(user.state), user.id, user.version);
      if (meta.changes !== 1) throw new ConflictError("This account was changed by another request. Try again.");
      user.version += 1;
    },
    withUser: (id, fn) => serialize(id, fn),
    userIdForRef: async ref => (await first("SELECT id FROM users WHERE user_ref = ?", ref))?.id || null,
    async revoke(receiptIds) {
      if (!receiptIds.length) return;
      await db.batch(receiptIds.map(r => q("INSERT OR IGNORE INTO revoked_receipts (receipt_id, revoked_at) VALUES (?, ?)", r, now())));
    },

    // ---------- WebAuthn challenges (single use, 5 minutes)
    async createChallenge({ kind, userId = null, pendingUserId = null, pendingHandle = null, displayName = null }) {
      const id = randomBytes(16).toString("base64url");
      const challenge = randomBytes(32).toString("base64url");
      await run("INSERT INTO challenges (id, kind, challenge, user_id, pending_user_id, pending_handle, display_name, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id, kind, challenge, userId, pendingUserId, pendingHandle, displayName, now() + 5 * 60e3);
      return { id, challenge };
    },
    async takeChallenge(id, kind) {
      const row = await first("DELETE FROM challenges WHERE id = ? AND kind = ? RETURNING *", String(id), kind);
      return row && row.expires_at >= now() ? row : null;
    },

    // ---------- registration
    async createUserWithCredential({ userId, userHandle, displayName, credential }) {
      await db.batch([insertUser(userId, userHandle, displayName), insertCredential(userId, credential)]);
      return loadUser(userId);
    },
    async addCredential(userId, credential) { await insertCredential(userId, credential).run(); },
    async credential(id) {
      const r = await first("SELECT * FROM credentials WHERE id = ?", String(id));
      return r && { id: r.id, userId: r.user_id, publicKeyJwk: JSON.parse(r.public_key_jwk), alg: r.alg, signCount: r.sign_count };
    },
    async touchCredential(id, signCount) { await run("UPDATE credentials SET sign_count = ?, last_used_at = ? WHERE id = ?", signCount, now(), id); },
    async listCredentials(userId) {
      return (await all("SELECT id, nickname, created_at, last_used_at, backed_up, transports FROM credentials WHERE user_id = ? ORDER BY created_at", userId))
        .map(r => ({ id: r.id, nickname: r.nickname, createdAt: r.created_at, lastUsedAt: r.last_used_at, backedUp: Boolean(r.backed_up), transports: r.transports ? r.transports.split(",") : [] }));
    },
    async removeCredential(userId, id) {
      // One statement: only delete when another way to sign in remains.
      const meta = await run(`DELETE FROM credentials WHERE user_id = ?1 AND id = ?2
        AND ((SELECT COUNT(*) FROM credentials WHERE user_id = ?1) > 1 OR (SELECT COUNT(*) FROM identities WHERE user_id = ?1) > 0)`, userId, String(id));
      if (meta.changes) return { ok: true };
      const exists = await first("SELECT 1 AS x FROM credentials WHERE user_id = ? AND id = ?", userId, String(id));
      return { ok: false, reason: exists ? "You can't remove your only way to sign in. Add another passkey or link Google first." : "That passkey isn't on your account." };
    },
    userIdForHandle: async handle => (await first("SELECT id FROM users WHERE user_handle = ?", String(handle)))?.id || null,

    // ---------- sessions (cookie value is random; only its hash is stored)
    async createSession(userId, userAgent) {
      const token = randomBytes(32).toString("base64url");
      await run("INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
        sha256(token), userId, now(), now(), now() + sessionTtlMs, String(userAgent || "").slice(0, 200));
      return { token, maxAgeMs: sessionTtlMs };
    },
    async sessionUser(token) {
      if (!token) return null;
      const row = await first("SELECT user_id, expires_at, last_seen_at FROM sessions WHERE id_hash = ?", sha256(token));
      if (!row || row.expires_at < now()) return null;
      // Sliding expiry, written at most once an hour.
      if (now() - row.last_seen_at > 3600e3) await run("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?", now(), now() + sessionTtlMs, sha256(token));
      return row.user_id;
    },
    async endSession(token) { await run("DELETE FROM sessions WHERE id_hash = ?", sha256(token || "")); },
    async endAllSessions(userId) { await run("DELETE FROM sessions WHERE user_id = ?", userId); },

    // ---------- recovery codes (shown once; stored hashed; single use)
    async replaceRecoveryCodes(userId) {
      const codes = Array.from({ length: 8 }, () => recoveryCode());
      await db.batch([
        q("DELETE FROM recovery_codes WHERE user_id = ?", userId),
        ...codes.map(c => q("INSERT INTO recovery_codes (code_hash, user_id, created_at) VALUES (?, ?, ?)", sha256(normalizeCode(c)), userId, now())),
      ]);
      return codes;
    },
    async useRecoveryCode(code) {
      const row = await first("UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL RETURNING user_id", now(), sha256(normalizeCode(code)));
      return row?.user_id || null;
    },
    async recoveryCodesLeft(userId) { return (await first("SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL", userId)).n; },

    // ---------- legacy device tokens from the anonymous-account era (claimable once)
    async legacyUser(token) { return (await first("SELECT user_id FROM legacy_tokens WHERE token_hash = ?", sha256(token || "")))?.user_id || null; },
    async dropLegacyTokens(userId) { await run("DELETE FROM legacy_tokens WHERE user_id = ?", userId); },

    // ---------- linked banks
    async addBankItem({ itemId, userId, provider, accessTokenEnc, institution, state }) {
      await run("INSERT INTO bank_items (item_id, user_id, provider, access_token_enc, institution, state_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        itemId, userId, provider, accessTokenEnc, institution || null, JSON.stringify(state || {}), now());
    },
    async bankItem(itemId) {
      const r = await first("SELECT * FROM bank_items WHERE item_id = ?", String(itemId || ""));
      return r && { itemId: r.item_id, userId: r.user_id, provider: r.provider, accessTokenEnc: r.access_token_enc, institution: r.institution,
        state: JSON.parse(r.state_json), cursor: r.cursor, createdAt: r.created_at, lastSyncAt: r.last_sync_at, lastError: r.last_error };
    },
    async bankItems(userId) {
      const ids = userId ? await all("SELECT item_id FROM bank_items WHERE user_id = ? ORDER BY created_at", userId) : await all("SELECT item_id FROM bank_items");
      return Promise.all(ids.map(r => store.bankItem(r.item_id)));
    },
    async saveBankItem(item) {
      await run("UPDATE bank_items SET state_json = ?, cursor = ?, last_sync_at = ?, last_error = ? WHERE item_id = ?",
        JSON.stringify(item.state), item.cursor || null, item.lastSyncAt || null, item.lastError || null, item.itemId);
    },
    async removeBankItem(itemId) { await run("DELETE FROM bank_items WHERE item_id = ?", itemId); },
    // Refs not yet turned into evidence for this item. Mark them only after the evidence is saved.
    async unseen(itemId, refs) {
      const seen = new Set();
      for (const part of chunks(refs.map(String))) {
        const rows = await all(`SELECT ref FROM bank_seen WHERE item_id = ? AND ref IN (${part.map(() => "?").join(",")})`, itemId, ...part);
        for (const r of rows) seen.add(r.ref);
      }
      return refs.filter(ref => !seen.has(String(ref)));
    },
    async markSeen(itemId, refs) {
      if (!refs.length) return;
      await db.batch(refs.map(ref => q("INSERT OR IGNORE INTO bank_seen (item_id, ref) VALUES (?, ?)", itemId, String(ref))));
    },

    async backup() { throw new Error("D1 keeps its own point-in-time history (Time Travel); there is no file backup."); },
    async renameUser(userId, displayName) { await run("UPDATE users SET display_name = ? WHERE id = ?", displayName, userId); },

    // ---------- your data (account.mjs)
    async sessionStartedAt(token) { return (await first("SELECT created_at FROM sessions WHERE id_hash = ?", sha256(token || "")))?.created_at ?? null; },
    async accountRecords(userId) { return { sessions: await all(SESSIONS_SQL, userId), joint: await all(JOINT_EXPORT_SQL, userId) }; },
    async deleteUser(userId) { const at = now(); await db.batch(DELETE_USER_SQL.map(sql => q(sql, userId, at))); },

    // ---------- referrals and "with someone" tasks
    async addReferral(referredId, referrerId) {
      return (await run("INSERT OR IGNORE INTO referrals (referred_id, referrer_id, created_at) VALUES (?, ?, ?)", referredId, referrerId, now())).changes === 1;
    },
    async referrerOf(userId) {
      const r = await first("SELECT u.id, u.user_ref, u.display_name, u.created_at, r.created_at AS since FROM referrals r JOIN users u ON u.id = r.referrer_id WHERE r.referred_id = ?", userId);
      return r ? personRow(r) : null;
    },
    async referredBy(userId) {
      return (await all("SELECT u.id, u.user_ref, u.display_name, u.created_at, r.created_at AS since FROM referrals r JOIN users u ON u.id = r.referred_id WHERE r.referrer_id = ? ORDER BY r.created_at", userId)).map(personRow);
    },
    async createJoint({ taskId, fromUser, toUser, ttlMs }) {
      const id = "jt_" + randomBytes(10).toString("hex");
      await run("INSERT INTO joint_tasks (id, task_id, from_user, to_user, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)", id, taskId, fromUser, toUser, now(), now() + ttlMs);
      return jointRow(await first(`${JOINT_SELECT} WHERE j.id = ?`, id));
    },
    async jointTask(id) { return jointRow(await first(`${JOINT_SELECT} WHERE j.id = ?`, String(id || ""))); },
    async pendingJoint(taskId, fromUser, toUser) {
      return jointRow(await first(`${JOINT_SELECT} WHERE j.task_id = ? AND j.from_user = ? AND j.to_user = ? AND j.status = 'pending' AND j.expires_at >= ?`, taskId, fromUser, toUser, now()));
    },
    async jointsFor(userId) {
      return (await all(`${JOINT_SELECT} WHERE (j.from_user = ? OR j.to_user = ?) AND j.status = 'pending' AND j.expires_at >= ? ORDER BY j.created_at DESC`, userId, userId, now())).map(jointRow);
    },
    // Single use: only a pending, unexpired request addressed to this user changes, once.
    async respondJoint(id, toUser, status) {
      return (await run("UPDATE joint_tasks SET status = ?, responded_at = ? WHERE id = ? AND to_user = ? AND status = 'pending' AND expires_at >= ?", status, now(), String(id || ""), toUser, now())).changes === 1;
    },

    // ---------- external identities (Google)
    async createOAuthState({ browserHash, codeVerifier, nonce, mode, userId = null, legacyUserId = null, inviteOk = false }) {
      const state = randomBytes(24).toString("base64url");
      await run("INSERT INTO oauth_states (state, browser_hash, code_verifier, nonce, mode, user_id, legacy_user_id, invite_ok, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        state, browserHash, codeVerifier, nonce, mode, userId, legacyUserId, inviteOk ? 1 : 0, now() + 10 * 60e3);
      return state;
    },
    async takeOAuthState(state) {
      const row = await first("DELETE FROM oauth_states WHERE state = ? RETURNING *", String(state || ""));
      return row && row.expires_at >= now() ? row : null;
    },
    async identityUser(provider, subject) {
      const row = await first("UPDATE identities SET last_used_at = ? WHERE provider = ? AND subject = ? RETURNING user_id", now(), provider, String(subject));
      return row?.user_id || null;
    },
    async addIdentity(userId, { provider, subject, email }) {
      const meta = await run(`INSERT INTO identities (provider, subject, user_id, email, created_at, last_used_at)
        SELECT ?1, ?2, ?3, ?4, ?5, ?5 WHERE NOT EXISTS (SELECT 1 FROM identities WHERE user_id = ?3 AND provider = ?1)`,
        provider, String(subject), userId, email || null, now());
      if (!meta.changes) throw new ConflictError(`This account already has a ${provider} sign-in linked.`);
    },
    async createUserWithIdentity({ userId, userHandle, displayName, identity }) {
      await db.batch([
        insertUser(userId, userHandle, displayName),
        q("INSERT INTO identities (provider, subject, user_id, email, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)", identity.provider, String(identity.subject), userId, identity.email || null, now(), now()),
      ]);
      return loadUser(userId);
    },
    async listIdentities(userId) {
      return (await all("SELECT provider, email, created_at, last_used_at FROM identities WHERE user_id = ? ORDER BY created_at", userId))
        .map(r => ({ provider: r.provider, email: r.email, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
    },
    async removeIdentity(userId, provider) {
      const meta = await run(`DELETE FROM identities WHERE user_id = ?1 AND provider = ?2
        AND ((SELECT COUNT(*) FROM credentials WHERE user_id = ?1) > 0 OR (SELECT COUNT(*) FROM identities WHERE user_id = ?1) > 1)`, userId, provider);
      if (meta.changes) return { ok: true };
      const exists = await first("SELECT 1 AS x FROM identities WHERE user_id = ? AND provider = ?", userId, provider);
      return { ok: false, reason: exists ? `Add a passkey before unlinking ${provider === "google" ? "Google" : provider}, so you can still sign in.` : "That sign-in isn't linked to your account." };
    },
  };
  return store;
}
