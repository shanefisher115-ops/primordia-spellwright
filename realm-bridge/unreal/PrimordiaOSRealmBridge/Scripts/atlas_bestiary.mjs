// Atlas Earth's bestiary: the realm's animals and townsfolk, grown by the Creature Forge (hud/creature-forge).
//
//   node atlas_bestiary.mjs <out-dir>
//
// Writes one rigged .glb per species (skinned mesh, skeleton, `walk` and `idle` clips, vertex colours) and
// bestiary.json describing each: where it lives, how it gathers and how fast it walks. build_atlas_earth.py runs
// this and imports the results as skeletal meshes. Each species is a forge genome with chosen genes, so it is
// recognisably a deer or a sheep yet still the forge's own creature; the same table always grows the same animals.
//
// Sizes are real: a genome's `scale` is set so the forge's metres come out at the animal's size.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const forgeDir = process.env.PRIM_CREATURE_FORGE || path.resolve(here, '../../../../../hud/creature-forge');
if (!existsSync(path.join(forgeDir, 'creature.js'))) {
    throw new Error(`Creature Forge not found at ${forgeDir}; set PRIM_CREATURE_FORGE to primordiaos-core-workspace/hud/creature-forge`);
}
const { buildCreature, makeGenome } = await import(pathToFileURL(path.join(forgeDir, 'creature.js')).href);
const { meshCreature } = await import(pathToFileURL(path.join(forgeDir, 'mesher.js')).href);
const { writeGLB } = await import(pathToFileURL(path.join(forgeDir, 'gltf.js')).href);

// Genes every species shares unless it says otherwise: plain coats, no fantasy parts.
const PLAIN = { pattern: 'none', glow: 0, spikes: 0, horns: 0, ears: 'pointy', tailSegs: 2, lean: 0, arch: 0.02, tailCurl: 0.1 };

