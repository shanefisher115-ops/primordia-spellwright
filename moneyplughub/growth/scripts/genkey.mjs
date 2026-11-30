// Writes a new ECDSA P-256 signing key. Refuses to overwrite: replacing the key makes every
// receipt signed with the old one unverifiable.
//   node scripts/genkey.mjs [path]      default: keys/alpp-signing.pem
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createSigner, generateSigningKeyPem } from "../src/lib/provenance.mjs";

const out = resolve(process.argv[2] ?? "keys/alpp-signing.pem");
if (existsSync(out)) { console.error(`${out} already exists; not overwriting it.`); process.exit(1); }
mkdirSync(dirname(out), { recursive: true });
const pem = generateSigningKeyPem();
writeFileSync(out, pem, { mode: 0o600 });
console.log(`Wrote ${out} (key id ${createSigner({ privateKeyPem: pem }).kid}). Back it up somewhere safe; it is not in git.`);
