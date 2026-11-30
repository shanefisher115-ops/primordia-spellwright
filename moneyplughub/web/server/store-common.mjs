// Shared by the SQLite store (store.mjs, Node) and the D1 store (store-d1.mjs, Cloudflare Workers):
// the table definitions and the small helpers both need. Nothing here may import node:sqlite.
import { createHash, randomBytes } from "node:crypto";

export const sha256 = v => createHash("sha256").update(String(v)).digest("hex");

export const TABLES_SQL = `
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
CREATE TABLE IF NOT EXISTS referrals (      -- who invited whom: one referrer per account, claimed once
  referred_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  referrer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS referrals_referrer ON referrals(referrer_id);
CREATE TABLE IF NOT EXISTS joint_tasks (    -- "with someone" tasks waiting for the partner to confirm
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  from_user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL,                      -- pending | confirmed | declined
  created_at INTEGER NOT NULL,
  responded_at INTEGER,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS joint_tasks_to ON joint_tasks(to_user, status);
CREATE INDEX IF NOT EXISTS joint_tasks_from ON joint_tasks(from_user, status);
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

const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function recoveryCode() {
  const b = randomBytes(12);
  let s = "";
  for (let i = 0; i < 12; i++) s += CROCK[b[i] & 31];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}
export const normalizeCode = c => String(c || "").toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");


// Rows from the referral queries, the same shape from both stores.
export const personRow = r => ({ id: r.id, userRef: r.user_ref, displayName: r.display_name, createdAt: r.created_at, since: r.since });
export const jointRow = r => r && ({
  id: r.id, taskId: r.task_id, fromUser: r.from_user, toUser: r.to_user, status: r.status,
  createdAt: r.created_at, respondedAt: r.responded_at, expiresAt: r.expires_at,
  ...(r.from_ref ? { from: { userRef: r.from_ref, displayName: r.from_name } } : {}),
  ...(r.to_ref ? { to: { userRef: r.to_ref, displayName: r.to_name } } : {}),
});
export const JOINT_SELECT = `SELECT j.*, f.user_ref AS from_ref, f.display_name AS from_name, t.user_ref AS to_ref, t.display_name AS to_name
  FROM joint_tasks j JOIN users f ON f.id = j.from_user JOIN users t ON t.id = j.to_user`;

// Deletes one account. Receipts are revoked from the stored state in the same transaction, so none
// issued a moment earlier can slip through; everything else goes by explicit delete or cascade.
export const DELETE_USER_SQL = [
  `INSERT OR IGNORE INTO revoked_receipts (receipt_id, revoked_at)
     SELECT json_extract(r.value, '$.payload.receiptId'), ?2 FROM users u, json_each(u.state_json, '$.receipts') r
     WHERE u.id = ?1 AND json_extract(r.value, '$.payload.receiptId') IS NOT NULL`,
  "DELETE FROM challenges WHERE ?2 > 0 AND (user_id = ?1 OR pending_user_id = ?1)",
  "DELETE FROM oauth_states WHERE ?2 > 0 AND (user_id = ?1 OR legacy_user_id = ?1)",
  "DELETE FROM users WHERE ?2 > 0 AND id = ?1",
];
export const SESSIONS_SQL = "SELECT created_at AS createdAt, last_seen_at AS lastSeenAt, expires_at AS expiresAt, user_agent AS userAgent FROM sessions WHERE user_id = ?";
export const JOINT_EXPORT_SQL = `SELECT j.task_id AS taskId, j.status, j.created_at AS createdAt, j.responded_at AS respondedAt,
  f.user_ref AS fromRef, t.user_ref AS toRef FROM joint_tasks j JOIN users f ON f.id = j.from_user JOIN users t ON t.id = j.to_user WHERE j.from_user = ?1 OR j.to_user = ?1`;
