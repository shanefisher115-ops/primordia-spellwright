// Loads content/data/*.json for the server, reloading when any file changes on disk.
import { promises as fs } from "node:fs";
import path from "node:path";

export const FILES = ["tasks", "achievements", "sigils", "xp-curve", "progression", "forge-config"];

// { tasks: [...], "xp-curve": {...}, ... } -> the shape the game and server use. Shared with the Worker,
// which bundles the JSON files instead of reading them from disk.
export function indexContent(raw) {
  return {
    tasks: raw.tasks, achievements: raw.achievements, sigils: raw.sigils,
    xp: raw["xp-curve"], progression: raw.progression, forge: raw["forge-config"],
    taskById: Object.fromEntries(raw.tasks.map(t => [t.id, t])),
    achById: Object.fromEntries(raw.achievements.map(a => [a.id, a])),
    sigilById: Object.fromEntries(raw.sigils.map(s => [s.id, s])),
  };
}

export function contentLoader(dataDir) {
  let cached = null, stamp = "";
  return async function load() {
    const stats = await Promise.all(FILES.map(f => fs.stat(path.join(dataDir, `${f}.json`))));
    const next = stats.map(s => s.mtimeMs).join(",");
    if (cached && next === stamp) return cached;
    const raw = Object.fromEntries(await Promise.all(FILES.map(async f => [f, JSON.parse(await fs.readFile(path.join(dataDir, `${f}.json`), "utf8"))])));
    cached = indexContent(raw);
    stamp = next;
    return cached;
  };
}
