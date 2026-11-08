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

