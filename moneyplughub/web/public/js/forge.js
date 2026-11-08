// Sigil Forge v2.0 rules (content/docs/sigil-forge.md, data/forge-config.json), shared by the
// browser (live preview) and the server (the only place a forged sigil is sealed). Pure and
// synchronous, so both sides derive byte-identical realms, souls and digests.
import { canonicalize } from "./seal.js";

export const USER_FAMILIES = ["thrift", "vault", "flow", "harvest", "shadow", "dream", "cosmic", "lineage"];
export const BASE_SHAPES = ["circle", "triangle", "square", "hexagon", "star", "crescent", "spiral", "shield", "keyhole"];
export const SYMMETRIES = ["none", "mirror", "radial-3", "radial-4", "radial-6", "radial-8"];
export const TENSION_SHAPES = ["rising", "plateau", "wave", "sigmoid", "valley", "arc", "staircase"];
export const GOAL_KINDS = ["savings", "debt", "habit", "income", "spending-cap", "learning"];
export const FORGE_MIN_LEVEL = 5;
export const MAX_FORGED = 10;
const RARITY_FLOOR = { common: 20, uncommon: 35, rare: 55, mythic: 75 };
const MAX_NODES = { common: 3, uncommon: 4, rare: 5, mythic: 7 };
const TRANSITIONS = { common: 2, uncommon: 3, rare: 3, mythic: 4 };
const PHASES = ["dormant", "kindled", "awakened", "radiant", "ascendant", "transcendent"];
const TRIGGERS = ["task.completed", "streak.extended", "achievement.unlocked", "savings.milestone"];
const EASINGS = ["ease-out", "spring", "ease-in-out", "step"];

// A deliberately small placeholder list. Production needs a real moderation service.
const BLOCKED_WORDS = ["fuck", "shit", "cunt", "nigg", "fag", "retard", "kike", "spic", "nazi", "hitler"];
// Names that would imitate a real brand, currency logo or financial institution.
const BRAND_WORDS = ["visa", "mastercard", "paypal", "venmo", "chase", "wells fargo", "citibank", "amex", "american express", "bitcoin", "ethereum", "coinbase", "google", "apple pay", "moneyplughub official", "irs", "federal reserve"];

// ---------- SHA-256 (FIPS 180-4), synchronous, UTF-8 input, hex output
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
export function sha256(text) {
  const msg = new TextEncoder().encode(text);
  const len = msg.length, bitLen = len * 8;
  const total = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(total);
  buf.set(msg); buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, Math.floor(bitLen / 0x100000000)); view.setUint32(total - 4, bitLen >>> 0);
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const W = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  return [...H].map(x => x.toString(16).padStart(8, "0")).join("");
}

// ---------- validation (forge-config.json#validation)
const str = (v, max) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, max) : "");
const num = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
const kebab = s => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const hexColor = c => typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c);