// habitat: where herds are placed. group: [min, max] animals that gather together. speed: walking m/s.
// roam: how far (m) a group wanders from where it was placed.
export const SPECIES = {
    deer: {
        habitat: 'forest', role: 'grazer', group: [3, 5], speed: 1.1, roam: 14,
        genes: { plan: 'quadruped', legStyle: 'digitigrade', scale: 1.7, bodyLen: 1.05, girth: 0.17, chest: 1.15, belly: 0.9, legLen: 0.72, legThick: 0.045, neckLen: 0.36, headSize: 0.14, snout: 0.16, jaw: 0.5, earLen: 0.15, horns: 1, hornLen: 0.3, hornCurve: 0.7, tailSegs: 1, tailLen: 0.3, hue: 0.075, sat: 0.5, light: 0.4, taper: 0.8 },
    },
    boar: {
        habitat: 'forest', role: 'forager', group: [2, 3], speed: 0.9, roam: 10,
        genes: { plan: 'quadruped', legStyle: 'plantigrade', scale: 1.15, bodyLen: 1.0, girth: 0.29, chest: 1.45, belly: 1.1, legLen: 0.36, legThick: 0.07, neckLen: 0.1, headSize: 0.21, snout: 0.25, jaw: 0.8, earLen: 0.1, tailSegs: 2, tailLen: 0.3, hue: 0.06, sat: 0.22, light: 0.24, taper: 0.75 },
    },
    fox: {
        habitat: 'forest', role: 'scavenger', group: [1, 2], speed: 1.3, roam: 18,
        genes: { plan: 'quadruped', legStyle: 'digitigrade', scale: 0.85, bodyLen: 0.95, girth: 0.15, chest: 1.1, legLen: 0.42, legThick: 0.045, neckLen: 0.2, headSize: 0.14, snout: 0.22, earLen: 0.2, tailSegs: 4, tailLen: 0.95, tailCurl: 0.35, hue: 0.055, hue2: 0.1, sat: 0.78, light: 0.45 },
    },
    wolf: {
        habitat: 'forest', role: 'predator', group: [2, 3], speed: 1.4, roam: 24, rare: true,
        genes: { plan: 'quadruped', legStyle: 'digitigrade', scale: 1.35, bodyLen: 1.15, girth: 0.19, chest: 1.3, legLen: 0.6, legThick: 0.055, neckLen: 0.24, headSize: 0.17, snout: 0.22, earLen: 0.16, tailSegs: 4, tailLen: 0.62, hue: 0.6, hue2: 0.6, sat: 0.07, light: 0.42 },
    },
    bison: {
        habitat: 'plains', role: 'herd', group: [5, 8], speed: 0.8, roam: 20,
        genes: { plan: 'quadruped', legStyle: 'plantigrade', scale: 1.9, bodyLen: 1.3, girth: 0.3, chest: 1.5, belly: 1.15, legLen: 0.42, legThick: 0.09, neckLen: 0.1, headSize: 0.22, snout: 0.12, jaw: 0.7, ears: 'none', horns: 1, hornLen: 0.18, hornCurve: 0.6, tailSegs: 2, tailLen: 0.4, hue: 0.07, sat: 0.45, light: 0.22, taper: 0.6 },
    },
    horse: {
        habitat: 'plains', role: 'herd', group: [4, 6], speed: 1.2, roam: 22,
        genes: { plan: 'quadruped', legStyle: 'digitigrade', scale: 1.75, bodyLen: 1.25, girth: 0.2, chest: 1.25, belly: 1.0, legLen: 0.74, legThick: 0.055, neckLen: 0.4, headSize: 0.16, snout: 0.25, earLen: 0.1, tailSegs: 3, tailLen: 0.6, hue: 0.07, sat: 0.5, light: 0.3, taper: 0.8 },
    },
    goat: {
        habitat: 'hills', role: 'herd', group: [3, 5], speed: 0.9, roam: 14,
        genes: { plan: 'quadruped', legStyle: 'digitigrade', scale: 1.0, bodyLen: 0.9, girth: 0.18, chest: 1.2, legLen: 0.48, legThick: 0.05, neckLen: 0.22, headSize: 0.14, snout: 0.15, earLen: 0.12, horns: 1, hornLen: 0.3, hornCurve: 0.8, tailSegs: 1, tailLen: 0.3, hue: 0.1, sat: 0.12, light: 0.68 },
    },
    heron: {
        habitat: 'shore', role: 'wader', group: [1, 2], speed: 0.5, roam: 6,
        genes: { plan: 'biped', legStyle: 'digitigrade', scale: 1.15, bodyLen: 0.6, girth: 0.11, chest: 1.1, belly: 0.9, legLen: 0.75, legThick: 0.025, armLen: 0.35, neckLen: 0.4, headSize: 0.09, snout: 0.25, jaw: 0.4, ears: 'none', tailSegs: 1, tailLen: 0.3, lean: 0.35, hue: 0.6, hue2: 0.12, sat: 0.1, light: 0.7 },
    },
    duck: {
        habitat: 'lake', role: 'swimmer', group: [4, 6], speed: 0.4, roam: 8, floats: true,
        genes: { plan: 'biped', legStyle: 'digitigrade', scale: 0.55, bodyLen: 0.7, girth: 0.2, chest: 1.3, belly: 1.2, legLen: 0.25, legThick: 0.04, armLen: 0.35, neckLen: 0.14, headSize: 0.13, snout: 0.18, jaw: 0.4, ears: 'none', tailSegs: 1, tailLen: 0.3, tailCurl: 0.8, lean: 0.35, hue: 0.08, hue2: 0.35, sat: 0.35, light: 0.4 },
    },
    sheep: {
        habitat: 'farm', role: 'livestock', group: [2, 4], speed: 0.5, roam: 1.6,
        genes: { plan: 'quadruped', legStyle: 'plantigrade', scale: 1.0, bodyLen: 0.9, girth: 0.3, chest: 1.2, belly: 1.3, legLen: 0.36, legThick: 0.05, neckLen: 0.1, headSize: 0.14, snout: 0.12, ears: 'floppy', earLen: 0.12, tailSegs: 1, tailLen: 0.3, hue: 0.1, hue2: 0.08, sat: 0.12, light: 0.8, taper: 0.85 },
    },
    cow: {
        habitat: 'farm', role: 'livestock', group: [1, 2], speed: 0.5, roam: 1.4,
        genes: { plan: 'quadruped', legStyle: 'plantigrade', scale: 1.45, bodyLen: 1.3, girth: 0.27, chest: 1.2, belly: 1.25, legLen: 0.5, legThick: 0.07, neckLen: 0.12, headSize: 0.2, snout: 0.15, ears: 'floppy', earLen: 0.1, horns: 1, hornLen: 0.12, hornCurve: 0.3, tailSegs: 3, tailLen: 0.6, hue: 0.08, sat: 0.2, light: 0.78, pattern: 'spots', patScale: 4, patStrength: 1 },
    },
    chicken: {
        habitat: 'yard', role: 'livestock', group: [3, 5], speed: 0.6, roam: 3,
        genes: { plan: 'biped', legStyle: 'digitigrade', scale: 0.45, bodyLen: 0.6, girth: 0.2, chest: 1.3, belly: 1.2, legLen: 0.32, legThick: 0.04, armLen: 0.35, neckLen: 0.15, headSize: 0.12, snout: 0.1, ears: 'none', tailSegs: 2, tailLen: 0.3, tailCurl: 0.8, lean: 0.3, hue: 0.08, hue2: 0.0, sat: 0.4, light: 0.62 },
    },
};

