/**
 * RealmParser — deterministic Text-to-Realm compiler.
 *
 * Same (prompt, theme, density, seedSalt, extentCm) in → byte-identical SpatialManifest out.
 * All randomness comes from a xoshiro128** PRNG seeded by SHA-256 of the canonical request,
 * and the manifest carries no wall-clock data.
 *
 * Units follow Unreal Engine: centimetres, Z-up, rotations in degrees (pitch, yaw, roll).
 */

import { canonicalJson, sha256Hex } from "../../engine/MoneyPlugHubEngine.js";

/* ------------------------------------------------------------------------- */
/* Public types                                                               */
/* ------------------------------------------------------------------------- */

export const REALM_THEMES = [
  "dark-fantasy",
  "verdant",
  "sci-fi",
  "desert",
  "arctic",
  "volcanic",
  "oceanic",
] as const;
export type RealmTheme = (typeof REALM_THEMES)[number];

export type MeshArchetype = "tree" | "rock" | "structure" | "crystal" | "foliage" | "emitter";
export type EntityArchetype = "quadruped" | "biped" | "serpent" | "avian";
export type TimeOfDay = "dawn" | "noon" | "dusk" | "night";

export interface RealmRequest {
  prompt: string;
  theme: RealmTheme;
  /** 0 (sparse) … 1 (dense). */
  density: number;
  /** Optional extra entropy so the same prompt can produce alternate takes. */
  seedSalt?: string;
  /** Square realm edge length in cm. Default 20000 (200 m). Clamped to [5000, 200000]. */
  extentCm?: number;
}

export interface Vector3 {
  x: number;
  y: number;
  z: number;
}

export interface Rotator {
  pitch: number;
  yaw: number;
  roll: number;
}

export interface Transform {
  location: Vector3;
  rotation: Rotator;
  scale: Vector3;
}

export interface MeshAllocation {
  id: string;
  archetype: MeshArchetype;
  assetPath: string;
  materialPath: string;
  transform: Transform;
  collision: "none" | "simple" | "complex";
  castShadows: boolean;
  cluster: number;
}

export interface EntitySpec {
  id: string;
  name: string;
  archetype: EntityArchetype;
  heightCm: number;
  bodyLengthCm: number;
  segmentCount: number;
  colorHex: string;
  emissiveHex: string;
  breathHz: number;
  gaitHz: number;
  transform: Transform;
  /** Unreal content path the FBX is imported to. */
  unrealAssetPath: string;
  /** Filename stem used for the generated FBX. */
  fbxName: string;
}

export interface TerrainConfig {
  extentCm: number;
  resolution: number;
  heightScaleCm: number;
  /** Row-major (resolution × resolution) heights in cm, origin at (-extent/2, -extent/2). */
  heightSamples: number[];
  materialPath: string;
  water: { enabled: boolean; levelCm: number; materialPath: string };
}

export interface AccentLight {
  id: string;
  kind: "point" | "spot";
  location: Vector3;
  colorHex: string;
  intensityCandela: number;
  attenuationRadiusCm: number;
}

export interface LightingConfig {
  timeOfDay: TimeOfDay;
  sun: { pitch: number; yaw: number; intensityLux: number; colorTemperatureK: number; castShadows: boolean };
  skyLight: { intensity: number; tintHex: string; realTimeCapture: boolean };
  fog: { enabled: boolean; density: number; heightFalloff: number; colorHex: string; volumetric: boolean };
  postProcess: {
    exposureCompensation: number;
    bloomIntensity: number;
    vignetteIntensity: number;
    filmGrainIntensity: number;
    whiteBalanceTempK: number;
  };
  accents: AccentLight[];
}

export interface CameraShot {
  name: string;
  durationSeconds: number;
  start: { location: Vector3; rotation: Rotator };
  end: { location: Vector3; rotation: Rotator };
  focalLengthMm: number;
  aperture: number;
  focusTargetId: string | null;
}

export interface SdfWorldConfig {
  seed: number;
  relief: number;
  density: number;
  heightScaleCm: number;
  shaderGlsl: string;
}

export interface SpatialManifest {
  schema: "primordia.realm-manifest/1";
  manifestId: string;
  seed: string;
  request: Required<RealmRequest>;
  keywords: string[];
  bounds: { min: Vector3; max: Vector3 };
  terrain: TerrainConfig;
  sdfWorld?: SdfWorldConfig;
  meshes: MeshAllocation[];
  entities: EntitySpec[];
  lighting: LightingConfig;
  cinematic: { fps: number; shots: CameraShot[] };
  stats: Record<MeshArchetype, number> & { entities: number };
}

export class RealmParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RealmParseError";
  }
}

/* ------------------------------------------------------------------------- */
/* Deterministic PRNG + noise                                                 */
/* ------------------------------------------------------------------------- */

/** xoshiro128** — 128-bit state, seeded from 16 bytes of a SHA-256 digest. */
export class DeterministicRng {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  constructor(seedHex: string) {
    if (!/^[0-9a-f]{32,}$/i.test(seedHex)) throw new RealmParseError("RNG seed must be ≥32 hex chars");
    this.s0 = parseInt(seedHex.slice(0, 8), 16) >>> 0;
    this.s1 = parseInt(seedHex.slice(8, 16), 16) >>> 0;
    this.s2 = parseInt(seedHex.slice(16, 24), 16) >>> 0;
    this.s3 = parseInt(seedHex.slice(24, 32), 16) >>> 0;
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 0x9e3779b9;
    for (let i = 0; i < 16; i++) this.nextU32();
  }

  nextU32(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;
    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;
    this.s2 = (this.s2 ^ t) >>> 0;
    this.s3 = rotl(this.s3, 11);
    return result;
  }

  /** Uniform in [0, 1). */
  next(): number {
    return this.nextU32() / 0x100000000;
  }

