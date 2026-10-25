// Ed25519 receipt-signing key. Generated on first start and stored in web/.data/keys.json (gitignored).
// In production, keep the private key in a KMS/HSM and sign through it instead of loading it here.
import { generateKeyPairSync, createPrivateKey, createPublicKey, createHash, sign, verify } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export async function loadKeys(dataDir) {
  const file = path.join(dataDir, "keys.json");
  let stored;
  try {
    stored = JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    const { privateKey } = generateKeyPairSync("ed25519");
    stored = { privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }), createdAt: new Date().toISOString() };
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(file, JSON.stringify(stored, null, 2), { mode: 0o600 });
  }
  const privateKey = createPrivateKey(stored.privateKeyPem);
  const publicKey = createPublicKey(privateKey);
  const spki = publicKey.export({ type: "spki", format: "der" });
  const keyId = "mph-receipts-" + createHash("sha256").update(spki).digest("hex").slice(0, 12);
  return {
    keyId,
    createdAt: stored.createdAt,
    publicJwk: publicKey.export({ format: "jwk" }),
    sign: message => sign(null, Buffer.from(message, "utf8"), privateKey).toString("base64url"),
    verify: (message, signature) => {
      try { return verify(null, Buffer.from(message, "utf8"), publicKey, Buffer.from(signature, "base64url")); }
      catch { return false; }
    },
  };
}
