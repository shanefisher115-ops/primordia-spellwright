// Civilization layer CIV-0 + B0: a governed crowd that builds.
//
// Plain picture: agents propose, Jules checks the constitution, commits
// land in canonical state with an audit record written first, refusals
// come back as memories the agents learn from. The whole run replays
// from seed + proposal log to the same hash. The deliverable workflow
// is the Settlement Run: one command in, a governed settlement plus a
// chronicle report out.
//
// Laws (the constitution, small on purpose):
//  move    adjacent cell only; occupancy cap
//  gather  resource > 0; depletes; yield capped
//  trade   atomic two-party; stores never negative
//  build   blueprint known; materials funded; builder on site; stages
//          in order (support law); site free
//  storm   exposure drains energy; hearth radius shelters
//  life    birth costs energy + home hearth; death recorded with cause
//  no-op / stale proposals reject
import { createHash } from "node:crypto";

export const GRID = 32;
export const OCCUPANCY_CAP = 4;
export const BLUEPRINTS = {
  hearth: { cost: { wood: 3 }, stages: 2, shelterRadius: 3 },
  granary: { cost: { wood: 4, stone: 2 }, stages: 3, storeCapBonus: 40 },
  wall: { cost: { stone: 2 }, stages: 1, blocks: true },
};

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const key = (x, y) => `${x},${y}`;
const hash = (s) => createHash("sha256").update(s).digest("hex");

export function genesis(seed = 1234, agentCount = 64) {
  const rand = rng(seed);
  const cells = {};
  for (let y = 0; y < GRID; y++) for (let x = 0; x < GRID; x++) {
    const r = rand();
    cells[key(x, y)] = {
      resource: r < 0.16 ? "wood" : r < 0.26 ? "food" : r < 0.32 ? "stone" : null,
      amount: 0,
    };
    if (cells[key(x, y)].resource) cells[key(x, y)].amount = 3 + Math.floor(rand() * 5);
  }
  const agents = [];
  for (let i = 0; i < agentCount; i++) {
    agents.push({
      sigil: `agent-${String(i).padStart(3, "0")}`,
      x: Math.floor(rand() * GRID), y: Math.floor(rand() * GRID),
      energy: 100, stores: { food: 1, wood: 0, stone: 0 },
      alive: true, refusals: {}, cooldown: {}, bornTick: 0,
    });
  }
  return {
    seed, tick: 0, version: 0, cells, agents,
    structures: [], storm: 0, audit: [], chronicle: [],
    stats: { commits: 0, rejections: 0, trades: 0, deaths: 0, births: 0, refusalsByRule: {}, refusalsPerWindow: [] },
  };
}

function stormAt(tick) {
  const phase = tick % 300;
  return phase >= 200 && phase < 260 ? 0.9 : phase >= 180 && phase < 200 ? 0.5 : 0.1;
}
function occupancy(world, x, y) {
  return world.agents.filter((a) => a.alive && a.x === x && a.y === y).length;
}
function structureAt(world, x, y) {
  return world.structures.find((s) => s.x === x && s.y === y);
}
function sheltered(world, a) {
  return world.structures.some((s) => s.kind === "hearth" && s.stage >= BLUEPRINTS.hearth.stages &&
    Math.abs(s.x - a.x) + Math.abs(s.y - a.y) <= BLUEPRINTS.hearth.shelterRadius);
}
function storeCap(world, a) {
  const granaries = world.structures.filter((s) => s.kind === "granary" && s.stage >= 3 &&
    Math.abs(s.x - a.x) + Math.abs(s.y - a.y) <= 5).length;
  return 20 + granaries * BLUEPRINTS.granary.storeCapBonus;
}

