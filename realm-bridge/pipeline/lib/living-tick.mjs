// RealmZero Living Tick v1 — a governed simulation loop for Primordia Studio's
// world-building environment.
//
// Plain mechanism: the world holds state. Kernels watch it. When state
// changes, kernels propose mutations. Jules validates each proposal against
// world laws. Valid mutations commit with an audit record written BEFORE the
// new state becomes visible; invalid ones land as recorded rejections and
// the world does not change. Seed + mutation log replay to the same hash.
//
// This module is the engine-room core: no Unreal, no rendering. The Bolt
// worker (world.* job kinds) drives it; Unreal execution is an adapter that
// receives committed mutations only. A mutation that has not committed here
// must never reach Unreal.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// ---------------------------------------------------------------- utilities

/** Deterministic JSON: object keys sorted recursively. Hashes depend on it. */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export function hashOf(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

const clone = (v) => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------- terrain

/** Deterministic heightfield from the world seed. Same seed, same ground. */
export function terrainHeight(seed, x, z) {
  const s = Math.sin((x * 12.9898 + z * 78.233 + seed * 0.731) * 1.0) * 43758.5453;
  const frac = s - Math.floor(s);
  return Math.round((Math.sin(x * 0.08 + seed) * 2 + Math.cos(z * 0.06 + seed * 0.5) * 1.5 + frac * 0.4) * 1000) / 1000;
}

export const WORLD_BOUNDS = { min: -50, max: 50 };
const EPS = 0.01;

// ---------------------------------------------------------------- genesis

export function genesisWorld(seed = 7) {
  const dragonPos = { x: 10, z: -6 };
  const world = {
    schema: 'primordia.world/1',
    seed,
    tick: 0,
    version: 0,
    environment: {
      timeOfDay: 0.72, // 0..1, 0.72 = storm afternoon
      storm: 0.55, // 0..1
      light: 0.4,
      lanternLit: false,
    },
    entities: {
      lantern: { kind: 'lantern', lit: false, pos: { x: 2, z: 1 } },
      dragon: {
        kind: 'creature',
        state: 'sleeping', // sleeping | waking | awake
        embers: false,
        pos: { ...dragonPos, y: terrainHeight(seed, dragonPos.x, dragonPos.z) },
      },
    },
  };
  world.hash = hashOf({ ...world, hash: undefined });
  return world;
}

/** The light the world laws expect for a given environment. */
export function expectedLight(env) {
  const dayCurve = Math.max(0.05, 1 - Math.abs(env.timeOfDay - 0.5) * 1.6);
  const stormDim = 1 - env.storm * 0.45;
  const lanternGlow = env.lanternLit ? 0.18 : 0;
  return Math.round(Math.min(1, dayCurve * stormDim + lanternGlow) * 1000) / 1000;
}

// ---------------------------------------------------------------- Jules
// NOTE: "Jules" here is Primordia's own validator (PrimordiaCognition's
// law-checker: realm law, faction law, machine envelope, rate limits,
// allow-list — see Resources/Jules/rules.json and bolt.allowlist.json in
// primordia-spellwright). It is not Google Jules, the coding agent Google
// is shutting down on 2026-12-31. This validator is local code; no Google
// service is called anywhere in this module.

export const WORLD_KINDS = new Set([
  'world.light_lantern',
  'world.set_light',
  'world.set_storm',
  'world.wake_entity',
  'world.move_entity',
]);

// ---------------------------------------------------------------- policy registry
// Every refusal names exactly one policy from this registry. The validator
// refuses only through these ids, and tests import the same registry, so a
// refusal reason can never be a free-floating string. Ids are stable; the
// `rule` text is for people.

export const POLICIES = Object.freeze(Object.fromEntries([
  ['P-MALFORMED', 'identity', 'a proposal must be an object'],
  ['P-IDENTITY-MISSING', 'identity', 'a proposal must carry an identity stamp {sigil, stamp}'],
  ['P-IDENTITY-UNKNOWN', 'identity', 'the stamped sigil must be a registered kernel'],
  ['P-IDENTITY-FORGED', 'identity', "the stamp must verify under the named kernel's key and match the proposer"],
  ['P-KERNEL-DEAD', 'identity', 'a dead kernel cannot propose; routing fails closed'],
  ['P-KIND-ALLOWLIST', 'routing', 'the mutation kind must be in the world allow-list'],
  ['P-STALE-VERSION', 'routing', 'expectedVersion must equal the world version'],
  ['P-LANTERN-ALREADY-LIT', 'law', 'the lantern lights once'],
  ['P-LIGHT-CURVE', 'law', 'light must follow the time/storm curve within 0.02'],
  ['P-STORM-RANGE', 'law', 'storm must be a number in 0..1'],
  ['P-NOOP', 'law', 'a mutation must change state'],
  ['P-WAKE-NOT-CREATURE', 'law', 'only a creature can wake'],
  ['P-WAKE-ALREADY', 'law', 'only a sleeping creature can wake'],
  ['P-WAKE-NEEDS-LANTERN', 'law', 'a creature wakes only after the lantern is lit'],
  ['P-WAKE-STORM-LIMIT', 'law', 'a creature cannot wake in a storm of 0.7 or more'],
  ['P-MOVE-NO-ENTITY', 'law', 'the moved entity must exist'],
  ['P-MOVE-NONNUMERIC', 'law', 'a move target needs numeric x, z, y'],
  ['P-MOVE-BOUNDS', 'law', 'a move target must be inside world bounds'],
  ['P-MOVE-OFF-TERRAIN', 'law', 'a move target must sit on the terrain'],
].map(([id, stage, rule]) => [id, Object.freeze({ id, stage, rule })])));

/** Constant names for the registry ids: POLICY.WAKE_NEEDS_LANTERN === 'P-WAKE-NEEDS-LANTERN'. */
export const POLICY = Object.freeze(Object.fromEntries(
  Object.keys(POLICIES).map((id) => [id.slice(2).replace(/-/g, '_'), id]),
));

// ---------------------------------------------------------------- identity
// A proposal's identity stamp is an HMAC-SHA256, under the proposing
// kernel's private key, of the canonical signed fields below. `advice`
// (an advisor's confidence and rationale) is deliberately NOT signed and
// NOT read by the validator: it annotates, it never authorizes.

export const SIGNED_FIELDS = ['proposer', 'kind', 'payload', 'expectedVersion', 'idempotencyKey', 'provenance'];

export function signedBytes(proposal) {
  const core = {};
  for (const f of SIGNED_FIELDS) core[f] = proposal[f] === undefined ? null : proposal[f];
  return canonical(core);
}

/**
 * Jules: validates a proposed mutation. Identity is checked first and
 * completely: a proposal without a verifiable identity is refused before any
 * policy reads its kind or payload. Returns {ok:true, identity} or
 * {ok:false, policyId, reason, identity}; `reason` starts with the policy id.
 * Never mutates anything. Never reads `advice`.
 */
export function julesValidate(world, proposal, kernels) {
  let identity = { sigil: null, stamp: null, verified: false };
  const reject = (policyId, detail) => {
    if (!POLICIES[policyId]) throw new Error(`validator used unregistered policy '${policyId}'`);
    return { ok: false, policyId, reason: `${policyId}: ${detail}`, identity };
  };
  if (!proposal || typeof proposal !== 'object') return reject(POLICY.MALFORMED, 'proposal is not an object');

  // ---- identity, before any policy evaluation
  const stamp = proposal.identity;
  if (!stamp || typeof stamp !== 'object' || typeof stamp.sigil !== 'string' || typeof stamp.stamp !== 'string') {
    return reject(POLICY.IDENTITY_MISSING, 'proposal carries no identity stamp');
  }
  identity = { sigil: stamp.sigil, stamp: stamp.stamp, verified: false };
  const kernel = kernels.get(stamp.sigil);
  if (!kernel) return reject(POLICY.IDENTITY_UNKNOWN, `proposer '${stamp.sigil}' is not a registered kernel`);
  if (proposal.proposer !== stamp.sigil) {
    return reject(POLICY.IDENTITY_FORGED, `stamp names '${stamp.sigil}' but proposer is '${proposal.proposer}'`);
  }
  if (typeof kernel.verify !== 'function' || !kernel.verify(proposal)) {
    return reject(POLICY.IDENTITY_FORGED, `stamp does not verify under '${stamp.sigil}' key`);
  }
  identity = { ...identity, verified: true };
  if (!kernel.alive) return reject(POLICY.KERNEL_DEAD, `kernel '${stamp.sigil}' is dead; routing fail-closed`);

  // ---- policy evaluation
  if (!WORLD_KINDS.has(proposal.kind)) return reject(POLICY.KIND_ALLOWLIST, `kind '${proposal.kind}' is not in the world allow-list`);
  if (proposal.expectedVersion !== world.version) {
    return reject(POLICY.STALE_VERSION, `stale version: proposal expects v${proposal.expectedVersion}, world is v${world.version}`);
  }
  const ok = { ok: true, identity };
  const p = proposal.payload || {};
  switch (proposal.kind) {
    case 'world.light_lantern':
      if (world.environment.lanternLit) return reject(POLICY.LANTERN_ALREADY_LIT, 'lantern is already lit');
      return ok;
    case 'world.set_light': {
      const want = expectedLight(world.environment);
      if (typeof p.light !== 'number' || Math.abs(p.light - want) > 0.02) {
        return reject(POLICY.LIGHT_CURVE, `light ${p.light} violates the time/storm curve (expected ${want})`);
      }
      // Only meaningful mutations change state: a no-op is a recorded rejection.
      if (p.light === world.environment.light) return reject(POLICY.NOOP, 'no-op mutation: light already at that value');
      return ok;
    }
    case 'world.set_storm':
      if (typeof p.storm !== 'number' || p.storm < 0 || p.storm > 1) return reject(POLICY.STORM_RANGE, `storm ${p.storm} is outside 0..1`);
      if (p.storm === world.environment.storm) return reject(POLICY.NOOP, 'no-op mutation: storm already at that value');
      return ok;
    case 'world.wake_entity': {
      const e = world.entities[p.entity];
      if (!e || e.kind !== 'creature') return reject(POLICY.WAKE_NOT_CREATURE, `entity '${p.entity}' is not a creature`);
      if (e.state !== 'sleeping') return reject(POLICY.WAKE_ALREADY, `entity '${p.entity}' is already ${e.state}`);
      if (!world.environment.lanternLit) return reject(POLICY.WAKE_NEEDS_LANTERN, 'world law: a creature wakes only after the lantern is lit');
      if (world.environment.storm >= 0.7) return reject(POLICY.WAKE_STORM_LIMIT, `world law: storm ${world.environment.storm} is too strong to wake (limit 0.7)`);
      return ok;
    }
    case 'world.move_entity': {
      const e = world.entities[p.entity];
      if (!e) return reject(POLICY.MOVE_NO_ENTITY, `entity '${p.entity}' does not exist`);
      const { x, z, y } = p.to || {};
      if ([x, z, y].some((n) => typeof n !== 'number')) return reject(POLICY.MOVE_NONNUMERIC, 'move target needs numeric x, z, y');
      if (x < WORLD_BOUNDS.min || x > WORLD_BOUNDS.max || z < WORLD_BOUNDS.min || z > WORLD_BOUNDS.max) {
        return reject(POLICY.MOVE_BOUNDS, `move target (${x}, ${z}) is outside world bounds`);
      }
      const ground = terrainHeight(world.seed, x, z);
      if (Math.abs(y - ground) > EPS) return reject(POLICY.MOVE_OFF_TERRAIN, `move target y=${y} is off-terrain (ground ${ground})`);
      return ok;
    }
    default:
      return reject(POLICY.KIND_ALLOWLIST, `unhandled kind '${proposal.kind}'`);
  }
}

/** Applies a validated mutation to a cloned world. Pure: input world untouched. */
export function applyMutation(world, proposal) {
  const next = clone(world);
  const p = proposal.payload || {};
  switch (proposal.kind) {
    case 'world.light_lantern':
      next.environment.lanternLit = true;
      next.entities.lantern.lit = true;
      break;
    case 'world.set_light':
      next.environment.light = p.light;
      break;
    case 'world.set_storm':
      next.environment.storm = p.storm;
      break;
    case 'world.wake_entity':
      next.entities[p.entity].state = 'awake';
      next.entities[p.entity].embers = true;
      break;
    case 'world.move_entity':
      next.entities[p.entity].pos = { x: p.to.x, z: p.to.z, y: p.to.y };
      break;
  }
  next.version = world.version + 1;
  next.hash = hashOf({ ...next, hash: undefined });
  return next;
}

// ---------------------------------------------------------------- kernels

/**
 * A daemonized kernel: Domain + Memory + Rules + Continuous Observation.
 * Deterministic rules decide. `advise` is an optional local-model hook that
 * may annotate a proposal but can never commit state by itself.
 */
export class Kernel {
  #key;
  constructor(sigil, domain) {
    this.sigil = sigil;
    this.domain = domain;
    this.alive = true;
    this.memory = {};
    // Optional advisor hook: (world, proposal) => {advisor, confidence, rationale}.
    // Its answer rides on the proposal as `advice`; it is never signed and
    // the validator never reads it.
    this.advise = null;
    // Private signing key. Only this kernel can stamp proposals as itself.
    this.#key = randomBytes(32);
  }
  /** Returns a copy of the proposal carrying this kernel's identity stamp. */
  sign(proposal) {
    const signed = { ...proposal, proposer: this.sigil };
    const stamp = createHmac('sha256', this.#key).update(signedBytes(signed)).digest('hex');
    return { ...signed, identity: { sigil: this.sigil, stamp } };
  }
  /** True when the proposal's stamp verifies under this kernel's key. */
  verify(proposal) {
    const given = proposal?.identity?.stamp;
    if (typeof given !== 'string' || !/^[0-9a-f]{64}$/.test(given)) return false;
    const want = createHmac('sha256', this.#key).update(signedBytes(proposal)).digest();
    return timingSafeEqual(Buffer.from(given, 'hex'), want);
  }
  /** Returns proposals reacting to observed events. Overridden per kernel. */
  observe(_world, _events) {
    return [];
  }
  propose(world, kind, payload) {
    return {
      kind,
      proposer: this.sigil,
      expectedVersion: world.version,
      idempotencyKey: `${this.sigil}:${kind}:${world.version}:${world.tick}`,
      payload,
    };
  }
}

export class EnvironmentKernel extends Kernel {
  constructor() {
    super('kernel.environment', 'environment');
  }
  observe(world, events) {
    const out = [];
    const litNow = events.some((e) => e.path === 'environment.lanternLit' && e.to === true);
    const stormChanged = events.some((e) => e.path === 'environment.storm');
    if (litNow || stormChanged) {
      out.push(this.propose(world, 'world.set_light', { light: expectedLight(world.environment) }));
    }
    return out;
  }
}

export class EntityKernel extends Kernel {
  constructor() {
    super('kernel.entity', 'entity');
  }
  observe(world, events) {
    const out = [];
    const lightSettled = events.some((e) => e.path === 'environment.light');
    const d = world.entities.dragon;
    if (lightSettled && d.state === 'sleeping' && world.environment.lanternLit && world.environment.storm < 0.7) {
      out.push(this.propose(world, 'world.wake_entity', { entity: 'dragon' }));
    }
    return out;
  }
}

// ---------------------------------------------------------------- watcher

/** Diffs two world snapshots into change events kernels can subscribe to. */
export function diffWorld(prev, next) {
  const events = [];
  const walk = (a, b, path) => {
    if (canonical(a) === canonical(b)) return;
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[k], b[k], path ? `${path}.${k}` : k);
      return;
    }
    events.push({ path, from: a, to: b });
  };
  walk(prev.environment, next.environment, 'environment');
  walk(prev.entities, next.entities, 'entities');
  return events;
}

// ---------------------------------------------------------------- runtime

export class LivingTick {
  constructor({ seed = 7, onAudit = null, onVisible = null } = {}) {
    this.world = genesisWorld(seed);
    this.audit = []; // append-only: {seq, tick, outcome, kind, proposer, reason, prevHash, newHash, proposal}
    this.seq = 0;
    this.kernels = new Map();
    this.pendingIntents = []; // owner intents queued for the next tick
    this.onAudit = onAudit; // test hook: fires after audit write, before visibility
    this.onVisible = onVisible; // test hook: fires after the new state is visible
    this.registerKernel(new EnvironmentKernel());
    this.registerKernel(new EntityKernel());
    // The owner is a registered identity too: human intent enters through the
    // same governed path as kernel proposals, never around it.
    this.registerKernel(new Kernel('owner', 'intent'));
  }

  registerKernel(kernel) {
    this.kernels.set(kernel.sigil, kernel);
    return kernel;
  }

  killKernel(sigil) {
    const k = this.kernels.get(sigil);
    if (k) k.alive = false;
  }

  /**
   * Owner intent: queued, becomes a proposal from the owner kernel identity.
   * `provenance` (e.g. {spell, caster} from a Spellwright cast) rides the
   * proposal into the audit record, so the world can prove who caused what.
   */
  intent(kind, payload, provenance = null) {
    this.pendingIntents.push({ kind, payload, provenance });
  }

  /**
   * Stamps a proposal as its named proposer, with that kernel's key, and
   * attaches the kernel's advice when it has an advisor. This is the path
   * kernels and owner intents take inside runTick; callers that hand-build
   * proposals use it too. Unregistered proposers come back unstamped.
   */
  sign(proposal) {
    const kernel = this.kernels.get(proposal?.proposer);
    if (!kernel) return proposal;
    const signed = kernel.sign(proposal);
    if (typeof kernel.advise === 'function') signed.advice = kernel.advise(this.world, signed);
    return signed;
  }

  #record(entry) {
    const rec = { seq: ++this.seq, tick: this.world.tick, ...entry };
    this.audit.push(rec);
    return rec;
  }

  /**
   * Submits one proposal through Jules. Commit order is the whole point:
   * prepare next state -> write audit record -> make state visible.
   * Returns {committed, reason?, events}.
   */
  submit(proposal) {
    const verdict = julesValidate(this.world, proposal, this.kernels);
    if (!verdict.ok) {
      this.#record({
        outcome: 'rejected',
        kind: proposal?.kind ?? 'unknown',
        proposer: proposal?.proposer ?? 'unknown',
        provenance: proposal?.provenance ?? null,
        policyId: verdict.policyId,
        identity: verdict.identity,
        advice: proposal?.advice ?? null,
        reason: verdict.reason,
        prevHash: this.world.hash,
        newHash: this.world.hash,
        proposal: clone(proposal ?? {}),
      });
      return { committed: false, policyId: verdict.policyId, reason: verdict.reason, events: [] };
    }
    const prev = this.world;
    const next = applyMutation(prev, proposal);
    const events = diffWorld(prev, next);
    // Audit BEFORE visibility: the record exists while this.world is still prev.
    const rec = this.#record({
      outcome: 'committed',
      kind: proposal.kind,
      proposer: proposal.proposer,
      provenance: proposal.provenance ?? null,
      policyId: null,
      identity: verdict.identity,
      advice: proposal.advice ?? null,
      reason: '',
      prevHash: prev.hash,
      newHash: next.hash,
      proposal: clone(proposal),
    });
    if (this.onAudit) this.onAudit(rec, this.world);
    this.world = next; // now visible
    if (this.onVisible) this.onVisible(rec, this.world);
    return { committed: true, events };
  }

  /**
   * One tick: owner intents first, then kernels react to the resulting
   * events in deterministic order (environment before entity), repeating
   * until no kernel proposes anything new (bounded).
   * `midTick` is a test hook fired after the first commit of the tick.
   */
  runTick({ midTick = null } = {}) {
    this.world = { ...this.world, tick: this.world.tick + 1 };
    this.world.hash = hashOf({ ...this.world, hash: undefined });
    let events = [];
    let committed = 0;

    const submitAs = (proposal) => {
      const r = this.submit(proposal);
      if (r.committed) {
        committed++;
        if (committed === 1 && midTick) midTick(this);
      }
      return r;
    };

    for (const intent of this.pendingIntents.splice(0)) {
      const r = submitAs(this.sign({
        kind: intent.kind,
        proposer: 'owner',
        expectedVersion: this.world.version,
        idempotencyKey: `owner:${intent.kind}:${this.world.tick}`,
        payload: intent.payload,
        provenance: intent.provenance ?? null,
      }));
      events = events.concat(r.events);
    }

    const order = ['kernel.environment', 'kernel.entity'];
    for (let round = 0; round < 8; round++) {
      let progressed = false;
      for (const sigil of order) {
        const kernel = this.kernels.get(sigil);
        if (!kernel || !kernel.alive) continue;
        const proposals = kernel.observe(this.world, events);
        for (const proposal of proposals) {
          const r = submitAs(this.sign({ ...proposal, expectedVersion: this.world.version }));
          if (r.committed) {
            progressed = true;
            events = events.concat(r.events);
          }
        }
      }
      if (!progressed) break;
    }
    return { tick: this.world.tick, version: this.world.version, hash: this.world.hash, committed };
  }

  /** Committed proposals in order — the replay log. */
  mutationLog() {
    // Stamps and advice are per-runtime; the log keeps only what replays.
    return this.audit.filter((a) => a.outcome === 'committed').map((a) => {
      const { identity: _i, advice: _a, ...rest } = clone(a.proposal);
      return rest;
    });
  }
}

/**
 * Replay: genesis + ordered committed proposals through the same Jules path.
 * Each proposal's expectedVersion is rebased to the replay world's version
 * (versions are positional, not content). Returns the final world.
 */
export function replay(seed, proposals) {
  const rt = new LivingTick({ seed });
  // Tick increments are part of hashed state; replay reproduces the live
  // run's tick count from the highest tick stamped in the proposals' keys
  // is fragile, so replay applies mutations ticklessly and compares the
  // content hash with tick normalized by the caller.
  for (const p of proposals) {
    // Replay is the owner's trusted path: each logged proposal is re-stamped
    // by the replay runtime's kernel of the same sigil, then validated again.
    const { identity: _i, advice: _a, ...rest } = p;
    const r = rt.submit(rt.sign({ ...rest, expectedVersion: rt.world.version }));
    if (!r.committed) throw new Error(`replay rejected a committed mutation: ${p.kind} (${r.reason})`);
  }
  return rt.world;
}

/** Content hash ignoring tick/version bookkeeping — the replay comparison. */
export function contentHash(world) {
  const { environment, entities, seed } = world;
  return hashOf({ seed, environment, entities });
}