// Townsfolk: forge bipeds shaped like people, in a hooded tunic coloured by their work; hands in skin tone.
const PERSON = { plan: 'biped', legStyle: 'plantigrade', scale: 1.08, bodyLen: 0.9, girth: 0.16, chest: 1.15, belly: 1.0, legLen: 0.72, legThick: 0.055, armLen: 0.56, neckLen: 0.1, headSize: 0.14, snout: 0, jaw: 0.4, ears: 'none', tailSegs: 0, hue2: 0.07, taper: 0.9 };
export const FOLK = {
    folk_elder: { hue: 0.78, sat: 0.4, light: 0.32 },
    folk_grower: { hue: 0.2, sat: 0.42, light: 0.34 },
    folk_crafter: { hue: 0.04, sat: 0.55, light: 0.36 },
    folk_villager: { hue: 0.6, sat: 0.45, light: 0.38 },
    folk_traveller: { hue: 0.1, sat: 0.3, light: 0.3 },
};

function grow(name, genes, seed) {
    const genome = { ...makeGenome(seed), ...PLAIN, ...genes, age: 1, seed };
    const creature = buildCreature(genome);
    creature.sigilFrame = null; // scenery animals carry no genome crest on their backs
    const mesh = meshCreature(creature, 48);
    return { bytes: writeGLB(creature, mesh, { name }), height: creature.height, triangles: mesh.triangleCount };
}

function seedOf(name) {
    let h = 2166136261;
    for (const ch of name) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    return h >>> 0;
}

const out = process.argv[2];
if (!out) throw new Error('usage: node atlas_bestiary.mjs <out-dir>');
mkdirSync(out, { recursive: true });
const index = { species: {}, folk: {} };
for (const [name, spec] of Object.entries(SPECIES)) {
    const { bytes, height, triangles } = grow(name, spec.genes, seedOf(name));
    writeFileSync(path.join(out, `${name}.glb`), bytes);
    const { genes: _genes, ...about } = spec;
    index.species[name] = { ...about, height: +height.toFixed(3), triangles };
}
for (const [name, colours] of Object.entries(FOLK)) {
    const { bytes, height, triangles } = grow(name, { ...PERSON, ...colours }, seedOf(name));
    writeFileSync(path.join(out, `${name}.glb`), bytes);
    index.folk[name] = { height: +height.toFixed(3), triangles };
}
writeFileSync(path.join(out, 'bestiary.json'), JSON.stringify(index, null, 2));
console.log(JSON.stringify(index));