function audit(world, kind, proposer, outcome, reason, detail) {
  const prev = world.audit.length ? world.audit[world.audit.length - 1].chain : "genesis";
  const rec = { seq: world.audit.length + 1, tick: world.tick, kind, proposer, outcome, reason, detail: detail || null, prev };
  rec.chain = hash(JSON.stringify({ ...rec, chain: undefined }));
  world.audit.push(rec);
  return rec;
}
function chronicle(world, text) {
  world.chronicle.push({ tick: world.tick, text });
}
function reject(world, agent, kind, rule, reason) {
  world.stats.rejections++;
  world.stats.refusalsByRule[rule] = (world.stats.refusalsByRule[rule] || 0) + 1;
  if (agent) {
    agent.refusals[rule] = (agent.refusals[rule] || 0) + 1;
    if (world.learning !== false) agent.cooldown[rule] = world.tick + (rule === "move" ? 8 : 40); // learn: avoid the refused move a while
  }
  audit(world, kind, agent ? agent.sigil : "kernel", "rejected", `${rule}: ${reason}`);
  return { committed: false, rule, reason };
}
function commit(world, agent, kind, detail) {
  world.version++;
  world.stats.commits++;
  audit(world, kind, agent ? agent.sigil : "kernel", "committed", null, detail);
  return { committed: true };
}

// Jules: validate one proposal against canonical state. Returns outcome.
export function julesApply(world, p) {
  const agent = world.agents.find((a) => a.sigil === p.sigil);
  if (!agent || !agent.alive) return reject(world, null, p.kind, "identity", "proposer unknown or dead");
  if (p.kind === "civ.move") {
    const { x, y } = p.to;
    if (Math.abs(x - agent.x) + Math.abs(y - agent.y) !== 1) return reject(world, agent, p.kind, "move", "not adjacent");
    if (x < 0 || y < 0 || x >= GRID || y >= GRID) return reject(world, agent, p.kind, "move", "off world");
    const st = structureAt(world, x, y);
    if (st && BLUEPRINTS[st.kind].blocks && st.stage >= 1) return reject(world, agent, p.kind, "move", "wall blocks the cell");
    if (occupancy(world, x, y) >= OCCUPANCY_CAP) return reject(world, agent, p.kind, "move", "cell full");
    agent.x = x; agent.y = y;
    return commit(world, agent, p.kind, { to: [x, y] });
  }
  if (p.kind === "civ.gather") {
    const cell = world.cells[key(agent.x, agent.y)];
    if (!cell.resource || cell.amount <= 0) return reject(world, agent, p.kind, "gather", "nothing here to gather");
    const total = agent.stores.food + agent.stores.wood + agent.stores.stone;
    if (total >= storeCap(world, agent)) return reject(world, agent, p.kind, "gather", "stores full");
    const yieldAmt = Math.min(2, cell.amount);
    cell.amount -= yieldAmt;
    agent.stores[cell.resource] += yieldAmt;
    if (cell.resource === "food") agent.energy = Math.min(120, agent.energy + 10 * yieldAmt);
    return commit(world, agent, p.kind, { resource: cell.resource, yieldAmt });
  }
  if (p.kind === "civ.build") {
    const bp = BLUEPRINTS[p.blueprint];
    if (!bp) return reject(world, agent, p.kind, "build", "unknown blueprint");
    let st = structureAt(world, agent.x, agent.y);
    if (st && st.kind !== p.blueprint) return reject(world, agent, p.kind, "build", "site occupied by another structure");
    if (st && st.stage >= bp.stages) return reject(world, agent, p.kind, "build", "already complete (no-op)");
    if (!st) {
      for (const [res, amt] of Object.entries(bp.cost)) {
        if (agent.stores[res] < amt) return reject(world, agent, p.kind, "build", `materials short: needs ${amt} ${res}`);
      }
      for (const [res, amt] of Object.entries(bp.cost)) agent.stores[res] -= amt;
      st = { kind: p.blueprint, x: agent.x, y: agent.y, stage: 0, integrity: 100, builders: [agent.sigil], bornTick: world.tick };
      world.structures.push(st);
    }
    st.stage++;
    if (!st.builders.includes(agent.sigil)) st.builders.push(agent.sigil);
    const done = st.stage >= bp.stages;
    if (done) chronicle(world, `${agent.sigil} completed a ${p.blueprint} at ${st.x},${st.y}`);
    return commit(world, agent, p.kind, { blueprint: p.blueprint, stage: st.stage, complete: done });
  }
  if (p.kind === "civ.tend") {
    const st = structureAt(world, agent.x, agent.y);
    if (!st) return reject(world, agent, p.kind, "tend", "no structure here to tend");
    if (st.integrity >= 100) return reject(world, agent, p.kind, "tend", "structure sound (no-op)");
    st.integrity = Math.min(100, st.integrity + 5);
    return commit(world, agent, p.kind, { blueprint: st.kind, integrity: st.integrity });
  }
  if (p.kind === "civ.rest") {
    if (agent.energy >= 118) return reject(world, agent, p.kind, "rest", "already rested (no-op)");
    agent.energy = Math.min(120, agent.energy + 3);
    return commit(world, agent, p.kind, { energy: agent.energy });
  }
  if (p.kind === "civ.eat") {
    if (agent.stores.food < 1) return reject(world, agent, p.kind, "eat", "no food in stores");
    if (agent.energy >= 115) return reject(world, agent, p.kind, "eat", "already fed (no-op)");
    agent.stores.food -= 1;
    agent.energy = Math.min(120, agent.energy + 25);
    return commit(world, agent, p.kind, { energy: agent.energy });
  }
  if (p.kind === "civ.repair") {
    const st = structureAt(world, agent.x, agent.y);
    if (!st) return reject(world, agent, p.kind, "repair", "no structure here");
    if (st.integrity >= 100) return reject(world, agent, p.kind, "repair", "nothing to repair (no-op)");
    if (agent.stores.wood < 1) return reject(world, agent, p.kind, "repair", "needs 1 wood");
    agent.stores.wood -= 1;
    st.integrity = Math.min(100, st.integrity + 40);
    return commit(world, agent, p.kind, { blueprint: st.kind, integrity: st.integrity });
  }
  return reject(world, agent, p.kind, "routing", "unknown proposal kind");
}

