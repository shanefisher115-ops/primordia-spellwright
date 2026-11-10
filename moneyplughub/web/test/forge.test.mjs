// Sigil Forge rules: validation, rarity, realm derivation, sealing digests and forging gates.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createGame } from "../public/js/game.js";
import { validateDraft, assignRarity, deriveRealm, sealMessage, sha256, chargesEarned, buildForgedSigil } from "../public/js/forge.js";
import { verifySigil, canonicalize } from "../public/js/seal.js";
import { check, done } from "./check.mjs";
import { withNotes } from "./simnotes.mjs";

const content = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../content/data");
const D = n => JSON.parse(readFileSync(path.join(content, n + ".json"), "utf8"));
const c = { tasks: D("tasks"), achievements: D("achievements"), sigils: D("sigils"), xp: D("xp-curve"), progression: D("progression"), forge: D("forge-config") };
c.taskById = Object.fromEntries(c.tasks.map(t => [t.id, t]));
c.achById = Object.fromEntries(c.achievements.map(a => [a.id, a]));
c.sigilById = Object.fromEntries(c.sigils.map(s => [s.id, s]));

const good = () => ({
  name: "Tide of Quiet Coins", family: "flow",
  intent: { statement: "Move $50 to savings every payday.", linkedGoal: { kind: "savings", targetAmount: 1200, targetDate: "2027-06-01" } },
  glyph: { baseShape: "hexagon", primaryMotif: "tide", secondaryMotifs: ["river", "bell"], strokes: 12, symmetry: "radial-6", palette: ["#23869F", "#5CC8D7"] },
  realmTuning: { heart: 55, tensionShape: "wave", volatility: 0.2, noise: 0.2, surrealism: 0.4, inversion: 0.1, contrast: 0.6 },
  lore: "Every payday is a tide. The coins that reach the reservoir before the week begins are the ones that stay; the rest wash back out to sea.",
});
const ctx = { forge: c.forge, librarySigils: c.sigils };

