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

// ─── SDF Graph types (JSON-serializable intermediate representation) ──────────

export type SdfLayerOperation = "union" | "subtract" | "intersect" | "replace";
export type SdfLayerKind = "terrain" | "cave" | "water" | "architecture" | "civilization" | "portal" | "decoration" | "ruin";

export interface SdfNodeBase {
  op: string;
  materialId: number;
}

/** Layered SDF node — the atom of world geometry */
export interface SdfLayer {
  name: string;
  kind: SdfLayerKind;
  operation: SdfLayerOperation;
  blendK: number;
  node: SdfNodeBase & Record<string, unknown>;
}

/**
 * SdfGraph — the World Compiler output.
 *
 * An ordered list of CSG layers that together define the complete 3D geometry
 * of a realm. The graph is evaluable at any (x,y,z):
 *   - On CPU: sdfGraph.mjs evaluateGraph()
 *   - On GPU: sdfGraph.mjs emitGraphShader()
 *   - In Unreal Niagara: transmitted via WebSocket bridge
 *
 * Layer operations compose via smin/smax constructive solid geometry:
 *   union(a, b, k)     → smin(a, b, k)   smooth join
 *   subtract(a, b, k)  → smax(a,-b, k)   carve b from a
 *   intersect(a, b, k) → smax(a, b, k)   keep overlap
 *   replace(a, b)      → b               hard override
 *
 * Positions are centimetres. A node with anchorX/anchorZ is ground-anchored: its y values
 * (baseY, cy) are relative to the terrain height at that point, so a castle stands on its hill.
 */
export interface SdfGraph {
  seed: number;
  layers: SdfLayer[];
  /** Authoritative GLSL evaluateWorld(vec3 p) → vec2(dist, matId) for GPU */
  shaderGlsl: string;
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
  /**
   * SDF Graph — the authoritative world geometry as constructive solid geometry.
   * This is the substrate. The heightmap in terrain{} is derived from it.
   * The meshes are placed on its isosurface. Entities query it for capabilities.
   * Renderers evaluate it directly.
   */
  sdfGraph: SdfGraph;
  /** Legacy flat config retained for backward-compat GPU shader routing. */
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

