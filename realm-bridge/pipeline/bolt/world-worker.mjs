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
      switch (job.kind) {
        case 'world.intent': {
          if (typeof p.kind !== 'string') throw new Error('payload.kind is missing (e.g. world.light_lantern)');
          rt.intent(p.kind, p.payload || {});
          const r = rt.runTick();
          ctx.log(`tick ${r.tick}: ${r.committed} committed, hash ${r.hash.slice(0, 12)}`);
          return { tick: r.tick, version: r.version, hash: r.hash, committed: r.committed, world: rt.world };
        }
        case 'world.tick': {
          const r = rt.runTick();
          return { tick: r.tick, version: r.version, hash: r.hash, committed: r.committed, world: rt.world };
        }
        case 'world.state':
          return { hash: rt.world.hash, tick: rt.world.tick, version: rt.world.version, world: rt.world };
        case 'world.replay': {
          const replayed = replay(rt.world.seed, rt.mutationLog());
          const live = contentHash(rt.world);
          const again = contentHash(replayed);
          return { liveHash: live, replayHash: again, match: live === again, mutations: rt.mutationLog().length };
        }
        default:
          throw new Error(`world worker does not handle ${job.kind}`);
      }
    },
  };
}