// Atomic trade: both halves must be present in the same batch.
export function applyTrades(world, proposals) {
  const offers = proposals.filter((p) => p.kind === "civ.trade_offer");
  const accepts = proposals.filter((p) => p.kind === "civ.trade_accept");
  const used = new Set();
  for (const offer of offers) {
    const accept = accepts.find((a) => !used.has(a) && a.counterparty === offer.sigil && a.give === offer.want && a.want === offer.give);
    const seller = world.agents.find((a) => a.sigil === offer.sigil);
    if (!accept) { reject(world, seller, "civ.trade", "trade", "no matching counterparty: trade is atomic"); continue; }
    used.add(accept);
    const buyer = world.agents.find((a) => a.sigil === accept.sigil);
    if (!seller?.alive || !buyer?.alive) { reject(world, seller, "civ.trade", "trade", "party unavailable"); continue; }
    if (seller.stores[offer.give] < 1 || buyer.stores[accept.give] < 1) { reject(world, seller, "civ.trade", "trade", "stores would go negative"); continue; }
    seller.stores[offer.give]--; buyer.stores[offer.give]++;
    buyer.stores[accept.give]--; seller.stores[accept.give]++;
    if (offer.give === "food") buyer.energy = Math.min(120, buyer.energy + 15);
    if (accept.give === "food") seller.energy = Math.min(120, seller.energy + 15);
    world.stats.trades++;
    commit(world, seller, "civ.trade", { with: buyer.sigil, give: offer.give, want: offer.want });
  }
  for (const accept of accepts) if (!used.has(accept)) {
    const buyer = world.agents.find((a) => a.sigil === accept.sigil);
    reject(world, buyer, "civ.trade", "trade", "no matching offer: trade is atomic");
  }
}

