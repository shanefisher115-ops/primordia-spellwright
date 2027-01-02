// Repeatable live run. Refuses to guess a database: DATABASE_URL must name
// a disposable Postgres database explicitly, so this can never silently run
// against production data.
//
//   cd kernel-contract/postgres-conformance
//   npm install
//   DATABASE_URL=postgres://user:pass@127.0.0.1:5432/spell_conformance npm run run-live
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

if (!process.env.DATABASE_URL) {
  console.error(
    "DATABASE_URL is not set. Point it at a disposable Postgres database, e.g.\n" +
    "  DATABASE_URL=postgres://user:pass@127.0.0.1:5432/spell_conformance npm run run-live");
  process.exit(2);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath,
  ["--test", path.join(here, "postgres-conformance.test.mjs")],
  { stdio: "inherit", env: process.env });
child.on("exit", (code) => process.exit(code ?? 1));
