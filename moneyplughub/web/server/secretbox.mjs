// Encryption at rest for bank access tokens: AES-256-GCM with a key from MPH_BANK_KEY.
// Make a key with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
// Losing the key means linked banks must be reconnected; leaking it together with the database
// would expose read access to users' accounts, so keep it out of backups and out of git.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export function secretBox(keyB64) {
  const key = keyB64 ? Buffer.from(String(keyB64), "base64") : null;
  if (!key || key.length !== 32) return null;
  return {
    seal(plain, aad = "") {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv);
      c.setAAD(Buffer.from(aad));
      const ct = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
      return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(":");
    },
    open(sealed, aad = "") {
      const [v, iv, tag, ct] = String(sealed).split(":");
      if (v !== "v1") throw new Error("Unknown secret format.");
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
      d.setAAD(Buffer.from(aad));
      d.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
    },
  };
}