// Agent policy: needs-driven, learns from refusal memories via cooldowns.
function nearestResource(world, a, resource) {
  if (!world.resourceIndex) {
    world.resourceIndex = { food: [], wood: [], stone: [] };
    for (let y = 0; y < GRID; y++) for (let x = 0; x < GRID; x++) {
      const c = world.cells[key(x, y)];
      if (c.resource) world.resourceIndex[c.resource].push({ x, y });
    }
  }
  let best = null, bestD = Infinity;
  for (const pos of world.resourceIndex[resource]) {
    if (world.cells[key(pos.x, pos.y)].amount <= 0) continue;
    const d = Math.abs(pos.x - a.x) + Math.abs(pos.y - a.y);
    if (d < bestD) { bestD = d; best = pos; }
  }
  return best;
}
function stepToward(world, a, t) {
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  let best = null, bestScore = Infinity;
  for (const [dx, dy] of dirs) {
    const nx = a.x + dx, ny = a.y + dy;
    if (nx < 0 || ny < 0 || nx >= GRID || ny >= GRID) continue;
    if (occupancy(world, nx, ny) >= OCCUPANCY_CAP) continue;
    const score = Math.abs(t.x - nx) + Math.abs(t.y - ny);
    if (score < bestScore) { bestScore = score; best = { x: nx, y: ny }; }
  }
  return best || { x: a.x + Math.sign(t.x - a.x), y: a.y };
}
function onCooldown(world, a, rule) { return (a.cooldown[rule] || 0) > world.tick; }

export function decide(world, a) {
  const cell = world.cells[key(a.x, a.y)];
  const hungry = a.energy < 45;
  const stHere = structureAt(world, a.x, a.y);
  if (hungry && a.stores.food >= 1 && !onCooldown(world, a, "eat"))
    return { sigil: a.sigil, kind: "civ.eat" };
  // finish/repair what stands here
  if (stHere && stHere.stage < BLUEPRINTS[stHere.kind].stages && !onCooldown(world, a, "build"))
    return { sigil: a.sigil, kind: "civ.build", blueprint: stHere.kind };
  if (stHere && stHere.integrity < 60 && a.stores.wood >= 1 && !onCooldown(world, a, "repair"))
    return { sigil: a.sigil, kind: "civ.repair" };
  // build a hearth where none shelters us
  if (!sheltered(world, a) && a.stores.wood >= 3 && !stHere && !onCooldown(world, a, "build"))
    return { sigil: a.sigil, kind: "civ.build", blueprint: "hearth" };
  // build a granary near a hearth once fed, where none stands nearby
  const granaryNear = world.structures.some((s) => s.kind === "granary" && Math.abs(s.x - a.x) + Math.abs(s.y - a.y) <= 6);
  if (sheltered(world, a) && !hungry && !granaryNear && a.stores.wood >= 4 && a.stores.stone >= 2 && !stHere && !onCooldown(world, a, "build"))
    return { sigil: a.sigil, kind: "civ.build", blueprint: "granary" };
  // trade: wood surplus, wants a food buffer
  if (a.energy < 85 && a.stores.wood >= 5 && a.stores.food < 3 && !onCooldown(world, a, "trade"))
    return { sigil: a.sigil, kind: "civ.trade_offer", give: "wood", want: "food" };
  // gather what we stand on if useful
  if (cell.resource && cell.amount > 0 && !onCooldown(world, a, "gather")) {
    if (cell.resource === "food" && a.stores.food < 4) return { sigil: a.sigil, kind: "civ.gather" };
    if (cell.resource === "wood" && a.stores.wood < 8) return { sigil: a.sigil, kind: "civ.gather" };
    if (cell.resource === "stone" && a.stores.stone < 5) return { sigil: a.sigil, kind: "civ.gather" };
  }
  // seek what we need
  const need = hungry ? "food" : a.stores.wood < 3 ? "wood" : a.stores.stone < 2 ? "stone" : "food";
  const target = nearestResource(world, a, need);
  if (target && (target.x !== a.x || target.y !== a.y) && !onCooldown(world, a, "move"))
    return { sigil: a.sigil, kind: "civ.move", to: stepToward(world, a, target) };
  if (target && !onCooldown(world, a, "gather")) return { sigil: a.sigil, kind: "civ.gather" };
  if (stHere && stHere.integrity < 100 && !onCooldown(world, a, "tend")) return { sigil: a.sigil, kind: "civ.tend" };
  if (a.energy < 110 && !onCooldown(world, a, "rest")) return { sigil: a.sigil, kind: "civ.rest" };
  // wander deterministically toward the nearest resource of any kind
  for (const res of ["food", "wood", "stone"]) {
    const t = nearestResource(world, a, res);
    if (t && (t.x !== a.x || t.y !== a.y) && !onCooldown(world, a, "move"))
      return { sigil: a.sigil, kind: "civ.move", to: stepToward(world, a, t) };
  }
  // patrol: rotate through adjacent cells by tick, respecting move cooldown
  if (!onCooldown(world, a, "move")) {
    const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
    const idx = Number(a.sigil.slice(-3)) || 0;
    const [dx, dy] = dirs[(world.tick + idx) % 4];
    const nx = Math.max(0, Math.min(GRID - 1, a.x + dx));
    const ny = Math.max(0, Math.min(GRID - 1, a.y + dy));
    if (nx !== a.x || ny !== a.y) return { sigil: a.sigil, kind: "civ.move", to: { x: nx, y: ny } };
  }
  if (stHere && !onCooldown(world, a, "tend")) return { sigil: a.sigil, kind: "civ.tend" };
  if (cell.resource && cell.amount > 0 && !onCooldown(world, a, "gather")) return { sigil: a.sigil, kind: "civ.gather" };
  const roam = nearestResource(world, a, "food") || nearestResource(world, a, "wood");
  if (roam && (roam.x !== a.x || roam.y !== a.y)) return { sigil: a.sigil, kind: "civ.move", to: stepToward(world, a, roam) };
  if (a.energy < 110) return { sigil: a.sigil, kind: "civ.rest" };
  return { sigil: a.sigil, kind: "civ.move", to: stepToward(world, a, { x: GRID - 1 - a.x, y: GRID - 1 - a.y }) };
}