  range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }

  int(minInclusive: number, maxInclusive: number): number {
    return minInclusive + Math.floor(this.next() * (maxInclusive - minInclusive + 1));
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new RealmParseError("pick from empty list");
    return items[Math.floor(this.next() * items.length)] as T;
  }

  chance(p: number): boolean {
    return this.next() < p;
  }
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

function hash2(ix: number, iy: number, seed: number): number {
  let h = (Math.imul(ix, 0x27d4eb2d) ^ Math.imul(iy, 0x165667b1) ^ seed) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 0x100000000;
}

function smooth(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function valueNoise(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = smooth(x - ix);
  const fy = smooth(y - iy);
  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed);
  const d = hash2(ix + 1, iy + 1, seed);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

function fbm(x: number, y: number, seed: number, octaves: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise(x * freq, y * freq, (seed + o * 1013) >>> 0);
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

export function smin(a: number, b: number, k = 0.35): number {
  const h = Math.max(0, Math.min(1, 0.5 + (0.5 * (b - a)) / k));
  return b * (1 - h) + a * h - k * h * (1 - h);
}

export function smax(a: number, b: number, k = 0.35): number {
  return -smin(-a, -b, k);
}

export function sdGyroid(x: number, y: number, z: number, scale = 0.001, thickness = 0.05, bias = 0.2): number {
  const sx = x * scale;
  const sy = y * scale;
  const sz = z * scale;
  const dotVal = Math.sin(sx) * Math.cos(sy) + Math.sin(sy) * Math.cos(sz) + Math.sin(sz) * Math.cos(sx);
  return (Math.abs(dotVal - bias) - thickness) / scale;
}

export function emitSdfWorldShader(params: { seed: number; relief: number; density: number; heightScaleCm: number }): string {
  const seed = params.seed.toFixed(1);
  const relief = params.relief.toFixed(4);
  const density = params.density.toFixed(4);
  const heightScale = params.heightScaleCm.toFixed(1);

  return `// PrimordiaOS Sovereign SDF World Shader (Generated Engine Core)
#define SEED ${seed}
#define RELIEF ${relief}
#define DENSITY ${density}
#define HEIGHT_SCALE ${heightScale}

float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

float smax(float a, float b, float k) {
  return -smin(-a, -b, k);
}

float hash2(vec2 p) {
  p = fract(p * vec2(443.897, 441.423));
  p += dot(p, p.yx + 19.19);
  return fract(p.x * p.y);
}

float noise2d(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash2(i), hash2(i + vec2(1.0, 0.0)), f.x),
             mix(hash2(i + vec2(0.0, 1.0)), hash2(i + vec2(1.0, 1.0)), f.x), f.y);
}

float fbm2d(vec2 p) {
  float sum = 0.0, amp = 0.5;
  for(int i = 0; i < 5; i++) {
    sum += amp * noise2d(p);
    p = p * 2.02 + 11.7;
    amp *= 0.5;
  }
  return sum;
}

float sdGyroid(vec3 p, float scale, float thickness, float bias) {
  p *= scale;
  return abs(dot(sin(p), cos(p.zxy)) - bias) / scale - thickness;
}

vec2 evaluateWorld(vec3 p) {
  vec2 warp = vec2(fbm2d(p.xz * 0.00012 + 3.1), fbm2d(p.xz * 0.00012 + 7.7)) * 24.0;
  vec2 wp = p.xz + warp;
  float macro = fbm2d(wp * 0.00008);
  float ridge = 1.0 - abs(fbm2d(wp * 0.00016) * 2.0 - 1.0);
  float groundY = ((macro * macro * 1.3 + ridge * 0.7) - 0.45) * HEIGHT_SCALE * RELIEF;
  float dGround = p.y - groundY;
  float gyroid = sdGyroid(p, 0.00045, 0.12, 0.28);
  float caveCarve = (p.y < groundY - 4.0) ? -gyroid : -9999.0;
  float dTerrain = smax(dGround, caveCarve, 3.0);

  vec2 cell = vec2(60.0);
  vec2 q = mod(p.xz + cell * 0.5, cell) - cell * 0.5;
  vec2 id = floor((p.xz + cell * 0.5) / cell);
  float h = hash2(id);
  float dArch = 9999.0;
  if (h < DENSITY * 0.35) {
    float towerH = 12.0 + h * 24.0;
    vec2 dBox2 = abs(vec2(length(q) - 1.8, p.y - groundY - towerH * 0.5)) - vec2(1.8, towerH * 0.5);
    dArch = length(max(dBox2, 0.0)) + min(max(dBox2.x, dBox2.y), 0.0);
  }

  float dist = smin(dTerrain, dArch, 2.5);
  float matId = (dist == dArch) ? 2.0 : 1.0;
  return vec2(dist, matId);
}
`;
}

/* ------------------------------------------------------------------------- */
/* Lexicon + theme tables                                                     */
/* ------------------------------------------------------------------------- */

const MESH_LEXICON: Record<MeshArchetype, readonly string[]> = {
  tree: ["forest", "tree", "trees", "woods", "grove", "jungle", "orchard", "pine", "oak", "willow", "canopy"],
  rock: ["mountain", "mountains", "cliff", "cliffs", "peak", "rock", "rocks", "boulder", "canyon", "crag", "stone", "mesa"],
  structure: ["ruin", "ruins", "temple", "castle", "tower", "city", "village", "shrine", "fortress", "citadel", "outpost", "monolith", "gate"],
  crystal: ["crystal", "crystals", "gem", "gems", "shard", "shards", "obelisk", "prism", "geode"],
  foliage: ["grass", "meadow", "field", "fields", "plains", "flowers", "moss", "fern", "ferns", "reeds", "brush"],
  emitter: ["fire", "lava", "ember", "embers", "volcano", "magma", "brazier", "torch", "torches", "geyser", "vent"],
};

const ENTITY_LEXICON: Record<EntityArchetype, readonly string[]> = {
  serpent: ["dragon", "wyrm", "serpent", "snake", "naga", "leviathan", "eel", "worm"],
  quadruped: ["wolf", "beast", "hound", "cat", "lion", "stag", "horse", "bear", "boar", "tiger", "fox", "drake"],
  biped: ["giant", "golem", "knight", "warrior", "humanoid", "troll", "guardian", "titan", "sentinel", "android", "robot"],
  avian: ["bird", "raven", "phoenix", "griffin", "gryphon", "hawk", "eagle", "owl", "crow", "harpy"],
};

const WATER_WORDS = ["lake", "river", "sea", "ocean", "water", "swamp", "marsh", "lagoon", "coast", "shore", "bay"];
const SCALE_UP_WORDS = ["colossal", "giant", "huge", "massive", "towering", "enormous", "titanic", "vast"];
const SCALE_DOWN_WORDS = ["tiny", "small", "little", "miniature", "petite"];
const FOG_WORDS = ["fog", "mist", "misty", "foggy", "haze", "hazy", "storm", "stormy", "smoke"];
const TIME_WORDS: Record<TimeOfDay, readonly string[]> = {
  dawn: ["dawn", "sunrise", "morning", "daybreak"],
  noon: ["noon", "midday", "day", "daylight", "sunny", "bright"],
  dusk: ["dusk", "sunset", "evening", "twilight", "golden"],
  night: ["night", "midnight", "moon", "moonlit", "dark", "starlit", "nocturnal"],
};

interface ThemeProfile {
  weights: Record<MeshArchetype, number>;
  defaultCreature: EntityArchetype;
  defaultTime: TimeOfDay;
  palette: { primary: string; secondary: string; emissive: string; fog: string; sky: string; accent: string };
  terrainHeightCm: number;
  waterByDefault: boolean;
  fogDensity: number;
  whiteBalanceK: number;
}

const THEMES: Record<RealmTheme, ThemeProfile> = {
  "dark-fantasy": {
    weights: { tree: 0.8, rock: 0.9, structure: 0.6, crystal: 0.4, foliage: 0.5, emitter: 0.3 },
    defaultCreature: "serpent",
    defaultTime: "dusk",
    palette: { primary: "#2b2233", secondary: "#4a3b52", emissive: "#ff5a1f", fog: "#3a3346", sky: "#5b4a6e", accent: "#ff7b3a" },
    terrainHeightCm: 2400,
    waterByDefault: false,
    fogDensity: 0.035,
    whiteBalanceK: 5800,
  },
  verdant: {
    weights: { tree: 1.0, rock: 0.4, structure: 0.2, crystal: 0.1, foliage: 1.0, emitter: 0.0 },
    defaultCreature: "quadruped",
    defaultTime: "noon",
    palette: { primary: "#4f7a3a", secondary: "#86a85b", emissive: "#d8f5a2", fog: "#c7dcc0", sky: "#a8d4f0", accent: "#ffe8a3" },
    terrainHeightCm: 1600,
    waterByDefault: true,
    fogDensity: 0.012,
    whiteBalanceK: 6500,
  },
  "sci-fi": {
    weights: { tree: 0.0, rock: 0.5, structure: 1.0, crystal: 0.7, foliage: 0.1, emitter: 0.4 },
    defaultCreature: "biped",
    defaultTime: "night",
    palette: { primary: "#1d2a35", secondary: "#3c5466", emissive: "#28e0ff", fog: "#1a2633", sky: "#0f1a2a", accent: "#ff2bd6" },
    terrainHeightCm: 900,
    waterByDefault: false,
    fogDensity: 0.02,
    whiteBalanceK: 7200,
  },
  desert: {
    weights: { tree: 0.1, rock: 1.0, structure: 0.5, crystal: 0.2, foliage: 0.2, emitter: 0.1 },
    defaultCreature: "serpent",
    defaultTime: "dusk",
    palette: { primary: "#c89b62", secondary: "#e2c08d", emissive: "#ffb347", fog: "#e8cfa5", sky: "#f2b880", accent: "#ff8c42" },
    terrainHeightCm: 2000,
    waterByDefault: false,
    fogDensity: 0.008,
    whiteBalanceK: 5200,
  },
  arctic: {
    weights: { tree: 0.3, rock: 0.8, structure: 0.3, crystal: 0.8, foliage: 0.0, emitter: 0.0 },
    defaultCreature: "quadruped",
    defaultTime: "dawn",
    palette: { primary: "#dfe9f2", secondary: "#a9c2d8", emissive: "#9fe7ff", fog: "#dce8f2", sky: "#bcd6ec", accent: "#7fd4ff" },
    terrainHeightCm: 2200,
    waterByDefault: true,
    fogDensity: 0.02,
    whiteBalanceK: 7500,
  },
  volcanic: {
    weights: { tree: 0.1, rock: 1.0, structure: 0.3, crystal: 0.5, foliage: 0.0, emitter: 1.0 },
    defaultCreature: "serpent",
    defaultTime: "night",
    palette: { primary: "#1b1414", secondary: "#3d2620", emissive: "#ff3d00", fog: "#2d1a14", sky: "#40201a", accent: "#ff6a00" },
    terrainHeightCm: 3000,
    waterByDefault: false,
    fogDensity: 0.04,
    whiteBalanceK: 4800,
  },
  oceanic: {
    weights: { tree: 0.4, rock: 0.7, structure: 0.4, crystal: 0.3, foliage: 0.5, emitter: 0.0 },
    defaultCreature: "avian",
    defaultTime: "dawn",
    palette: { primary: "#2f6f8f", secondary: "#7fb7c9", emissive: "#a5fff0", fog: "#b6d6e2", sky: "#8ec7e6", accent: "#ffd29d" },
    terrainHeightCm: 1200,
    waterByDefault: true,
    fogDensity: 0.015,
    whiteBalanceK: 6800,
  },
};

const BASE_COUNTS: Record<MeshArchetype, number> = {
  tree: 140,
  rock: 80,
  structure: 14,
  crystal: 36,
  foliage: 260,
  emitter: 12,
};

const MIN_SPACING_CM: Record<MeshArchetype, number> = {
  tree: 450,
  rock: 600,
  structure: 2200,
  crystal: 350,
  foliage: 140,
  emitter: 900,
};

const SCALE_RANGES: Record<MeshArchetype, [number, number]> = {
  tree: [0.8, 1.6],
  rock: [0.6, 2.4],
  structure: [0.9, 1.4],
  crystal: [0.5, 1.8],
  foliage: [0.6, 1.3],
  emitter: [0.8, 1.5],
};

const ENTITY_BASE: Record<EntityArchetype, { heightCm: number; lengthCm: number; segments: number; breathHz: number; gaitHz: number }> = {
  quadruped: { heightCm: 140, lengthCm: 220, segments: 4, breathHz: 0.33, gaitHz: 1.0 },
  biped: { heightCm: 260, lengthCm: 80, segments: 3, breathHz: 0.25, gaitHz: 0.75 },
  serpent: { heightCm: 180, lengthCm: 900, segments: 12, breathHz: 0.2, gaitHz: 0.6 },
  avian: { heightCm: 120, lengthCm: 110, segments: 3, breathHz: 0.5, gaitHz: 1.5 },
};

const MESH_ARCHETYPES: readonly MeshArchetype[] = ["structure", "emitter", "rock", "crystal", "tree", "foliage"];
const TERRAIN_RESOLUTION = 64;
const CINEMATIC_FPS = 60;
const MAX_PROMPT_CHARS = 4000;
const MAX_ENTITIES = 4;

/* ------------------------------------------------------------------------- */
/* Parser                                                                     */
/* ------------------------------------------------------------------------- */

export class RealmParser {
  parse(input: RealmRequest): SpatialManifest {
    const request = normalizeRequest(input);
    const seed = sha256Hex(canonicalJson({ realm: "primordia.realm/1", ...request }));
    const rng = new DeterministicRng(seed);
    const noiseSeed = parseInt(seed.slice(32, 40), 16) >>> 0;
    const profile = THEMES[request.theme];

    const tokens = tokenize(request.prompt);
    const tokenSet = new Set(tokens);
    const keywords = collectKeywords(tokenSet);

    const scaleBias =
      (tokens.some((t) => SCALE_UP_WORDS.includes(t)) ? 1.35 : 1) *
      (tokens.some((t) => SCALE_DOWN_WORDS.includes(t)) ? 0.7 : 1);
    const timeOfDay = resolveTimeOfDay(tokenSet, profile.defaultTime);
    const fogBoost = tokens.some((t) => FOG_WORDS.includes(t)) ? 2.2 : 1;

    const { terrain, sdfWorld } = buildTerrain(request, profile, noiseSeed, tokenSet);
    const heightAt = (x: number, y: number) => sampleHeight(terrain, x, y);

    const weights = resolveMeshWeights(profile, tokenSet);
    const meshes: MeshAllocation[] = [];
    const occupancy = new SpatialHash(Math.max(...Object.values(MIN_SPACING_CM)));
    const half = request.extentCm / 2;
    const areaFactor = (request.extentCm / 20000) ** 2;
    const densityFactor = 0.15 + request.density * 0.85;

    for (const archetype of MESH_ARCHETYPES) {
      const target = Math.round(BASE_COUNTS[archetype] * weights[archetype] * densityFactor * Math.min(areaFactor, 6));
      if (target <= 0) continue;
      const clusters = buildClusters(rng, archetype, half);
      let placed = 0;
      let tries = 0;
      const maxTries = target * 30;
      while (placed < target && tries < maxTries) {
        tries++;
        const cluster = rng.int(0, clusters.length - 1);
        const center = clusters[cluster] as { x: number; y: number; radius: number };
        const angle = rng.range(0, Math.PI * 2);
        const dist = center.radius * Math.sqrt(rng.next());
        const x = center.x + Math.cos(angle) * dist;
        const y = center.y + Math.sin(angle) * dist;
        if (Math.abs(x) > half * 0.97 || Math.abs(y) > half * 0.97) continue;
        const z = heightAt(x, y);
        if (terrain.water.enabled && archetype !== "crystal" && z < terrain.water.levelCm + 20) continue;
        if (slopeAt(terrain, x, y) > (archetype === "rock" ? 1.4 : 0.6)) continue;
        const spacing = MIN_SPACING_CM[archetype] * (archetype === "structure" ? scaleBias : 1);
        if (!occupancy.isFree(x, y, spacing)) continue;
        occupancy.insert(x, y, spacing);

        const [smin, smax] = SCALE_RANGES[archetype];
        const uniform = rng.range(smin, smax) * (archetype === "foliage" ? 1 : scaleBias);
        const squash = archetype === "rock" ? rng.range(0.7, 1.1) : 1;
        const variant = rng.int(1, 3);
        const tilt = archetype === "rock" || archetype === "crystal" ? 12 : 3;

        meshes.push({
          id: `${archetype}_${String(placed).padStart(4, "0")}`,
          archetype,
          assetPath: `/Game/Primordia/Realm/${themeFolder(request.theme)}/SM_${capitalize(archetype)}_${String(variant).padStart(2, "0")}`,
          materialPath: `/Game/Primordia/Realm/${themeFolder(request.theme)}/MI_${capitalize(archetype)}`,
          transform: {
            location: vec(x, y, z - (archetype === "structure" ? 30 : 5)),
            rotation: { pitch: round(rng.range(-tilt, tilt)), yaw: round(rng.range(0, 360)), roll: round(rng.range(-tilt, tilt)) },
            scale: vec(uniform, uniform, uniform * squash, 3),
          },
          collision: archetype === "foliage" || archetype === "emitter" ? "none" : archetype === "structure" ? "complex" : "simple",
          castShadows: archetype !== "foliage" || request.density < 0.7,
          cluster,
        });
        placed++;
      }
    }

    const entities = buildEntities(rng, request, profile, tokens, scaleBias, occupancy, heightAt, terrain);
    const lighting = buildLighting(rng, profile, timeOfDay, fogBoost, meshes);
    const cinematic = buildCinematic(request, terrain, entities, meshes, heightAt);

    const stats = {
      tree: 0,
      rock: 0,
      structure: 0,
      crystal: 0,
      foliage: 0,
      emitter: 0,
      entities: entities.length,
    };
    for (const m of meshes) stats[m.archetype]++;

    const maxZ = Math.max(...terrain.heightSamples, terrain.water.levelCm) + 5000;
    const minZ = Math.min(...terrain.heightSamples, terrain.water.levelCm) - 500;

    return {
      schema: "primordia.realm-manifest/1",
      manifestId: seed.slice(0, 16),
      seed,
      request,
      keywords,
      bounds: { min: vec(-half, -half, minZ), max: vec(half, half, maxZ) },
      terrain,
      sdfWorld,
      meshes,
      entities,
      lighting,
      cinematic,
      stats,
    };
  }
}

/* ------------------------------------------------------------------------- */
/* Stages                                                                     */
/* ------------------------------------------------------------------------- */

function normalizeRequest(input: RealmRequest): Required<RealmRequest> {
  if (!input || typeof input !== "object") throw new RealmParseError("request must be an object");
  if (typeof input.prompt !== "string") throw new RealmParseError("prompt must be a string");
  const prompt = input.prompt.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (prompt.length === 0) throw new RealmParseError("prompt must not be empty");
  if (prompt.length > MAX_PROMPT_CHARS) throw new RealmParseError(`prompt exceeds ${MAX_PROMPT_CHARS} characters`);
  if (!REALM_THEMES.includes(input.theme)) {
    throw new RealmParseError(`theme must be one of: ${REALM_THEMES.join(", ")}`);
  }
  if (typeof input.density !== "number" || !Number.isFinite(input.density) || input.density < 0 || input.density > 1) {
    throw new RealmParseError("density must be a number in [0, 1]");
  }
  const extent = input.extentCm ?? 20000;
  if (typeof extent !== "number" || !Number.isFinite(extent)) throw new RealmParseError("extentCm must be a finite number");
  return {
    prompt,
    theme: input.theme,
    density: round(input.density, 4),
    seedSalt: input.seedSalt ?? "",
    extentCm: Math.round(Math.min(200000, Math.max(5000, extent))),
  };
}

function tokenize(prompt: string): string[] {
  return prompt
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

function collectKeywords(tokens: Set<string>): string[] {
  const all = [
    ...Object.values(MESH_LEXICON).flat(),
    ...Object.values(ENTITY_LEXICON).flat(),
    ...WATER_WORDS,
    ...SCALE_UP_WORDS,
    ...SCALE_DOWN_WORDS,
    ...FOG_WORDS,
    ...Object.values(TIME_WORDS).flat(),
  ];
  return [...new Set(all.filter((w) => tokens.has(w)))].sort();
}

function resolveTimeOfDay(tokens: Set<string>, fallback: TimeOfDay): TimeOfDay {
  for (const time of ["night", "dusk", "dawn", "noon"] as const) {
    if (TIME_WORDS[time].some((w) => tokens.has(w))) return time;
  }
  return fallback;
}

function resolveMeshWeights(profile: ThemeProfile, tokens: Set<string>): Record<MeshArchetype, number> {
  const weights = { ...profile.weights };
  let mentioned = false;
  for (const archetype of MESH_ARCHETYPES) {
    const hits = MESH_LEXICON[archetype].filter((w) => tokens.has(w)).length;
    if (hits > 0) {
      mentioned = true;
      weights[archetype] = Math.min(2, Math.max(weights[archetype], 0.5) * (1.4 + 0.3 * hits));
    }
  }
  if (mentioned) {
    // Prompted features dominate; unmentioned theme features recede.
    for (const archetype of MESH_ARCHETYPES) {
      if (!MESH_LEXICON[archetype].some((w) => tokens.has(w))) weights[archetype] *= 0.45;
    }
  }
  return weights;
}

function buildTerrain(
  request: Required<RealmRequest>,
  profile: ThemeProfile,
  noiseSeed: number,
  tokens: Set<string>,
): { terrain: TerrainConfig; sdfWorld: SdfWorldConfig } {
  const mountainous = MESH_LEXICON.rock.some((w) => ["mountain", "mountains", "peak", "cliff", "cliffs", "canyon"].includes(w) && tokens.has(w));
  const relief = mountainous ? 2.2 : 1;
  const heightScale = Math.round(profile.terrainHeightCm * relief * Math.sqrt(request.extentCm / 20000));
  const samples: number[] = [];
  const res = TERRAIN_RESOLUTION;
  for (let j = 0; j < res; j++) {
    for (let i = 0; i < res; i++) {
      const u = i / (res - 1);
      const v = j / (res - 1);

      // Tectonic domain warping for geological drift
      const warpU = (fbm(u * 3.1, v * 7.7, noiseSeed, 3) - 0.5) * 0.25;
      const warpV = (fbm(u * 11.2, v * 1.4, (noiseSeed + 100) >>> 0, 3) - 0.5) * 0.25;
      const wu = u + warpU;
      const wv = v + warpV;

      // Primary macro terrain elevation
      const macro = fbm(wu * 4, wv * 4, noiseSeed, 5);
      // Ridge noise for sharp peaks and tectonic crests
      const ridge = 1.0 - Math.abs(fbm(wu * 8.8, wv * 8.8, (noiseSeed + 200) >>> 0, 4) * 2 - 1);

      // Walkable central hero clearing
      const dx = u - 0.5;
      const dy = v - 0.5;
      const radial = Math.min(1, Math.sqrt(dx * dx + dy * dy) * 2.2);

      // SDF elevation blending with continuous smooth profile
      const rawElevation = (macro * macro * 1.3 + ridge * 0.7) - 0.45;
      const h = rawElevation * heightScale * (0.35 + 0.65 * radial);
      samples.push(Math.round(h));
    }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const waterEnabled = profile.waterByDefault || WATER_WORDS.some((w) => tokens.has(w));
  const waterLevel = waterEnabled ? (sorted[Math.floor(sorted.length * 0.22)] as number) : (sorted[0] as number) - 1000;
  const folder = themeFolder(request.theme);

  const terrain: TerrainConfig = {
    extentCm: request.extentCm,
    resolution: res,
    heightScaleCm: heightScale,
    heightSamples: samples,
    materialPath: `/Game/Primordia/Realm/${folder}/MI_Landscape`,
    water: { enabled: waterEnabled, levelCm: waterLevel, materialPath: `/Game/Primordia/Realm/${folder}/MI_Water` },
  };

  const sdfWorld: SdfWorldConfig = {
    seed: noiseSeed,
    relief,
    density: request.density,
    heightScaleCm: heightScale,
    shaderGlsl: emitSdfWorldShader({
      seed: noiseSeed,
      relief,
      density: request.density,
      heightScaleCm: heightScale,
    }),
  };

  return { terrain, sdfWorld };
}

/** Bilinear height lookup in world cm. */
export function sampleHeight(terrain: TerrainConfig, x: number, y: number): number {
  const half = terrain.extentCm / 2;
  const res = terrain.resolution;
  const fx = clamp(((x + half) / terrain.extentCm) * (res - 1), 0, res - 1);
  const fy = clamp(((y + half) / terrain.extentCm) * (res - 1), 0, res - 1);
  const i0 = Math.floor(fx);
  const j0 = Math.floor(fy);
  const i1 = Math.min(i0 + 1, res - 1);
  const j1 = Math.min(j0 + 1, res - 1);
  const tx = fx - i0;
  const ty = fy - j0;
  const at = (i: number, j: number) => terrain.heightSamples[j * res + i] as number;
  const top = at(i0, j0) + (at(i1, j0) - at(i0, j0)) * tx;
  const bottom = at(i0, j1) + (at(i1, j1) - at(i0, j1)) * tx;
  return top + (bottom - top) * ty;
}

export function calculateNormalAt(terrain: TerrainConfig, x: number, y: number): Vector3 {
  const step = terrain.extentCm / (terrain.resolution - 1);
  const dzdx = (sampleHeight(terrain, x + step, y) - sampleHeight(terrain, x - step, y)) / (2 * step);
  const dzdy = (sampleHeight(terrain, x, y + step) - sampleHeight(terrain, x, y - step)) / (2 * step);
  const len = Math.sqrt(dzdx * dzdx + dzdy * dzdy + 1.0) || 1.0;
  return vec(-dzdx / len, -dzdy / len, 1.0 / len);
}

function slopeAt(terrain: TerrainConfig, x: number, y: number): number {
  const step = terrain.extentCm / (terrain.resolution - 1);
  const dzdx = (sampleHeight(terrain, x + step, y) - sampleHeight(terrain, x - step, y)) / (2 * step);
  const dzdy = (sampleHeight(terrain, x, y + step) - sampleHeight(terrain, x, y - step)) / (2 * step);
  return Math.sqrt(dzdx * dzdx + dzdy * dzdy);
}

function buildClusters(rng: DeterministicRng, archetype: MeshArchetype, half: number): { x: number; y: number; radius: number }[] {
  const config: Record<MeshArchetype, { count: [number, number]; radius: [number, number] }> = {
    tree: { count: [3, 6], radius: [0.25, 0.45] },
    rock: { count: [3, 7], radius: [0.15, 0.4] },
    structure: { count: [1, 3], radius: [0.15, 0.3] },
    crystal: { count: [2, 4], radius: [0.08, 0.18] },
    foliage: { count: [4, 8], radius: [0.2, 0.5] },
    emitter: { count: [1, 3], radius: [0.1, 0.25] },
  };
  const c = config[archetype];
  const n = rng.int(c.count[0], c.count[1]);
  const clusters: { x: number; y: number; radius: number }[] = [];
  for (let i = 0; i < n; i++) {
    clusters.push({
      x: rng.range(-half * 0.8, half * 0.8),
      y: rng.range(-half * 0.8, half * 0.8),
      radius: rng.range(c.radius[0], c.radius[1]) * half,
    });
  }
  return clusters;
}

function buildEntities(
  rng: DeterministicRng,
  request: Required<RealmRequest>,
  profile: ThemeProfile,
  tokens: string[],
  scaleBias: number,
  occupancy: SpatialHash,
  heightAt: (x: number, y: number) => number,
  terrain: TerrainConfig,
): EntitySpec[] {
  const found: { archetype: EntityArchetype; word: string }[] = [];
  for (const token of tokens) {
    for (const archetype of Object.keys(ENTITY_LEXICON) as EntityArchetype[]) {
      if (ENTITY_LEXICON[archetype].includes(token) && !found.some((f) => f.word === token)) {
        found.push({ archetype, word: token });
      }
    }
  }
  if (found.length === 0) found.push({ archetype: profile.defaultCreature, word: defaultName(profile.defaultCreature) });

  const perKind = 1 + Math.floor(request.density * 1.5);
  const entities: EntitySpec[] = [];
  const half = request.extentCm / 2;
  for (const { archetype, word } of found) {
    for (let k = 0; k < perKind && entities.length < MAX_ENTITIES; k++) {
      const base = ENTITY_BASE[archetype];
      const sizeJitter = rng.range(0.85, 1.2) * scaleBias;
      let x = 0;
      let y = 0;
      for (let attempt = 0; attempt < 200; attempt++) {
        const radius = rng.range(0, half * (entities.length === 0 ? 0.12 : 0.4));
        const angle = rng.range(0, Math.PI * 2);
        const cx = Math.cos(angle) * radius;
        const cy = Math.sin(angle) * radius;
        const aboveWater = !terrain.water.enabled || heightAt(cx, cy) > terrain.water.levelCm + 30 || archetype === "serpent";
        if (aboveWater && occupancy.isFree(cx, cy, base.lengthCm * sizeJitter)) {
          x = cx;
          y = cy;
          break;
        }
      }
      occupancy.insert(x, y, base.lengthCm * sizeJitter);
      const index = entities.length;
      const name = `${capitalize(word)}${index === 0 ? "" : `_${index}`}`;
      const fbxName = `SK_${capitalize(word)}_${String(index).padStart(2, "0")}`;
      const hover = archetype === "avian" ? rng.range(300, 900) : 0;
      entities.push({
        id: `entity_${String(index).padStart(2, "0")}`,
        name,
        archetype,
        heightCm: round(base.heightCm * sizeJitter),
        bodyLengthCm: round(base.lengthCm * sizeJitter),
        segmentCount: base.segments,
        colorHex: k % 2 === 0 ? profile.palette.primary : profile.palette.secondary,
        emissiveHex: profile.palette.emissive,
        breathHz: round(base.breathHz * rng.range(0.9, 1.1), 3),
        gaitHz: round(base.gaitHz * rng.range(0.9, 1.1), 3),
        transform: {
          location: vec(x, y, heightAt(x, y) + hover),
          rotation: { pitch: 0, yaw: round(rng.range(0, 360)), roll: 0 },
          scale: vec(1, 1, 1),
        },
        unrealAssetPath: `/Game/Primordia/Characters/${fbxName}`,
        fbxName,
      });
    }
  }
  return entities;
}

function buildLighting(
  rng: DeterministicRng,
  profile: ThemeProfile,
  timeOfDay: TimeOfDay,
  fogBoost: number,
  meshes: MeshAllocation[],
): LightingConfig {
  const sunTable: Record<TimeOfDay, { pitch: number; lux: number; kelvin: number; exposure: number; sky: number }> = {
    dawn: { pitch: -8, lux: 18000, kelvin: 3800, exposure: 0.6, sky: 0.8 },
    noon: { pitch: -62, lux: 100000, kelvin: 6200, exposure: 0, sky: 1.0 },
    dusk: { pitch: -6, lux: 12000, kelvin: 3200, exposure: 0.8, sky: 0.7 },
    night: { pitch: -35, lux: 0.5, kelvin: 8500, exposure: 3.5, sky: 0.25 },
  };
  const sun = sunTable[timeOfDay];

  const accents: AccentLight[] = [];
  const lightable = meshes.filter((m) => m.archetype === "emitter" || m.archetype === "crystal" || m.archetype === "structure");
  const maxAccents = 24;
  const stride = Math.max(1, Math.ceil(lightable.length / maxAccents));
  for (let i = 0; i < lightable.length && accents.length < maxAccents; i += stride) {
    const m = lightable[i] as MeshAllocation;
    const emitter = m.archetype === "emitter";
    accents.push({
      id: `accent_${String(accents.length).padStart(2, "0")}`,
      kind: m.archetype === "structure" ? "spot" : "point",
      location: vec(m.transform.location.x, m.transform.location.y, m.transform.location.z + (emitter ? 120 : 250)),
      colorHex: emitter ? profile.palette.emissive : profile.palette.accent,
      intensityCandela: round((emitter ? 40 : 18) * (timeOfDay === "night" ? 2.5 : 1) * rng.range(0.8, 1.2)),
      attenuationRadiusCm: round(emitter ? 1800 : 1200),
    });
  }

  return {
    timeOfDay,
    sun: {
      pitch: sun.pitch,
      yaw: round(rng.range(0, 360)),
      intensityLux: sun.lux,
      colorTemperatureK: sun.kelvin,
      castShadows: true,
    },
    skyLight: { intensity: sun.sky, tintHex: profile.palette.sky, realTimeCapture: true },
    fog: {
      enabled: true,
      density: round(profile.fogDensity * fogBoost, 4),
      heightFalloff: round(timeOfDay === "night" ? 0.35 : 0.2, 3),
      colorHex: profile.palette.fog,
      volumetric: profile.fogDensity * fogBoost > 0.02,
    },
    postProcess: {
      exposureCompensation: sun.exposure,
      bloomIntensity: round(timeOfDay === "night" ? 1.2 : 0.6, 2),
      vignetteIntensity: 0.4,
      filmGrainIntensity: 0.12,
      whiteBalanceTempK: profile.whiteBalanceK,
    },
    accents,
  };
}

function buildCinematic(
  request: Required<RealmRequest>,
  terrain: TerrainConfig,
  entities: EntitySpec[],
  meshes: MeshAllocation[],
  heightAt: (x: number, y: number) => number,
): { fps: number; shots: CameraShot[] } {
  const half = request.extentCm / 2;
  const hero = entities[0];
  const heroLoc = hero ? hero.transform.location : vec(0, 0, heightAt(0, 0));
  const heroH = hero ? hero.heightCm : 200;
  const landmark = meshes.find((m) => m.archetype === "structure") ?? meshes.find((m) => m.archetype === "rock");
  const landmarkLoc = landmark ? landmark.transform.location : vec(half * 0.3, half * 0.3, heightAt(half * 0.3, half * 0.3));
  const craneHeight = Math.max(...terrain.heightSamples) + 3000;

  const lookAt = (from: Vector3, to: Vector3): Rotator => {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const yaw = (Math.atan2(dy, dx) * 180) / Math.PI;
    const pitch = (Math.atan2(dz, Math.sqrt(dx * dx + dy * dy)) * 180) / Math.PI;
    return { pitch: round(pitch), yaw: round(yaw), roll: 0 };
  };
  const shot = (
    name: string,
    durationSeconds: number,
    from: Vector3,
    to: Vector3,
    targetStart: Vector3,
    targetEnd: Vector3,
    focalLengthMm: number,
    aperture: number,
    focusTargetId: string | null,
  ): CameraShot => ({
    name,
    durationSeconds,
    start: { location: from, rotation: lookAt(from, targetStart) },
    end: { location: to, rotation: lookAt(to, targetEnd) },
    focalLengthMm,
    aperture,
    focusTargetId,
  });

  const orbitR = Math.max(600, heroH * 4);
  const eye = heroLoc.z + heroH * 0.6;
  const heroFocus = vec(heroLoc.x, heroLoc.y, heroLoc.z + heroH * 0.5);
  const heroId = hero ? hero.id : null;

  return {
    fps: CINEMATIC_FPS,
    shots: [
      shot(
        "Establishing_Crane",
        5,
        vec(-half * 0.85, -half * 0.85, craneHeight),
        vec(-half * 0.45, -half * 0.45, craneHeight * 0.55),
        vec(0, 0, heightAt(0, 0)),
        heroFocus,
        24,
        8,
        null,
      ),
      shot(
        "Landmark_Dolly",
        4,
        vec(landmarkLoc.x - 3500, landmarkLoc.y - 1500, landmarkLoc.z + 600),
        vec(landmarkLoc.x - 1800, landmarkLoc.y - 600, landmarkLoc.z + 350),
        landmarkLoc,
        landmarkLoc,
        35,
        4,
        landmark ? landmark.id : null,
      ),
      shot(
        "Hero_Orbit",
        6,
        vec(heroLoc.x + orbitR, heroLoc.y, eye),
        vec(heroLoc.x, heroLoc.y + orbitR, eye),
        heroFocus,
        heroFocus,
        50,
        2.8,
        heroId,
      ),
      shot(
        "Hero_CloseUp",
        3,
        vec(heroLoc.x + orbitR * 0.35, heroLoc.y - orbitR * 0.2, heroLoc.z + heroH * 0.85),
        vec(heroLoc.x + orbitR * 0.28, heroLoc.y - orbitR * 0.15, heroLoc.z + heroH * 0.8),
        vec(heroLoc.x, heroLoc.y, heroLoc.z + heroH * 0.8),
        vec(heroLoc.x, heroLoc.y, heroLoc.z + heroH * 0.8),
        85,
        1.8,
        heroId,
      ),
      shot(
        "Closing_Pullback",
        5,
        vec(heroLoc.x - orbitR * 0.8, heroLoc.y - orbitR * 0.8, eye + 200),
        vec(heroLoc.x - half * 0.5, heroLoc.y - half * 0.5, craneHeight * 0.8),
        heroFocus,
        vec(0, 0, heightAt(0, 0)),
        28,
        5.6,
        heroId,
      ),
    ],
  };
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* ------------------------------------------------------------------------- */

class SpatialHash {
  private readonly cells = new Map<string, { x: number; y: number; r: number }[]>();
  constructor(private readonly cellSize: number) {}

  private key(ix: number, iy: number): string {
    return `${ix},${iy}`;
  }

  isFree(x: number, y: number, spacing: number): boolean {
    const reach = Math.ceil((spacing + this.cellSize) / this.cellSize);
    const cx = Math.floor(x / this.cellSize);
    const cy = Math.floor(y / this.cellSize);
    for (let i = cx - reach; i <= cx + reach; i++) {
      for (let j = cy - reach; j <= cy + reach; j++) {
        const bucket = this.cells.get(this.key(i, j));
        if (!bucket) continue;
        for (const p of bucket) {
          const min = Math.max(spacing, p.r) * 0.5 + Math.min(spacing, p.r) * 0.25;
          const dx = p.x - x;
          const dy = p.y - y;
          if (dx * dx + dy * dy < min * min) return false;
        }
      }
    }
    return true;
  }

  insert(x: number, y: number, spacing: number): void {
    const k = this.key(Math.floor(x / this.cellSize), Math.floor(y / this.cellSize));
    const bucket = this.cells.get(k);
    if (bucket) bucket.push({ x, y, r: spacing });
    else this.cells.set(k, [{ x, y, r: spacing }]);
  }
}

function defaultName(archetype: EntityArchetype): string {
  return { quadruped: "beast", biped: "sentinel", serpent: "wyrm", avian: "raven" }[archetype];
}

function themeFolder(theme: RealmTheme): string {
  return theme
    .split("-")
    .map((p) => capitalize(p))
    .join("");
}

function capitalize(s: string): string {
  return s.length === 0 ? s : s[0]!.toUpperCase() + s.slice(1);
}

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function vec(x: number, y: number, z: number, digits = 2): Vector3 {
  return { x: round(x, digits), y: round(y, digits), z: round(z, digits) };
}
