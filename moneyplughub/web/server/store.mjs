// Account store on SQLite (Node's built-in node:sqlite, no dependencies). The database is
// web/.data/moneyplughub.db (gitignored). Every method is async and the interface is small, so a
// Postgres implementation can replace this file without changing the server or the authority.
//
// Game state is stored as a JSON document per user with an optimistic version column; auth data
// (passkeys, sessions, challenges, recovery codes) lives in normal tables. On first start, accounts
// from the old JSON-file store (web/.data/users/*.json) are imported automatically.
import { DatabaseSync } from "node:sqlite";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";

const sha256 = v => createHash("sha256").update(String(v)).digest("hex");
const now = () => Date.now();

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  user_ref TEXT NOT NULL UNIQUE,
  user_handle TEXT NOT NULL UNIQUE,          -- opaque WebAuthn user.id (base64url)
  display_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  state_json TEXT,
  state_version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,                       -- credential id (base64url)
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key_jwk TEXT NOT NULL,
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  backed_up INTEGER NOT NULL DEFAULT 0,
  nickname TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS credentials_user ON credentials(user_id);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS challenges (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                        -- register | login | add-passkey
  challenge TEXT NOT NULL,
  user_id TEXT,                              -- existing user (add-passkey, legacy claim)
  pending_user_id TEXT,                      -- new user being registered
  pending_handle TEXT,
  display_name TEXT,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recovery_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS legacy_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS revoked_receipts (receipt_id TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS identities (     -- external sign-in accounts (Google)
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,                     -- the provider's stable account id ("sub")
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,                                -- only when the provider says it's verified; shown in Profile
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS identities_user ON identities(user_id);
CREATE TABLE IF NOT EXISTS bank_items (     -- linked bank connections (Plaid "items")
  item_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  access_token_enc TEXT NOT NULL,            -- AES-256-GCM (secretbox.mjs); the plain token is never stored
  institution TEXT,
  state_json TEXT NOT NULL DEFAULT '{}',     -- accounts (type, role, last balance) and recurring-stream state; no transactions
  cursor TEXT,
  created_at INTEGER NOT NULL,
  last_sync_at INTEGER,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS bank_items_user ON bank_items(user_id);
CREATE TABLE IF NOT EXISTS bank_seen (      -- ids of transactions/streams already turned into evidence, so re-syncs never double count
  item_id TEXT NOT NULL REFERENCES bank_items(item_id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  PRIMARY KEY (item_id, ref)
);
CREATE TABLE IF NOT EXISTS oauth_states (   -- pending "Continue with Google" round trips (single use, 10 minutes)
  state TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,                -- hash of the mph_oauth cookie that ties the round trip to one browser
  code_verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  mode TEXT NOT NULL,                        -- login | link
  user_id TEXT,                              -- link: the signed-in user who started it
  legacy_user_id TEXT,                       -- login: an old device account to claim
  invite_ok INTEGER NOT NULL DEFAULT 0,      -- a valid invite code came with this sign-in
  expires_at INTEGER NOT NULL
);
`;

export class ConflictError extends Error {}

export async function openStore(dataDir, { sessionTtlMs = 30 * 86400e3 } = {}) {
  await fs.mkdir(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, "moneyplughub.db"));
  db.exec(SCHEMA);
  // Columns added after the first release of a table.
  const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
  if (!hasColumn("oauth_states", "invite_ok")) db.exec("ALTER TABLE oauth_states ADD COLUMN invite_ok INTEGER NOT NULL DEFAULT 0");
  const q = sql => db.prepare(sql);
  const tx = fn => { db.exec("BEGIN IMMEDIATE"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };

  // Server-wide salt for userRef. Reuse the old salt.txt so refs stay stable after migration.
  let salt = q("SELECT value FROM meta WHERE key = 'salt'").get()?.value;
  if (!salt) {
    try { salt = (await fs.readFile(path.join(dataDir, "salt.txt"), "utf8")).trim(); } catch { salt = randomBytes(32).toString("hex"); }
    q("INSERT INTO meta (key, value) VALUES ('salt', ?)").run(salt);
  }
  const userRefFor = id => "uh_" + createHmac("sha256", salt).update(id).digest("hex").slice(0, 16);

  await migrateJsonStore(dataDir, db, userRefFor);

  const revoked = new Set(q("SELECT receipt_id FROM revoked_receipts").all().map(r => r.receipt_id));
  const rowToUser = r => r && {
    id: r.id, userRef: r.user_ref, userHandle: r.user_handle, displayName: r.display_name, createdAt: r.created_at,
    state: r.state_json ? JSON.parse(r.state_json) : null, version: r.state_version,
  };

  // Per-user queue so one process never interleaves read-modify-write on an account. The version
  // check in save() catches the multi-process case.
  const queues = new Map();
  const serialize = (id, fn) => {
    const run = (queues.get(id) || Promise.resolve()).then(fn, fn);
    queues.set(id, run.catch(() => {}));
    return run;
  };

  // Housekeeping: expired challenges and sessions.
  const sweep = () => { for (const t of ["challenges", "sessions", "oauth_states"]) q(`DELETE FROM ${t} WHERE expires_at < ?`).run(now()); };
  sweep();
  setInterval(sweep, 10 * 60e3).unref();

  return {
    revoked,
    userRefFor,
    close: () => db.close(),

    // ---------- users and game state
    async load(id) { return rowToUser(q("SELECT * FROM users WHERE id = ?").get(id)); },
    async save(user) {
      const res = q("UPDATE users SET state_json = ?, state_version = state_version + 1 WHERE id = ? AND state_version = ?")
        .run(JSON.stringify(user.state), user.id, user.version);
      if (res.changes !== 1) throw new ConflictError("This account was changed by another request. Try again.");
      user.version += 1;
    },
    withUser: (id, fn) => serialize(id, fn),
    userIdForRef: async ref => q("SELECT id FROM users WHERE user_ref = ?").get(ref)?.id || null,
    async revoke(receiptIds) {
      tx(() => { for (const r of receiptIds) { q("INSERT OR IGNORE INTO revoked_receipts (receipt_id, revoked_at) VALUES (?, ?)").run(r, now()); revoked.add(r); } });
    },

    // ---------- WebAuthn challenges (single use, 5 minutes)
    async createChallenge({ kind, userId = null, pendingUserId = null, pendingHandle = null, displayName = null }) {
      const id = randomBytes(16).toString("base64url");
      const challenge = randomBytes(32).toString("base64url");
      q("INSERT INTO challenges (id, kind, challenge, user_id, pending_user_id, pending_handle, display_name, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, kind, challenge, userId, pendingUserId, pendingHandle, displayName, now() + 5 * 60e3);
      return { id, challenge };
    },
    async takeChallenge(id, kind) {
      return tx(() => {
        const row = q("SELECT * FROM challenges WHERE id = ? AND kind = ?").get(String(id), kind);
        if (row) q("DELETE FROM challenges WHERE id = ?").run(row.id);
        return row && row.expires_at >= now() ? row : null;
      });
    },

    // ---------- registration
    async createUserWithCredential({ userId, userHandle, displayName, credential }) {
      return tx(() => {
        q("INSERT INTO users (id, user_ref, user_handle, display_name, created_at) VALUES (?, ?, ?, ?, ?)").run(userId, userRefFor(userId), userHandle, displayName, now());
        insertCredential(userId, credential);
        return rowToUser(q("SELECT * FROM users WHERE id = ?").get(userId));
      });
    },
    async addCredential(userId, credential) { tx(() => insertCredential(userId, credential)); },
    async credential(id) {
      const r = q("SELECT * FROM credentials WHERE id = ?").get(String(id));
      return r && { id: r.id, userId: r.user_id, publicKeyJwk: JSON.parse(r.public_key_jwk), alg: r.alg, signCount: r.sign_count };
    },
    async touchCredential(id, signCount) { q("UPDATE credentials SET sign_count = ?, last_used_at = ? WHERE id = ?").run(signCount, now(), id); },
    async listCredentials(userId) {
      return q("SELECT id, nickname, created_at, last_used_at, backed_up, transports FROM credentials WHERE user_id = ? ORDER BY created_at").all(userId)
        .map(r => ({ id: r.id, nickname: r.nickname, createdAt: r.created_at, lastUsedAt: r.last_used_at, backedUp: Boolean(r.backed_up), transports: r.transports ? r.transports.split(",") : [] }));
    },
    async removeCredential(userId, id) {
      return tx(() => {
        const count = q("SELECT COUNT(*) AS n FROM credentials WHERE user_id = ?").get(userId).n;
        const others = q("SELECT COUNT(*) AS n FROM identities WHERE user_id = ?").get(userId).n;
        if (count <= 1 && others === 0) return { ok: false, reason: "You can't remove your only way to sign in. Add another passkey or link Google first." };
        const res = q("DELETE FROM credentials WHERE user_id = ? AND id = ?").run(userId, String(id));
        return res.changes ? { ok: true } : { ok: false, reason: "That passkey isn't on your account." };
      });
    },
    userIdForHandle: async handle => q("SELECT id FROM users WHERE user_handle = ?").get(String(handle))?.id || null,

    // ---------- sessions (cookie value is random; only its hash is stored)
    async createSession(userId, userAgent) {
      const token = randomBytes(32).toString("base64url");
      q("INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sha256(token), userId, now(), now(), now() + sessionTtlMs, String(userAgent || "").slice(0, 200));
      return { token, maxAgeMs: sessionTtlMs };
    },
    async sessionUser(token) {
      if (!token) return null;
      const row = q("SELECT user_id, expires_at, last_seen_at FROM sessions WHERE id_hash = ?").get(sha256(token));
      if (!row || row.expires_at < now()) return null;
      // Sliding expiry, written at most once an hour.
      if (now() - row.last_seen_at > 3600e3) q("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?").run(now(), now() + sessionTtlMs, sha256(token));
      return row.user_id;
    },
    async endSession(token) { q("DELETE FROM sessions WHERE id_hash = ?").run(sha256(token || "")); },
    async endAllSessions(userId) { q("DELETE FROM sessions WHERE user_id = ?").run(userId); },

    // ---------- recovery codes (shown once; stored hashed; single use)
    async replaceRecoveryCodes(userId) {
      const codes = Array.from({ length: 8 }, () => recoveryCode());
      tx(() => {
        q("DELETE FROM recovery_codes WHERE user_id = ?").run(userId);
        for (const c of codes) q("INSERT INTO recovery_codes (code_hash, user_id, created_at) VALUES (?, ?, ?)").run(sha256(normalizeCode(c)), userId, now());
      });
      return codes;
    },
    async useRecoveryCode(code) {
      return tx(() => {
        const row = q("SELECT user_id FROM recovery_codes WHERE code_hash = ? AND used_at IS NULL").get(sha256(normalizeCode(code)));
        if (!row) return null;
        q("UPDATE recovery_codes SET used_at = ? WHERE code_hash = ?").run(now(), sha256(normalizeCode(code)));
        return row.user_id;
      });
    },
    async recoveryCodesLeft(userId) { return q("SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL").get(userId).n; },

    // ---------- legacy device tokens from the anonymous-account era (claimable once)
    async legacyUser(token) { return q("SELECT user_id FROM legacy_tokens WHERE token_hash = ?").get(sha256(token || ""))?.user_id || null; },
    async dropLegacyTokens(userId) { q("DELETE FROM legacy_tokens WHERE user_id = ?").run(userId); },
    // ---------- linked banks
    async addBankItem({ itemId, userId, provider, accessTokenEnc, institution, state }) {
      q("INSERT INTO bank_items (item_id, user_id, provider, access_token_enc, institution, state_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(itemId, userId, provider, accessTokenEnc, institution || null, JSON.stringify(state || {}), now());
    },
    async bankItem(itemId) {
      const r = q("SELECT * FROM bank_items WHERE item_id = ?").get(String(itemId || ""));
      return r && { itemId: r.item_id, userId: r.user_id, provider: r.provider, accessTokenEnc: r.access_token_enc, institution: r.institution,
        state: JSON.parse(r.state_json), cursor: r.cursor, createdAt: r.created_at, lastSyncAt: r.last_sync_at, lastError: r.last_error };
    },
    async bankItems(userId) {
      const ids = userId ? q("SELECT item_id FROM bank_items WHERE user_id = ? ORDER BY created_at").all(userId) : q("SELECT item_id FROM bank_items").all();
      return Promise.all(ids.map(r => this.bankItem(r.item_id)));
    },
    async saveBankItem(item) {
      q("UPDATE bank_items SET state_json = ?, cursor = ?, last_sync_at = ?, last_error = ? WHERE item_id = ?")
        .run(JSON.stringify(item.state), item.cursor || null, item.lastSyncAt || null, item.lastError || null, item.itemId);
    },
    async removeBankItem(itemId) { q("DELETE FROM bank_items WHERE item_id = ?").run(itemId); },
    // Refs not yet turned into evidence for this item. Mark them only after the evidence is saved.
    async unseen(itemId, refs) { return refs.filter(ref => !q("SELECT 1 FROM bank_seen WHERE item_id = ? AND ref = ?").get(itemId, String(ref))); },
    async markSeen(itemId, refs) { tx(() => { for (const ref of refs) q("INSERT OR IGNORE INTO bank_seen (item_id, ref) VALUES (?, ?)").run(itemId, String(ref)); }); },

    // Consistent snapshot of the whole database into one file (safe while the server runs).
    async backup(destFile) { db.exec(`VACUUM INTO '${String(destFile).replace(/'/g, "''")}'`); },
    async renameUser(userId, displayName) { q("UPDATE users SET display_name = ? WHERE id = ?").run(displayName, userId); },

    // ---------- external identities (Google)
    async createOAuthState({ browserHash, codeVerifier, nonce, mode, userId = null, legacyUserId = null, inviteOk = false }) {
      const state = randomBytes(24).toString("base64url");
      q("INSERT INTO oauth_states (state, browser_hash, code_verifier, nonce, mode, user_id, legacy_user_id, invite_ok, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(state, browserHash, codeVerifier, nonce, mode, userId, legacyUserId, inviteOk ? 1 : 0, now() + 10 * 60e3);
      return state;
    },
    async takeOAuthState(state) {
      return tx(() => {
        const row = q("SELECT * FROM oauth_states WHERE state = ?").get(String(state || ""));
        if (row) q("DELETE FROM oauth_states WHERE state = ?").run(row.state);
        return row && row.expires_at >= now() ? row : null;
      });
    },
    async identityUser(provider, subject) {
      const row = q("SELECT user_id FROM identities WHERE provider = ? AND subject = ?").get(provider, String(subject));
      if (row) q("UPDATE identities SET last_used_at = ? WHERE provider = ? AND subject = ?").run(now(), provider, String(subject));
      return row?.user_id || null;
    },
    async addIdentity(userId, { provider, subject, email }) {
      tx(() => {
        if (q("SELECT 1 FROM identities WHERE user_id = ? AND provider = ?").get(userId, provider)) throw new ConflictError(`This account already has a ${provider} sign-in linked.`);
        q("INSERT INTO identities (provider, subject, user_id, email, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)").run(provider, String(subject), userId, email || null, now(), now());
      });
    },
    async createUserWithIdentity({ userId, userHandle, displayName, identity }) {
      return tx(() => {
        q("INSERT INTO users (id, user_ref, user_handle, display_name, created_at) VALUES (?, ?, ?, ?, ?)").run(userId, userRefFor(userId), userHandle, displayName, now());
        q("INSERT INTO identities (provider, subject, user_id, email, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)").run(identity.provider, String(identity.subject), userId, identity.email || null, now(), now());
        return rowToUser(q("SELECT * FROM users WHERE id = ?").get(userId));
      });
    },
    async listIdentities(userId) {
      return q("SELECT provider, email, created_at, last_used_at FROM identities WHERE user_id = ? ORDER BY created_at").all(userId)
        .map(r => ({ provider: r.provider, email: r.email, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
    },
    async removeIdentity(userId, provider) {
      return tx(() => {
        const passkeys = q("SELECT COUNT(*) AS n FROM credentials WHERE user_id = ?").get(userId).n;
        const ids = q("SELECT COUNT(*) AS n FROM identities WHERE user_id = ?").get(userId).n;
        if (passkeys === 0 && ids <= 1) return { ok: false, reason: `Add a passkey before unlinking ${provider === "google" ? "Google" : provider}, so you can still sign in.` };
        const res = q("DELETE FROM identities WHERE user_id = ? AND provider = ?").run(userId, provider);
        return res.changes ? { ok: true } : { ok: false, reason: "That sign-in isn't linked to your account." };
      });
    },
  };

  function insertCredential(userId, c) {
    q("INSERT INTO credentials (id, user_id, public_key_jwk, alg, sign_count, transports, backed_up, nickname, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.id, userId, JSON.stringify(c.publicKeyJwk), c.alg, c.signCount, (c.transports || []).join(","), c.backedUp ? 1 : 0, c.nickname || null, now());
  }
}

const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function recoveryCode() {
  const b = randomBytes(12);
  let s = "";
  for (let i = 0; i < 12; i++) s += CROCK[b[i] & 31];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}
const normalizeCode = c => String(c || "").toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");

// Imports accounts from the old file store once, keeping ids, userRefs, state and revocations.
// Old device tokens become claimable: the user adds a passkey and the progress moves to it.
async function migrateJsonStore(dataDir, db, userRefFor) {
  const usersDir = path.join(dataDir, "users");
  let files;
  try { files = (await fs.readdir(usersDir)).filter(f => f.endsWith(".json")); } catch { return; }
  const index = JSON.parse(await fs.readFile(path.join(dataDir, "index.json"), "utf8").catch(() => '{"tokens":{}}'));
  const revoked = JSON.parse(await fs.readFile(path.join(dataDir, "revoked.json"), "utf8").catch(() => "[]"));
  const tokensByUser = {};
  for (const [hash, id] of Object.entries(index.tokens || {})) (tokensByUser[id] ||= []).push(hash);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const f of files) {
      const u = JSON.parse(await fs.readFile(path.join(usersDir, f), "utf8"));
      db.prepare("INSERT OR IGNORE INTO users (id, user_ref, user_handle, display_name, created_at, state_json) VALUES (?, ?, ?, ?, ?, ?)")
        .run(u.id, u.userRef || userRefFor(u.id), randomBytes(16).toString("base64url"), u.state?.profile?.name || "Player", Date.parse(u.createdAt) || Date.now(), u.state ? JSON.stringify(u.state) : null);
      for (const h of tokensByUser[u.id] || []) db.prepare("INSERT OR IGNORE INTO legacy_tokens (token_hash, user_id) VALUES (?, ?)").run(h, u.id);
    }
    for (const r of revoked) db.prepare("INSERT OR IGNORE INTO revoked_receipts (receipt_id, revoked_at) VALUES (?, ?)").run(r, Date.now());
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  await fs.rename(usersDir, path.join(dataDir, `users.migrated-${Date.now()}`));
  console.log(`Imported ${files.length} account(s) from the JSON file store into SQLite.`);
}