// Environment + Life kernels: storm, energy, death, birth. Governed too.
function kernels(world) {
  world.storm = stormAt(world.tick);
  // Environment kernel: resources regrow; a living world renews itself.
  if (world.tick % 40 === 0) {
    for (const c of Object.values(world.cells)) if (c.resource && c.amount < 6) c.amount += 1;
  }
  for (const a of world.agents) {
    if (!a.alive) continue;
    if (world.tick % 4 === 0) a.energy -= 1;
    if (world.storm >= 0.9 && !sheltered(world, a)) a.energy -= 2;
    if (a.energy <= 0) {
      a.alive = false;
      world.stats.deaths++;
      const cause = world.storm >= 0.9 && !sheltered(world, a) ? "storm exposure" : "starvation";
      audit(world, "civ.death", "kernel.life", "committed", null, { sigil: a.sigil, cause });
      chronicle(world, `${a.sigil} died of ${cause} at tick ${world.tick}`);
    }
  }
  if (world.storm >= 0.9) {
    for (const s of world.structures) {
      s.integrity -= 1;
      if (s.integrity <= 0 && s.stage > 0) {
        s.stage = 0;
        audit(world, "civ.ruin", "kernel.environment", "committed", null, { blueprint: s.kind, at: [s.x, s.y] });
        chronicle(world, `storm ruined the ${s.kind} at ${s.x},${s.y}`);
      }
    }
  }
  // births: sheltered, fed, stores surplus -> new sigil
  for (const a of [...world.agents]) {
    if (a.alive && a.energy > 90 && sheltered(world, a) && world.agents.filter((x) => x.alive).length < 160) {
      a.energy -= 40;
      const child = {
        sigil: `agent-${String(world.agents.length).padStart(3, "0")}`,
        x: a.x, y: a.y, energy: 60, stores: { food: 1, wood: 0, stone: 0 },
        alive: true, refusals: {}, cooldown: {}, bornTick: world.tick,
      };
      world.agents.push(child);
      world.stats.births++;
      audit(world, "civ.birth", "kernel.life", "committed", null, { sigil: child.sigil, parent: a.sigil });
    }
  }
}