    // ── Compile the SDF Graph: language → geometry layers ──────────────────
    const sdfGraph: SdfGraph = compileSdfGraph(request, noiseSeed, terrain, sdfWorld);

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
      sdfGraph,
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

/* ------------------------------------------------------------------------- */
/* SDF Graph compiler — language → geometry layers                            */
/* ------------------------------------------------------------------------- */

const GRAPH_CAVE_WORDS = ["cave", "caves", "cavern", "caverns", "underground", "subterranean", "tunnel", "tunnels", "hollow", "grotto"];
const GRAPH_MOUNTAIN_WORDS = ["mountain", "mountains", "peak", "peaks", "cliff", "cliffs", "volcano", "volcanic", "crag", "mesa", "plateau"];
const GRAPH_CASTLE_WORDS = ["castle", "fortress", "citadel", "stronghold", "bastion", "fort", "battlement", "rampart"];
const GRAPH_TOWER_WORDS = ["tower", "towers", "spire", "spires", "obelisk", "monolith", "pillar", "monument"];
const GRAPH_RUIN_WORDS = ["ruin", "ruins", "ancient", "abandoned", "crumbled", "fallen", "wreckage", "remnant"];
const GRAPH_CRYSTAL_WORDS = ["crystal", "crystals", "gem", "gems", "shard", "shards", "geode", "prism"];
const GRAPH_PORTAL_WORDS = ["portal", "void", "rift", "anomaly", "warp", "nexus", "singularity"];
const GRAPH_WATER_WORDS2 = ["ocean", "sea", "lake", "river", "water", "swamp", "marsh", "lagoon", "coast", "shore", "flood"];

function graphHas(tokens: Set<string>, words: string[]): boolean {
  return words.some((w) => tokens.has(w));
}

function makeLayer(
  name: string,
  kind: SdfLayerKind,
  node: Record<string, unknown>,
  operation: SdfLayerOperation = "union",
  blendK = 300,
): SdfLayer {
  return { name, kind, operation, blendK, node: node as SdfLayer["node"] };
}

/**
 * Compile a RealmRequest into a JSON-serializable SdfGraph.
 * Language keywords directly map to SDF layer operations (CSG).
 *
 * "castle"  → tower[] + wall[] - gate[]   (constructive geometry)
 * "cave"    → terrain - gyroid            (subtractive)
 * "void"    → terrain - sphere            (subtractive anomaly)
 * "crystal" → crystal field union         (additive decoration)
 */
function compileSdfGraph(
  request: Required<RealmRequest>,
  noiseSeed: number,
  terrain: TerrainConfig,
  sdfWorld: SdfWorldConfig,
): SdfGraph {
  const tokens = new Set(tokenize(request.prompt));
  const extentCm = request.extentCm;
  const density = request.density;
  const seed = noiseSeed;

  const mountainous = graphHas(tokens, GRAPH_MOUNTAIN_WORDS);
  const hasCaves = graphHas(tokens, GRAPH_CAVE_WORDS)
    || ["dark-fantasy", "sci-fi", "arctic", "volcanic"].includes(request.theme);
  const hasWater = graphHas(tokens, GRAPH_WATER_WORDS2)
    || terrain.water.enabled;
  const hasCastle = graphHas(tokens, GRAPH_CASTLE_WORDS);
  const hasTowers = graphHas(tokens, GRAPH_TOWER_WORDS);
  const hasRuins = graphHas(tokens, GRAPH_RUIN_WORDS);
  const hasCrystals = graphHas(tokens, GRAPH_CRYSTAL_WORDS);
  const hasPortal = graphHas(tokens, GRAPH_PORTAL_WORDS);

  const scaleBias =
    (tokens.has("colossal") || tokens.has("massive") || tokens.has("giant") ? 1.4 : 1) *
    (tokens.has("tiny") || tokens.has("small") ? 0.7 : 1);

  const layers: SdfLayer[] = [];

  // ── Layer 0: Macro terrain substrate ──────────────────────────────────────
  layers.push(makeLayer("terrain", "terrain", {
    op: "terrain",
    seed,
    relief: sdfWorld.relief,
    heightScaleCm: sdfWorld.heightScaleCm,
    terrainFreq: 0.00008,
    warpFreq: 0.00012,
    warpAmp: terrain.heightScaleCm * 0.8,
    ridgeWeight: 0.7,
    macroWeight: 1.3,
    centralClearingRadius: 0.35,
    materialId: 1,
  }, "union", 400));

  // ── Layer 1: Tectonic mountain uplifts ────────────────────────────────────
  if (mountainous) {
    const numMountains = Math.min(5, 1 + Math.floor(density * 2));
    for (let i = 0; i < numMountains; i++) {
      const angle = (seed * 0.37 + i * 1.4) % (Math.PI * 2);
      const dist = extentCm * (0.25 + ((seed * (i + 7)) % 100) / 200);
      layers.push(makeLayer(`mountain_${i}`, "terrain", {
        op: "mountain",
        cx: Math.cos(angle) * dist,
        cz: Math.sin(angle) * dist,
        radiusCm: extentCm * (0.15 + ((seed * (i + 3)) % 100) / 500),
        heightCm: 3000 + (seed * (i + 1) % 5000),
        sharpness: 2.5 + density,
        seed: seed + i,
        materialId: 1,
      }, "union", 800));
    }
  }

  // ── Layer 2: Subterranean gyroid cave network (subtractive) ───────────────
  if (hasCaves) {
    const caveIntensity = graphHas(tokens, GRAPH_CAVE_WORDS) ? 1.4 : 1.0;
    layers.push(makeLayer("caves", "cave", {
      op: "cave",
      scale: 0.00045,
      thickness: round(0.1 * caveIntensity, 4),
      bias: 0.28,
      depthBelowSurface: round(300 / caveIntensity),
      materialId: 3,
    }, "subtract", 300));
  }

  // ── Layer 3: Water plane ──────────────────────────────────────────────────
  if (hasWater) {
    layers.push(makeLayer("water", "water", {
      op: "water",
      levelCm: terrain.water.levelCm,
      materialId: 4,
    }, "union", 200));
  }

  // ── Layer 4: Castle / Fortress as CSG ────────────────────────────────────
  if (hasCastle) {
    const angle = (seed * 0.47) % (Math.PI * 2);
    const dist = extentCm * 0.22;
    const cx = Math.cos(angle) * dist;
    const cz = Math.sin(angle) * dist;
    const wallH = round((500 + (seed % 400)) * scaleBias);
    const towerH = round(wallH * 1.8 * scaleBias);
    const towerR = round(180 * scaleBias);
    const courtR = round((2000 + (seed % 1000)) * scaleBias);

    // 4 corner towers
    const corners: [number, number][] = [
      [cx + courtR * 0.7, cz + courtR * 0.7],
      [cx - courtR * 0.7, cz + courtR * 0.7],
      [cx - courtR * 0.7, cz - courtR * 0.7],
      [cx + courtR * 0.7, cz - courtR * 0.7],
    ];
    corners.forEach(([tx, tz], i) => {
      layers.push(makeLayer(`castle_tower_${i}`, "architecture", {
        op: "tower", cx: tx, cz: tz, radiusCm: towerR, heightCm: towerH, baseY: 0, anchorX: cx, anchorZ: cz, materialId: 2,
      }, "union", 200));
    });

    // Keep (central, tallest)
    layers.push(makeLayer("castle_keep", "architecture", {
      op: "tower", cx, cz, radiusCm: round(towerR * 1.6), heightCm: round(towerH * 1.5), baseY: 0, anchorX: cx, anchorZ: cz, materialId: 2,
    }, "union", 250));

    // Curtain walls (4 segments)
    const wallPairs: [number, number][] = [[0, 1], [1, 2], [2, 3], [3, 0]];
    wallPairs.forEach(([a, b], i) => {
      const [ax, az] = corners[a]!;
      const [bx, bz] = corners[b]!;
      const mx = (ax + bx) * 0.5, mz = (az + bz) * 0.5;
      const ang = Math.atan2(bz - az, bx - ax) * 180 / Math.PI;
      const len = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
      layers.push(makeLayer(`castle_wall_${i}`, "architecture", {
        op: "wall", cx: mx, cz: mz, lengthCm: round(len), thicknessCm: 80, heightCm: wallH,
        angleDeg: round(ang), baseY: 0, anchorX: cx, anchorZ: cz, materialId: 2,
      }, "union", 150));
    });

    // Gatehouse arch (subtracted opening)
    layers.push(makeLayer("castle_gate", "architecture", {
      op: "gate", cx, cz: cz - courtR * 0.7, widthCm: round(320 * scaleBias),
      heightCm: round(wallH * 0.9), depthCm: 180, angleDeg: 0, baseY: 0, anchorX: cx, anchorZ: cz, materialId: 2,
    }, "subtract", 100));

    // Ruin decay: void sphere craters carve chunks away
    if (hasRuins) {
      for (let i = 0; i < 3; i++) {
        const rAngle = (seed * 1.7 + i * 2.1) % (Math.PI * 2);
        const rDist = 500 + (seed % 800);
        layers.push(makeLayer(`ruin_void_${i}`, "ruin", {
          op: "void_sphere",
          cx: cx + Math.cos(rAngle) * rDist, cy: wallH * 0.5, cz: cz + Math.sin(rAngle) * rDist,
          radiusCm: 200 + (seed * (i + 1) % 300), anchorX: cx, anchorZ: cz, materialId: 0,
        }, "subtract", 150));
      }
    }
  }

  // ── Layer 5: Standalone towers / monolith field ───────────────────────────
  if (hasTowers && !hasCastle) {
    layers.push(makeLayer("monolith_field", "architecture", {
      op: "monolith_field",
      cellSizeCm: 6000,
      minHeightCm: round(1200 * scaleBias),
      maxHeightCm: round(3600 * scaleBias),
      minRadiusCm: round(150 * scaleBias),
      maxRadiusCm: round(350 * scaleBias),
      density: round(Math.min(0.45, 0.2 + density * 0.3)),
      seed,
      centralClearingCm: 1800,
      materialId: 2,
    }, "union", 250));
  }

  // ── Layer 6: Crystal spire field ─────────────────────────────────────────
  if (hasCrystals) {
    layers.push(makeLayer("crystals", "decoration", {
      op: "crystal_field",
      cellSizeCm: round(2500 / scaleBias),
      spireHeightCm: round(600 * scaleBias),
      spireRadiusCm: round(50 * scaleBias),
      density: round(0.3 + density * 0.4, 4),
      seed,
      materialId: 5,
    }, "union", 100));
  }

  // ── Layer 7: Void portal (subtractive anomaly) ────────────────────────────
  if (hasPortal) {
    const pAngle = (seed * 1.13) % (Math.PI * 2);
    const pDist = extentCm * 0.3;
    layers.push(makeLayer("portal_void", "portal", {
      op: "void_sphere",
      cx: Math.cos(pAngle) * pDist,
      cy: terrain.heightScaleCm * 0.4,
      cz: Math.sin(pAngle) * pDist,
      radiusCm: round(800 * scaleBias),
      materialId: 0,
    }, "subtract", 400));
  }

  // ── Emit GLSL for the full graph ──────────────────────────────────────────
  const shaderGlsl = emitGraphGlsl(layers, seed);

  return { seed, layers, shaderGlsl };
}

/**
 * Emit a GLSL evaluateWorld(vec3 p) → vec2(dist, matId) function from the compiled graph
 * layers. The shader works in metres; graph parameters are centimetres.
 *
 * Every layer compiles to its own distance `nd`, then the layer's `operation` folds it into
 * the running distance `d` (k = blendK in metres):
 *   union     → d = smin(d,  nd, k)   new material where nd is nearest
 *   subtract  → d = smax(d, -nd, k)   new material on the carved surface
 *   intersect → d = smax(d,  nd, k)
 *   replace   → d = nd
 * materialId 0 means "keep the existing material" (a void that only carves).
 */
function emitGraphGlsl(layers: SdfLayer[], seed: number): string {
  const num = (v: unknown, fallback: number) => {
    const n = Number(v ?? fallback);
    return Number.isFinite(n) ? n : fallback;
  };
  const m = (cm: unknown, fallbackCm: number) => num(cm, fallbackCm) / 100;   // cm → m
  const f = (v: number, digits = 3) => v.toFixed(digits);                     // always a GLSL float literal
  const v2 = (x: number, y: number) => `vec2(${f(x)},${f(y)})`;
  const v3 = (x: number, y: number, z: number) => `vec3(${f(x)},${f(y)},${f(z)})`;
  // Rotation about Y as (cos, sin), so the shader doesn't recompute it per pixel.
  const cs = (deg: number) => v2(Math.cos(deg * Math.PI / 180), Math.sin(deg * Math.PI / 180));

  // Ground anchoring: a node with anchorX/anchorZ has its y values relative to the terrain height
  // at that point. Each anchor's height is computed once per evaluation, and a castle shares one
  // anchor so it stays rigid. Built solids also reach FOUNDATION_M below their base, so sloped
  // ground never leaves a gap under them.
  const FOUNDATION_M = 3;
  const terrainNode = layers.find((l) => l.node.op === "terrain")?.node as Record<string, unknown> | undefined;
  const terrainArgs = terrainNode ? `${f(num(terrainNode["relief"], 1), 4)}, ${f(num(terrainNode["heightScaleCm"], 0), 1)}` : "";
  const anchors = new Map<string, { name: string; x: number; z: number }>();
  const anchorOf = (n: Record<string, unknown>): string | null => {
    if (!terrainNode || n["anchorX"] === undefined) return null;
    const x = m(n["anchorX"], 0), z = m(n["anchorZ"], 0), key = `${f(x)},${f(z)}`;
    if (!anchors.has(key)) anchors.set(key, { name: `ground${anchors.size}`, x, z });
    return anchors.get(key)!.name;
  };
  // A point whose y (metres) is ground-relative when the node is anchored.
  const at = (n: Record<string, unknown>, x: number, y: number, z: number) => {
    const a = anchorOf(n);
    return `vec3(${f(x)},${a ? `${a}+${f(y)}` : f(y)},${f(z)})`;
  };

  // Distance expression for one layer's node, or null for an op this emitter doesn't know.
  function layerDistance(n: Record<string, unknown>): string | null {
    switch (n["op"]) {
      case "terrain":
        return "p.y - groundY";
      case "water":
        return `p.y - ${f(m(n["levelCm"], 0))}`;
      case "mountain": {
        // Gaussian uplift on top of the ground, with seeded ridge noise. A heightfield is not
        // an exact distance, so it is scaled by 1/sqrt(1 + maxSlope²) to stay a safe bound.
        const r = Math.max(m(n["radiusCm"], 5000), 1), h = m(n["heightCm"], 4000);
        const s = Math.max(num(n["sharpness"], 3), 0.1);
        const maxSlope = 1.2 * h * Math.sqrt(2 * s) / r * Math.exp(-0.5);   // 1.2 for the ridge noise
        // Noise offset from the seed, kept small: float32 can't add a 9-digit seed to a coordinate.
        const noiseOffset = (Math.abs(num(n["seed"], 0)) % 997) * 1.37;
        return `sdUplift(p, groundY, ${v2(m(n["cx"], 0), m(n["cz"], 0))}, ${f(s / (r * r), 8)}, ${f(h)}, ${f(noiseOffset, 2)}, ${f(1 / Math.sqrt(1 + maxSlope * maxSlope), 4)})`;
      }
      case "cave": {
        // Gyroid tunnel sheets, kept below groundY - depth. Scale/thickness are per-cm in the graph.
        const scalePerM = num(n["scale"], 0.00045) * 100;
        return `max(sdGyroid(p, ${f(scalePerM, 6)}, ${f(num(n["thickness"], 0.1) / 100, 5)}, ${f(num(n["bias"], 0.28), 4)}), p.y - (groundY - ${f(m(n["depthBelowSurface"], 400))}))`;
      }
      case "tower": {
        // Height h above base plus the foundation below it: centre at base + (h - F)/2.
        const h = m(n["heightCm"], 100);
        return `sdCylinder(p - ${at(n, m(n["cx"], 0), m(n["baseY"], 0) + (h - FOUNDATION_M) * 0.5, m(n["cz"], 0))}, ${f(m(n["radiusCm"], 100))}, ${f((h + FOUNDATION_M) * 0.5)})`;
      }
      case "wall": {
        const h = m(n["heightCm"], 500);
        return `sdOrientedBox(p, ${at(n, m(n["cx"], 0), m(n["baseY"], 0) + (h - FOUNDATION_M) * 0.5, m(n["cz"], 0))}, ${cs(num(n["angleDeg"], 0))}, ${v3(m(n["lengthCm"], 1000) * 0.5, (h + FOUNDATION_M) * 0.5, m(n["thicknessCm"], 80) * 0.5)})`;
      }
      case "gate": {
        const hw = m(n["widthCm"], 300) * 0.5;
        return `sdArch(p, ${at(n, m(n["cx"], 0), m(n["baseY"], 0), m(n["cz"], 0))}, ${cs(num(n["angleDeg"], 0))}, ${f(hw)}, ${f(Math.max(m(n["heightCm"], 450) - hw, 0))}, ${f(m(n["depthCm"], 180) * 0.5)})`;
      }
      case "void_sphere":
        return `sdSphere(p - ${at(n, m(n["cx"], 0), m(n["cy"], 0), m(n["cz"], 0))}, ${f(m(n["radiusCm"], 100))})`;
      case "monolith_field":
        return `monolithField(p, groundY, ${f(m(n["cellSizeCm"], 6000), 1)}, ${f(m(n["minHeightCm"], 1200), 1)}, ${f(m(n["maxHeightCm"], 3600), 1)}, ${f(m(n["minRadiusCm"], 150), 2)}, ${f(m(n["maxRadiusCm"], 350), 2)}, ${f(num(n["density"], 0.35), 4)}, ${f(num(n["seed"], 0), 1)}, ${f(m(n["centralClearingCm"], 1800), 1)})`;
      case "crystal_field":
        return `crystalField(p, groundY, ${f(m(n["cellSizeCm"], 2500), 1)}, ${f(m(n["spireHeightCm"], 600), 2)}, ${f(m(n["spireRadiusCm"], 50), 2)}, ${f(num(n["density"], 0.4), 4)}, ${f(num(n["seed"], 0), 1)})`;
      default:
        return null;
    }
  }

  function fold(operation: SdfLayerOperation, k: string, mat: number): string {
    const setMat = (cond: string) => (mat === 0 ? "" : `if (${cond}) matId = ${f(mat, 1)}; `);
    switch (operation) {
      case "subtract": return `${setMat("-nd > d")}d = smax(d, -nd, ${k});`;
      case "intersect": return `${setMat("nd > d")}d = smax(d, nd, ${k});`;
      case "replace": return `d = nd;${mat === 0 ? "" : ` matId = ${f(mat, 1)};`}`;
      default: return `${setMat("nd < d")}d = smin(d, nd, ${k});`;
    }
  }

  const ops = new Set(layers.map((l) => l.node.op));
  const layerLines: string[] = [];
  for (const lyr of layers) {
    const n = lyr.node as Record<string, unknown>;
    const nd = layerDistance(n);
    if (nd === null) {
      layerLines.push(`  // ${lyr.name}: op "${String(n["op"])}" has no GLSL emitter; skipped`);
      continue;
    }
    const k = f(Math.max(lyr.blendK / 100, 0.01), 2);
    layerLines.push(`  { float nd = ${nd}; ${fold(lyr.operation, k, num(n["materialId"], 0))} } // ${lyr.name}`);
  }
  const body: string[] = [
    "  float d = 99999.0;",
    "  float matId = 0.0;",
    terrainNode ? `  float groundY = terrainHeight(p.xz, ${terrainArgs});` : "  float groundY = 0.0;",
    // Anchors were collected while emitting the layers; declare them before they are used.
    ...[...anchors.values()].map((a) => `  float ${a.name} = terrainHeight(${v2(a.x, a.z)}, ${terrainArgs});`),
    ...layerLines,
    "  return vec2(d, matId);",
  ];

  return `// PrimordiaOS Sovereign SDF World Graph — seed ${seed}
// Compiled from ${layers.length} SDF layers by RealmParser.compileSdfGraph(). Units: metres.

float smin(float a,float b,float k){float h=clamp(0.5+0.5*(b-a)/k,0.0,1.0);return mix(b,a,h)-k*h*(1.0-h);}
float smax(float a,float b,float k){return -smin(-a,-b,k);}

float hash2g(vec2 p){p=fract(p*vec2(443.897,441.423));p+=dot(p,p.yx+19.19);return fract(p.x*p.y);}
float noise2dg(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.0-2.0*f);return mix(mix(hash2g(i),hash2g(i+vec2(1,0)),f.x),mix(hash2g(i+vec2(0,1)),hash2g(i+vec2(1,1)),f.x),f.y);}
float fbm2dg(vec2 p){float s=0.0,a=0.5;for(int i=0;i<5;i++){s+=a*noise2dg(p);p=p*2.02+11.7;a*=0.5;}return s;}
float terrainHeight(vec2 xz, float relief, float scale) {
  vec2 warp=vec2(fbm2dg(xz*0.00012+3.1),fbm2dg(xz*0.00012+7.7))*scale*0.008;
  vec2 wp=xz+warp;
  float macro=fbm2dg(wp*0.00008);
  float ridge=1.0-abs(fbm2dg(wp*0.000176)*2.0-1.0);
  float radial=clamp(length(xz)/7000.0,0.0,1.0);
  return((macro*macro*1.3+ridge*0.7)-0.45)*scale*0.01*relief*(0.3+0.7*radial);
}
${ops.has("cave") ? `float sdGyroid(vec3 p,float sc,float th,float bi){p*=sc;return 0.6*(abs(dot(sin(p),cos(p.zxy))-bi)/sc)-th;}` : ""}
float sdSphere(vec3 p,float r){return length(p)-r;}
float sdBox(vec3 p,vec3 b){vec3 q=abs(p)-b;return length(max(q,0.0))+min(max(q.x,max(q.y,q.z)),0.0);}
// Solid cylinder along y: radius r, half-height h.
float sdCylinder(vec3 p,float r,float h){vec2 d=abs(vec2(length(p.xz),p.y))-vec2(r,h);return min(max(d.x,d.y),0.0)+length(max(d,0.0));}
// p in the frame of a centre c rotated about y by (cos, sin) = cs.
vec3 toLocalY(vec3 p,vec3 c,vec2 cs){vec3 q=p-c;return vec3(q.x*cs.x+q.z*cs.y,q.y,-q.x*cs.y+q.z*cs.x);}
float sdOrientedBox(vec3 p,vec3 c,vec2 cs,vec3 b){return sdBox(toLocalY(p,c,cs),b);}
// Gate opening: a rectangle rectH tall with a half-round vault on top, hw half-width, hd half-depth,
// standing on base; it reaches 1 m below base so it cuts cleanly through the ground line.
float sdArch(vec3 p,vec3 base,vec2 cs,float hw,float rectH,float hd){
  vec3 q=toLocalY(p,base,cs);
  float rect=sdBox(q-vec3(0.0,(rectH-1.0)*0.5,0.0),vec3(hw,(rectH+1.0)*0.5,hd));
  vec2 w=vec2(length(q.xy-vec2(0.0,rectH))-hw,abs(q.z)-hd);
  return min(rect,min(max(w.x,w.y),0.0)+length(max(w,0.0)));
}
// Mountain: ground + Gaussian bump with ridge noise, scaled by lip to stay a safe distance bound.
float sdUplift(vec3 p,float groundY,vec2 c,float sOverR2,float h,float seed,float lip){
  vec2 q=p.xz-c;
  float bump=h*exp(-sOverR2*dot(q,q))*(0.8+0.4*noise2dg(p.xz*0.02+seed));
  return (p.y-groundY-bump)*lip;
}
// Repeated fields: an empty cell returns a lower bound to the nearest neighbouring object
// (that object's centre is at least cell - max|q| away) instead of a huge number, so the
// ray march can never step through a neighbour. Each object stands on the ground below it
// (groundY) with a 1.5 m foundation.
float monolithField(vec3 p,float groundY,float cell,float minH,float maxH,float minR,float maxR,float den,float seed,float clear){
  vec2 id=floor((p.xz+cell*0.5)/cell);vec2 q=mod(p.xz+cell*0.5,cell)-cell*0.5;
  float far=cell-max(abs(q.x),abs(q.y))-maxR;
  float h=hash2g(id+seed*0.001);
  if(h>den||length(id*cell)<clear)return far;
  float hh=(minH+h*(maxH-minH))*0.5;
  return min(sdCylinder(vec3(q.x,p.y-groundY-hh+1.5,q.y),minR+h*(maxR-minR),hh+1.5),far);
}
float crystalField(vec3 p,float groundY,float cell,float maxH,float maxR,float den,float seed){
  vec2 id=floor((p.xz+cell*0.5)/cell);vec2 q=mod(p.xz+cell*0.5,cell)-cell*0.5;
  float far=cell-max(abs(q.x),abs(q.y))-maxR;
  float h=hash2g(id+seed*0.001);if(h>den)return far;
  float hh=maxH*(0.5+h)*0.5;
  return min(sdCylinder(vec3(q.x,p.y-groundY-hh+1.5,q.y),maxR*(1.0-h*0.6),hh+1.5),far);
}

vec2 evaluateWorld(vec3 p) {
${body.join("\n")}
}
`;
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
