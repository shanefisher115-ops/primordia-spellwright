// Bolt worker adapter for Living Tick v1 — port target:
// realm-bridge/pipeline/bolt/workers.mjs (register beside spellWorker in
// bolt/server.mjs, add "world.*" to the Jules bolt.allowlist.json).
//
// Job kinds:
//   world.intent  {kind, payload}   owner intent -> run one tick
//   world.tick    {}                run one tick (kernels react to state)
//   world.state   {}                read current world + hash
//   world.replay  {}                replay seed+log, compare hashes
//
// Committed mutations broadcast as world.mutation events. Unreal consumes
// committed mutations only — nothing unvalidated ever reaches the listener.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LivingTick, replay, contentHash } from '../lib/living-tick.mjs';

export function worldWorker({ dataDir, broadcast = () => {}, seed = 7 }) {
  const stateFile = join(dataDir, 'world.json');
  const auditFile = join(dataDir, 'world-audit.jsonl');
  const rt = new LivingTick({
    seed,
    onVisible: (rec, world) => {
      mkdirSync(dataDir, { recursive: true });
      appendFileSync(auditFile, JSON.stringify(rec) + '\n');
      const tmp = `${stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(world, null, 1));
      renameSync(tmp, stateFile);
      broadcast({ type: 'world.mutation', mutation: rec.proposal, hash: world.hash, tick: world.tick }, 'world');
    },
  });
  if (existsSync(stateFile)) {
    try {
      const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (saved && saved.schema === 'primordia.world/1') rt.world = saved;
    } catch {
      // A corrupt state file must not silently reset the world; start from
      // genesis only when there is nothing readable, and say so in the log.
      broadcast({ type: 'world.warning', message: 'world.json unreadable; starting from genesis' }, 'world');
    }
  }

  return {
    name: 'world',
    kinds: ['world.intent', 'world.tick', 'world.state', 'world.replay'],
    concurrency: 1, // one world, one tick at a time
    async run(job, ctx) {
      const p = job.payload || {};
      // Two payload shapes reach this worker:
      //  - API shape:  {kind, payload:{...}, provenance:{spell, caster}}
      //  - Spell-step shape (Spellwright executor flattens step args to
      //    strings): {kind, entity, light, storm, x, y, z, spell, caster}
      const provenance = p.provenance
        || (p.spell || p.caster ? { spell: p.spell || null, caster: p.caster || null } : null);
      const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
      const flatPayload = () => {
        if (p.payload && typeof p.payload === 'object') return p.payload;
        const out = {};
        if (p.entity) out.entity = p.entity;
        if (num(p.light) !== undefined) out.light = num(p.light);
        if (num(p.storm) !== undefined) out.storm = num(p.storm);
        if (num(p.x) !== undefined || num(p.y) !== undefined || num(p.z) !== undefined) {
          out.to = { x: num(p.x) ?? 0, y: num(p.y) ?? 0, z: num(p.z) ?? 0 };
        }
        return out;
      };
      const summary = (r) => {
        const tail = rt.audit.slice(-6);
        const rejection = [...tail].reverse().find((a) => a.outcome === 'rejected');
        return {
          tick: r.tick, version: r.version, hash: r.hash, committed: r.committed,
          dragon: rt.world.entities?.dragon?.state ?? 'unknown',
          rejection: rejection ? rejection.reason : '',
          world: rt.world,
        };
      };
      switch (job.kind) {
        case 'world.intent': {
          if (typeof p.kind !== 'string') throw new Error('payload.kind is missing (e.g. world.light_lantern)');
          rt.intent(p.kind, flatPayload(), provenance);
          const r = rt.runTick();
          const s = summary(r);
          ctx.log(`tick ${r.tick}: ${r.committed} committed, hash ${r.hash.slice(0, 12)}${s.rejection ? `; refused: ${s.rejection}` : ''}`);
          return s;
        }
        case 'world.tick': {
          const ticks = Math.max(1, Math.min(64, Math.trunc(num(p.ticks) ?? 1) || 1));
          let r = null;
          let committed = 0;
          for (let i = 0; i < ticks; i++) { r = rt.runTick(); committed += r.committed; }
          return summary({ ...r, committed });
        }
        case 'world.state':
          return { hash: rt.world.hash, tick: rt.world.tick, version: rt.world.version, dragon: rt.world.entities?.dragon?.state ?? 'unknown', world: rt.world };
        case 'world.replay': {
          const replayed = replay(rt.world.seed, rt.mutationLog());
          const live = contentHash(rt.world);
          const again = contentHash(replayed);
          return { liveHash: live, replayHash: again, match: live === again, mutations: rt.mutationLog().length, hash: rt.world.hash, tick: rt.world.tick };
        }
        default:
          throw new Error(`world worker does not handle ${job.kind}`);
      }
    },
  };
}