export function stateHash(world) {
  const canon = {
    tick: world.tick, version: world.version,
    agents: world.agents.map((a) => [a.sigil, a.x, a.y, a.energy, a.stores.food, a.stores.wood, a.stores.stone, a.alive]),
    structures: world.structures.map((s) => [s.kind, s.x, s.y, s.stage, s.integrity]),
    cells: Object.entries(world.cells).filter(([, c]) => c.amount > 0).map(([k, c]) => [k, c.amount]),
  };
  return hash(JSON.stringify(canon));
}

export function runCivilization({ seed = 1234, agents = 64, ticks = 1000, learning = true, onTick = null } = {}) {
  const world = genesis(seed, agents);
  world.learning = learning;
  const proposalLog = [];
  let windowRejections = 0, windowCommits = 0;
  for (let t = 0; t < ticks; t++) {
    world.tick = t;
    const proposals = world.agents.filter((a) => a.alive).map((a) => decide(world, a));
    // trade accepts: fed agents holding food accept wood offers
    const offers = proposals.filter((p) => p.kind === "civ.trade_offer");
    for (const offer of offers) {
      const acceptor = world.agents.find((a) => a.alive && a.sigil !== offer.sigil && a.stores.food >= 2 && a.stores.wood < 3 && a.energy > 60 &&
        !proposals.some((p) => p.sigil === a.sigil && p.kind === "civ.trade_accept"));
      if (acceptor) proposals.push({ sigil: acceptor.sigil, kind: "civ.trade_accept", counterparty: offer.sigil, give: "food", want: "wood" });
    }
    proposals.sort((x, y) => x.sigil < y.sigil ? -1 : 1); // deterministic order
    proposalLog.push({ tick: t, proposals: proposals.map((p) => ({ ...p })) });
    const beforeR = world.stats.rejections, beforeC = world.stats.commits;
    applyTrades(world, proposals);
    for (const p of proposals) if (p.kind !== "civ.trade_offer" && p.kind !== "civ.trade_accept") julesApply(world, p);
    kernels(world);
    windowRejections += world.stats.rejections - beforeR;
    windowCommits += world.stats.commits - beforeC;
    if ((t + 1) % 100 === 0) {
      const total = Math.max(1, windowRejections + windowCommits);
      world.stats.refusalsPerWindow.push(Math.round((windowRejections / total) * 1000) / 10);
      windowRejections = 0; windowCommits = 0;
    }
    // Observational hook: snapshot at end of tick t. Purely additive —
    // does not alter simulation state, order, or semantics. The callback
    // receives a live (read-only) world reference; it must not mutate.
    if (onTick) onTick({ tick: t, world });
  }
  return { world, proposalLog, hash: stateHash(world) };
}

export function replayCivilization({ seed = 1234, agents = 64, proposalLog }) {
  const world = genesis(seed, agents);
  for (const entry of proposalLog) {
    world.tick = entry.tick;
    const proposals = entry.proposals;
    applyTrades(world, proposals);
    for (const p of proposals) if (p.kind !== "civ.trade_offer" && p.kind !== "civ.trade_accept") julesApply(world, p);
    kernels(world);
  }
  return { world, hash: stateHash(world) };
}

export function settlementReport(run) {
  const { world } = run;
  const alive = world.agents.filter((a) => a.alive);
  const complete = world.structures.filter((s) => s.stage >= BLUEPRINTS[s.kind].stages);
  return {
    seed: world.seed, ticks: world.tick + 1,
    population: { alive: alive.length, births: world.stats.births, deaths: world.stats.deaths },
    structures: { total: world.structures.length, complete: complete.length,
      byKind: complete.reduce((m, s) => ((m[s.kind] = (m[s.kind] || 0) + 1), m), {}) },
    economy: { trades: world.stats.trades },
    law: { commits: world.stats.commits, rejections: world.stats.rejections,
      refusalsByRule: world.stats.refusalsByRule, refusalsPer100Ticks: world.stats.refusalsPerWindow },
    chronicle: world.chronicle.slice(0, 40),
    auditRecords: world.audit.length,
    finalHash: run.hash,
  };
}
