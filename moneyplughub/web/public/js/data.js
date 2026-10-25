// Loads the live content files served by web/server.mjs at /content/data/.
const FILES = ["tasks", "achievements", "sigils", "xp-curve", "progression", "forge-config"];

export async function loadContent() {
  const entries = await Promise.all(FILES.map(async name => {
    const res = await fetch(`/content/data/${name}.json`);
    if (!res.ok) throw new Error(`Couldn't load ${name}.json (HTTP ${res.status}). Start the app with "npm run web" from the moneyplughub folder.`);
    return [name, await res.json()];
  }));
  const c = Object.fromEntries(entries);
  return {
    tasks: c.tasks,
    achievements: c.achievements,
    sigils: c.sigils,
    xp: c["xp-curve"],
    progression: c.progression,
    forge: c["forge-config"],
    taskById: Object.fromEntries(c.tasks.map(t => [t.id, t])),
    achById: Object.fromEntries(c.achievements.map(a => [a.id, a])),
    sigilById: Object.fromEntries(c.sigils.map(s => [s.id, s])),
  };
}