// ---------- validation
{
  const v = validateDraft(good(), ctx);
  check("a complete draft has no errors or warnings", v.errors.length === 0 && v.warnings.length === 0, JSON.stringify(v.errors.concat(v.warnings)));
  check("score: 100 + 10 (amount and date) + 5 (lore), capped at 100", v.score === 100);
}
const errs = d => validateDraft(d, ctx).errors.join(" | ");
check("primordial family is refused", /Primordial sigils can't be forged/.test(errs({ ...good(), family: "primordial" })));
check("short names are refused", /at least 3 characters/.test(errs({ ...good(), name: "Ab" })));
check("library sigil names are taken", /belongs to a library sigil/.test(errs({ ...good(), name: "Obsidian Vault" })));
check("your own sigil names are taken", /already have a sigil with that name/.test(validateDraft(good(), { ...ctx, ownNames: ["tide of quiet coins"] }).errors.join()));
check("an intent is required", /intention/.test(errs({ ...good(), intent: { statement: "save", linkedGoal: {} } })));
check("motifs must belong to the family or the shared set", /primary motif/.test(errs({ ...good(), glyph: { ...good().glyph, primaryMotif: "chain" } })));
check("brand and bank names are refused", /imitate a real brand/.test(errs({ ...good(), name: "PayPal Shield" })));
check("blocked words are refused", /aren't allowed/.test(errs({ ...good(), lore: "this is shit" })));
check("too many strokes is refused", /at most 24 strokes/.test(errs({ ...good(), glyph: { ...good().glyph, strokes: 40 } })));
check("garbage input never throws", (() => { try { validateDraft("nope", ctx); validateDraft({ glyph: 5, intent: [], realmTuning: null }, ctx); return true; } catch { return false; } })());
{
  const v = validateDraft({ ...good(), realmTuning: { ...good().realmTuning, heart: 3, contrast: 0.1 }, intent: { statement: "Move $50 to savings every payday.", linkedGoal: { kind: "habit" } } }, ctx);
  check("out-of-band heart, low contrast and a vague goal are warnings, not errors", v.errors.length === 0 && v.warnings.length === 3, v.warnings.join(" | "));
  check("each warning costs 15 points", v.score === 100 - 45 + 5);
}

// ---------- rarity (forge-config.json#rarity.forgedRarity)
const nd = validateDraft(good(), ctx).draft;
check("level 5 forges common", assignRarity(100, 5, nd) === "common");
check("score 60+ at level 10+ is uncommon", assignRarity(60, 10, nd) === "uncommon" && assignRarity(59, 40, nd) === "common");
check("score 75+ at level 30+ with a target amount is rare", assignRarity(75, 30, nd) === "rare" && assignRarity(75, 30, { ...nd, intent: { ...nd.intent, linkedGoal: { kind: "habit" } } }) === "uncommon");
check("forging never yields mythic or primordial", assignRarity(100, 100, nd) === "rare");

// ---------- realm derivation and sealing
{
  const realm = deriveRealm(nd, "rare", c.forge, "usig_x");
  check("heart is clamped to the rarity floor and family band", realm.heart === 55 && deriveRealm({ ...nd, realmTuning: { ...nd.realmTuning, heart: 99 } }, "common", c.forge, "x").heart === c.forge.families.flow.heartBand[1]);
  check("node count follows rarity (rare = 5)", realm.cosmicWeb.nodes.length === 5 && realm.cosmicWeb.nodes[0].label === "tide");
  check("tension curve has 8 points in 0..1", realm.fateWeave.tensionCurve.length === 8 && realm.fateWeave.tensionCurve.every(v => v >= 0 && v <= 1));
  check("soul follows family/motif/name#digest", /^flow\/tide\/tide-of-quiet-coins#[0-9a-f]{8}$/.test(realm.soul), realm.soul);
  check("realm derivation is deterministic", JSON.stringify(realm) === JSON.stringify(deriveRealm(nd, "rare", c.forge, "usig_x")));
  check("transitions follow rarity (rare = 3)", realm.continuum.transitions.length === 3);
}
check("pure SHA-256 matches node:crypto", ["", "abc", "x".repeat(200), "héllo ✨"].every(t => sha256(t) === createHash("sha256").update(t).digest("hex")));
{
  const s = buildForgedSigil({ id: "usig_tide_of_quiet_coins_0a0b0c0d", draft: nd, rarity: "uncommon", forge: c.forge, ownerRef: "uh_1234567890abcdef", level: 12, at: 0 });
  const { payloadDigest, lineageRoot } = sealMessage(s);
  s.cryptographicSeal = { alg: "Ed25519", canonicalization: "JCS-RFC8785", keyId: "test", sealedFields: ["id", "version", "name", "rarity", "category", "realmMetadata", "referralCode", "lineage", "evolutionStage", "ownerRef"], payloadDigest, signature: "PLACEHOLDER_TEST", sealedAt: "x", lineageRoot, prevSealDigest: null };
  const v = await verifySigil(s);
  check("forge digests match the browser verifier (crypto.subtle)", v.checks.digest && v.checks.lineageIntact, JSON.stringify(v.checks));
  check("the owner is inside the sealed payload", JSON.parse(canonicalize({ ownerRef: s.ownerRef })).ownerRef === "uh_1234567890abcdef" && sealMessage({ ...s, ownerRef: "uh_ffffffffffffffff" }).payloadDigest !== payloadDigest);
  check("referral codes follow the MPH-XXXX-XXXX format", /^MPH-[A-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(s.referralCode), s.referralCode);
}

// ---------- forging in the game
check("forge charges: one per 5 levels", chargesEarned(4, c.xp) === 0 && chargesEarned(5, c.xp) === 1 && chargesEarned(12, c.xp) === 2);
{
  const mem = { s: null, load() { return this.s; }, save(s) { this.s = s; } };
  const g = withNotes(createGame(c, { mode: "authority", storage: mem, allowTimeTravel: true, ownerRef: "uh_1234567890abcdef", sealSigil: s => ({ ...sealMessage(s), alg: "Ed25519", keyId: "test", signature: "sig", sealedFields: [], sealedAt: "x", prevSealDigest: null }) }));
  g.startJourney({ name: "Smith", classId: "navigator" });
  check("the Forge is closed below level 5", /opens at level 5/.test(g.forgeSigil(good()).reason));
  while (g.level() < 5) { for (const t of g.board().tasks.slice(0, 4)) g.completeTask(t.id); g.advanceDay(); }
  const r = g.forgeSigil({ ...good(), rarity: "primordial", id: "usig_hack_00000000", ownerRef: "uh_ffffffffffffffff", cryptographicSeal: { signature: "forged" } });
  check("forging works at level 5", r.ok === true, r.reason);
  const s = g.sigil(r.id);
  check("injected rarity, id, owner and seal are ignored", r.rarity === "common" && r.id !== "usig_hack_00000000" && s.ownerRef === "uh_1234567890abcdef" && s.cryptographicSeal.signature === "sig");
  check("the forged sigil is owned and counted", g.owned(r.id) && g.state.forge.spent === 1 && Object.keys(g.state.forged).length === 1);
  check("forging unlocks the Dreamwright achievement", Boolean(g.state.achievements.ach_sigil_forge_1));
  check("a second forge needs another charge", /no forge charges/.test(g.forgeSigil({ ...good(), name: "Another Tide" }).reason));
  check("forged sigils can be invoked", g.invoke(r.id).ok === true);
  check("forged sigils have an evolution path", g.evolution(r.id)?.next === 1);
}

done("forge");
