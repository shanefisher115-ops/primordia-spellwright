// File-backed account store under web/.data (gitignored). One JSON file per user, written atomically.
// Swap for a real database in production; the interface is small on purpose.
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";

export async function openStore(dataDir) {
  const usersDir = path.join(dataDir, "users");
  await fs.mkdir(usersDir, { recursive: true });
  const indexFile = path.join(dataDir, "index.json");
  const revokedFile = path.join(dataDir, "revoked.json");
  const saltFile = path.join(dataDir, "salt.txt");

  const readJson = async (f, fallback) => { try { return JSON.parse(await fs.readFile(f, "utf8")); } catch { return fallback; } };
  const writeJson = async (f, v) => { const tmp = `${f}.${process.pid}.tmp`; await fs.writeFile(tmp, JSON.stringify(v)); await fs.rename(tmp, f); };

  let salt; try { salt = (await fs.readFile(saltFile, "utf8")).trim(); } catch { salt = randomBytes(32).toString("hex"); await fs.writeFile(saltFile, salt, { mode: 0o600 }); }
  const index = await readJson(indexFile, { tokens: {}, refs: {} }); // tokenHash -> userId, userRef -> userId
  const revoked = new Set(await readJson(revokedFile, []));
  const userFile = id => path.join(usersDir, `${id.replace(/[^a-z0-9_]/gi, "")}.json`);
  const hashToken = t => createHash("sha256").update(String(t)).digest("hex");

  // Per-user queue so two requests can't interleave read-modify-write on the same account.
  const queues = new Map();
  const serialize = (id, fn) => {
    const run = (queues.get(id) || Promise.resolve()).then(fn, fn);
    queues.set(id, run.catch(() => {}));
    return run;
  };

  return {
    revoked,
    userRefFor: id => "uh_" + createHmac("sha256", salt).update(id).digest("hex").slice(0, 16),
    async createUser() {
      const id = "u_" + randomBytes(10).toString("hex");
      const token = randomBytes(32).toString("base64url");
      const user = { id, userRef: this.userRefFor(id), createdAt: new Date().toISOString(), state: null };
      await writeJson(userFile(id), user);
      index.tokens[hashToken(token)] = id;
      index.refs[user.userRef] = id;
      await writeJson(indexFile, index);
      return { user, token };
    },
    userIdForToken: token => index.tokens[hashToken(token)] || null,
    userIdForRef: ref => index.refs[ref] || null,
    load: id => readJson(userFile(id), null),
    save: user => writeJson(userFile(user.id), user),
    withUser: (id, fn) => serialize(id, fn),
    async revoke(receiptIds) {
      for (const r of receiptIds) revoked.add(r);
      await writeJson(revokedFile, [...revoked]);
    },
  };
}