function luminance(hex) {
  const ch = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
const contrastRatio = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// Normalizes an untrusted draft and checks it. Never throws; bad input becomes errors.
export function validateDraft(draft, { forge, librarySigils = [], ownNames = [] }) {
  const d = draft && typeof draft === "object" ? draft : {};
  const errors = [], warnings = [];
  const family = USER_FAMILIES.includes(d.family) ? d.family : null;
  if (d.family === "primordial") errors.push("Primordial sigils can't be forged.");
  else if (!family) errors.push("Choose a family.");
  const fam = family ? forge.families[family] : null;

  const name = str(d.name, 32);
  if (name.length < 3) errors.push("The name needs at least 3 characters.");
  else if (!/^[A-Za-z][A-Za-z0-9' -]+$/.test(name)) errors.push("Names can use letters, numbers, spaces, apostrophes and hyphens, and must start with a letter.");
  const lower = name.toLowerCase();
  if (librarySigils.some(s => s.name.toLowerCase() === lower)) errors.push("That name belongs to a library sigil.");
  if (ownNames.some(n => n.toLowerCase() === lower)) errors.push("You already have a sigil with that name.");

  const g = d.intent?.linkedGoal || {};
  const intent = {
    statement: str(d.intent?.statement, 140),
    linkedGoal: {
      kind: GOAL_KINDS.includes(g.kind) ? g.kind : "habit",
      ...(Number(g.targetAmount) > 0 ? { targetAmount: Math.round(num(g.targetAmount, 0, 1e9, 0) * 100) / 100 } : {}),
      ...(typeof g.targetDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(g.targetDate) ? { targetDate: g.targetDate } : {}),
    },
  };
  if (intent.statement.length < 10) errors.push("Write the intention behind this sigil (at least 10 characters).");

  const glyphIn = d.glyph || {};
  const allowedMotifs = fam ? [...fam.motifs, ...forge.globalMotifs] : forge.globalMotifs;
  const primaryMotif = str(glyphIn.primaryMotif, 24);
  if (!allowedMotifs.includes(primaryMotif)) errors.push("Pick a primary motif from this family's motifs or the shared motifs.");
  const secondaryMotifs = [...new Set((Array.isArray(glyphIn.secondaryMotifs) ? glyphIn.secondaryMotifs : []).map(m => str(m, 24)))]
    .filter(m => m && m !== primaryMotif).slice(0, 3);
  if (secondaryMotifs.some(m => !allowedMotifs.includes(m))) errors.push("One of the secondary motifs isn't available for this family.");
  const palette = (Array.isArray(glyphIn.palette) ? glyphIn.palette : []).filter(hexColor).slice(0, 3).map(c => c.toUpperCase());
  if (!palette.length) errors.push("Choose at least one color.");
  const glyph = {
    baseShape: BASE_SHAPES.includes(glyphIn.baseShape) ? glyphIn.baseShape : "circle",
    primaryMotif, secondaryMotifs,
    strokes: Math.round(num(glyphIn.strokes, 3, 24, 9)),
    symmetry: SYMMETRIES.includes(glyphIn.symmetry) ? glyphIn.symmetry : "mirror",
    palette,
  };
  if (Number(glyphIn.strokes) > 24) errors.push("A glyph can have at most 24 strokes, so it still reads at small sizes.");

  const t = d.realmTuning || {};
  const realmTuning = {
    heart: num(t.heart, 0, 100, 50),
    tensionShape: TENSION_SHAPES.includes(t.tensionShape) ? t.tensionShape : "rising",
    volatility: num(t.volatility, 0, 1, 0.2), noise: num(t.noise, 0, 1, 0.2), surrealism: num(t.surrealism, 0, 1, 0.3),
    inversion: num(t.inversion, 0, 1, 0.1), contrast: num(t.contrast, 0, 1, 0.55),
  };
  const lore = str(d.lore, 600);
  const visibility = ["private", "lineage", "public"].includes(d.visibility) ? d.visibility : "private";

  const text = `${name} ${lore} ${intent.statement}`.toLowerCase();
  if (BLOCKED_WORDS.some(w => text.includes(w))) errors.push("The name, lore or intent uses words that aren't allowed.");
  if (BRAND_WORDS.some(w => ` ${name.toLowerCase()} `.includes(` ${w} `) || name.toLowerCase().replace(/\s/g, "").includes(w.replace(/\s/g, "")) && w.length > 4)) errors.push("Sigil names can't imitate a real brand, bank or currency.");

  if (fam && (realmTuning.heart < fam.heartBand[0] || realmTuning.heart > fam.heartBand[1])) warnings.push(`Heart will be clamped to the ${family} range (${fam.heartBand[0]}–${fam.heartBand[1]}).`);
  if (realmTuning.contrast < 0.2) warnings.push("Low contrast: the glyph may not read at small sizes.");
  if (palette.length && Math.min(contrastRatio(palette[0], "#FFFFFF"), contrastRatio(palette[0], "#0E1417")) < 1.6) warnings.push("The main color may be hard to see on light or dark backgrounds.");
  if (!intent.linkedGoal.targetAmount && !intent.linkedGoal.targetDate) warnings.push("Vague intent: add a target amount or a target date.");

  let score = 100 - 15 * warnings.length;
  if (intent.linkedGoal.targetAmount && intent.linkedGoal.targetDate) score += 10;
  if (lore.length >= 120) score += 5;
  score = Math.max(0, Math.min(100, score));

  return { errors, warnings, score, draft: { name, family, intent, glyph, realmTuning, lore, visibility } };
}

// forge-config.json#rarity.forgedRarity. Mythic needs the linked goal completed, which can only
// happen after forging, so a freshly forged sigil is at most rare.
export function assignRarity(score, level, draft) {
  if (score >= 75 && level >= 30 && draft.intent.linkedGoal.targetAmount > 0) return "rare";
  if (score >= 60 && level >= 10) return "uncommon";
  return "common";
}

export function tensionCurve(shape) {
  const f = {
    rising: t => 0.15 + 0.75 * t,
    plateau: t => Math.min(0.85, 0.2 + 1.3 * t),
    wave: t => 0.5 + 0.32 * Math.sin(t * 2 * Math.PI),
    sigmoid: t => 0.1 + 0.8 / (1 + Math.exp(-10 * (t - 0.5))),
    valley: t => 0.7 - 0.5 * Math.sin(t * Math.PI) + 0.25 * t,
    arc: t => 0.15 + 0.75 * Math.sin(t * Math.PI),
    staircase: t => 0.15 + 0.7 * Math.floor(t * 3.999) / 3,
  }[shape] || (t => 0.5);
  return Array.from({ length: 8 }, (_, i) => Math.round(Math.max(0, Math.min(1, f(i / 7))) * 1000) / 1000);
}

// Realm derivation (docs/compression.md applied to the forge's sliders and motifs).
export function deriveRealm(draft, rarity, forge, id) {
  const fam = forge.families[draft.family];
  const r3 = v => Math.round(v * 1000) / 1000;
  const heart = Math.round(Math.max(RARITY_FLOOR[rarity], Math.min(fam.heartBand[1], Math.max(fam.heartBand[0], draft.realmTuning.heart))));
  const labels = [...new Set([draft.glyph.primaryMotif, ...draft.glyph.secondaryMotifs, ...fam.motifs])].slice(0, MAX_NODES[rarity]);
  const nodes = labels.map((label, i) => ({ id: `n${i}`, label, weight: i === 0 ? 1 : r3(Math.max(0.3, 0.9 - 0.12 * (i - 1))) }));
  const edges = nodes.slice(1).map((n, i) => ({ from: "n0", to: n.id, strength: r3(0.9 - 0.1 * i) }));
  if (draft.glyph.symmetry !== "none") for (let i = 1; i < nodes.length - 1; i++) edges.push({ from: nodes[i].id, to: nodes[i + 1].id, strength: 0.45 });
  const transitions = Array.from({ length: TRANSITIONS[rarity] }, (_, i) => ({ from: PHASES[i], to: PHASES[i + 1], trigger: TRIGGERS[i % TRIGGERS.length], easing: EASINGS[i % EASINGS.length], durationBeats: 3 + i }));
  const topo = canonicalize({ nodes: nodes.map(n => n.label), edges: edges.map(e => [e.from, e.to]) });
  const slug = kebab(draft.name) || kebab(id);
  const motif = kebab(draft.glyph.primaryMotif) || "glyph";
  return {
    heart,
    soul: `${draft.family}/${motif}/${slug}#${sha256(topo).slice(0, 8)}`,
    fateWeave: { tensionCurve: tensionCurve(draft.realmTuning.tensionShape), volatility: r3(draft.realmTuning.volatility) },
    cosmicWeb: { nodes, edges },
    dreamforge: { noise: r3(draft.realmTuning.noise), surrealism: r3(draft.realmTuning.surrealism) },
    shadowforge: { inversion: r3(draft.realmTuning.inversion), contrast: r3(draft.realmTuning.contrast) },
    continuum: { transitions },
  };
}

const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function referralCode(id, name) {
  const h = sha256(`referral:${id}`);
  const tail = Array.from({ length: 4 }, (_, i) => CROCK[parseInt(h.slice(i * 2, i * 2 + 2), 16) & 31]).join("");
  const stem = (name.toUpperCase().replace(/[^A-Z]/g, "").replace(/[AEIOU]/g, "") + "XXXX").slice(0, 4);
  return `MPH-${stem}-${tail}`;
}

export const SEALED_FIELDS = ["id", "version", "name", "rarity", "category", "realmMetadata", "referralCode", "lineage", "evolutionStage", "ownerRef"];

// The digests and the exact message the server signs (docs/cryptographic-sealing.md).
export function sealMessage(sigil) {
  const payload = Object.fromEntries(SEALED_FIELDS.map(f => [f, sigil[f]]));
  const payloadDigest = "sha256:" + sha256(canonicalize(payload));
  let link = sha256("mph-lineage-v2");
  for (const e of sigil.lineage) link = sha256(`${link}:${e}`);
  const lineageRoot = "sha256:" + link;
  return { payloadDigest, lineageRoot, message: `mph-seal-v2\n${payloadDigest}\n${lineageRoot}\nnull` };
}

// Builds the full sigil (library shape) from a validated draft. The seal is added by the caller.
export function buildForgedSigil({ id, draft, rarity, forge, ownerRef, level, at }) {
  const realmMetadata = deriveRealm(draft, rarity, forge, id);
  const g = draft.intent.linkedGoal;
  const goalText = [g.targetAmount ? `$${g.targetAmount.toLocaleString("en-US")}` : "", g.targetDate ? `by ${g.targetDate}` : ""].filter(Boolean).join(" ");
  return {
    id,
    name: draft.name,
    description: draft.intent.statement,
    rarity,
    category: draft.family,
    lore: draft.lore || `Forged at level ${level} around one intention: "${draft.intent.statement}"`,
    realmMetadata,
    referralCode: referralCode(id, draft.name),
    lineage: ["genesis:moneyplughub", "forge:mph-user-forge", `user:${ownerRef}`],
    unlockExamples: [`Forged by you at level ${level}`],
    evolutionStage: 0,
    version: 1,
    ownerRef,
    glyph: `A ${draft.glyph.baseShape} glyph of ${[draft.glyph.primaryMotif, ...draft.glyph.secondaryMotifs].join(", ")}, ${draft.glyph.strokes} strokes, ${draft.glyph.symmetry} symmetry.`,
    glyphSpec: draft.glyph,
    intent: draft.intent,
    visibility: draft.visibility,
    forgedAt: at,
    mcpMethods: {
      interface: "mph.sigil/2.0",
      uri: `sigil://moneyplughub/${id}`,
      methods: ["sigil.inspect", "sigil.verify", "sigil.expandRealm", "sigil.invoke", "sigil.evolve", "sigil.craftWith", "sigil.getReferralIdentity", "sigil.toSymbol"],
      invokeEffect: `Your ${draft.glyph.primaryMotif} sigil recalls the intention you forged it with: "${draft.intent.statement}"${goalText ? ` (${goalText})` : ""}, and lights the path of tasks that move you toward it.`,
    },
    forged: true,
  };
}

export function chargesEarned(level, xpCurve) {
  return xpCurve.levels.filter(l => l.level <= level).reduce((a, l) => a + (l.rewards.forgeCharges || 0), 0);
}

export function newForgedId(name) {
  const bytes = new Uint8Array(4); globalThis.crypto.getRandomValues(bytes);
  const stem = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24) || "sigil";
  return `usig_${stem}_${[...bytes].map(b => b.toString(16).padStart(2, "0")).join("")}`;
}
