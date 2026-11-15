// Chronicle: an append-only, hash-chained record of what happened, who did it, why, and what it led to.
//
// One pattern, used wherever PrimordiaOS keeps history: MoneyPlugHub's event log (web/server/receipts.mjs)
// is the first consumer; the Atlas simulation's event chain and the Sovereign's chronicle have the same shape.
//
//   const chronicle = createChronicle({ genesis, hash });      // hash(previousHash, text) -> string
//   const made = chronicle.append(log, { type: "part.designed" });
//   chronicle.append(log, { type: "part.approved", actor: "person:ada", approves: made.seq });
//   chronicle.append(log, { type: "part.machined", actor: "agent:cnc", cause: made.seq, why: "ordered" });
//   chronicle.seal(log);            // hash every entry not hashed yet; returns the head
//   chronicle.audit(log);           // { intact, head, length } or { intact: false, brokenAt }
//   story(log, made.seq);           // who made it, why, what caused it, who approved it, what it became
//
// `log` is a plain array of plain objects, so it can live in any store. An entry keeps its own fields
// (type, kind, at, cycle: whatever the domain needs) plus these, all optional except seq:
//   seq       its number in the log, counted from 1. Never reused, so it still names the entry if old ones are trimmed.
//   actor     who did it. Leave it out when it's the log's owner.
//   cause     the seq (or seqs) of the earlier entries this one follows from.
//   approves  the seq (or seqs) of the earlier entries this one vouches for.
//   why       the reason, as text or data.
//   h         the chain hash, written by seal().
// No clock and no hash are built in: a deterministic simulation passes a counter and FNV, a server passes
// Date.now() and SHA-256. Zero dependencies; runs in Node, Workers and browsers.

const list = v => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

/** JSON with sorted keys and no undefined fields, so equal entries give equal text. */
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** The number of the entry at index i. Entries written before seq existed are numbered by position. */
export const seqAt = (log, i) => log[i].seq ?? i + 1;

/** The entry numbered seq, or null. */
export function find(log, seq) {
  const guess = log[seq - 1];
  if (guess && (guess.seq ?? seq) === seq) return guess;
  const i = log.findIndex((e, j) => seqAt(log, j) === seq);
  return i < 0 ? null : log[i];
}

/**
 * @param {object} o
 * @param {string} o.genesis                      the hash before the first entry
 * @param {(prev: string, text: string) => string} o.hash   links an entry's canonical text to the hash before it
 * @param {(entry: object) => string} [o.canonical]         text of an entry (without its hash)
 * @param {string} [o.hashField]                  where the chain hash is kept on an entry (default "h")
 */
export function createChronicle({ genesis, hash, canonical: text = canonical, hashField = "h" }) {
  const link = (prev, entry) => { const { [hashField]: _, ...body } = entry; return hash(prev, text(body)); };

  return {
    /** Adds an entry and returns it as stored, with its seq. cause and approves must name earlier entries. */
    append(log, entry) {
      const seq = log.length ? seqAt(log, log.length - 1) + 1 : 1;
      const stored = { seq };
      for (const [k, v] of Object.entries(entry)) if (v !== undefined && k !== "seq" && k !== hashField) stored[k] = v;
      for (const field of ["cause", "approves"]) {
        const refs = [...new Set(list(entry[field]))].sort((a, b) => a - b);
        for (const ref of refs) if (!Number.isInteger(ref) || ref < 1 || ref >= seq) throw new Error(`chronicle: entry ${seq} has ${field} ${ref}, which isn't an earlier entry`);
        if (!refs.length) delete stored[field];
        else stored[field] = refs.length === 1 ? refs[0] : refs;
      }
      log.push(stored);
      return stored;
    },

    /** Hashes every entry that isn't hashed yet and returns the head. Changing or removing an earlier entry changes every later hash. */
    seal(log) {
      let prev = genesis;
      for (const e of log) {
        if (!e[hashField]) e[hashField] = link(prev, e);
        prev = e[hashField];
      }
      return prev;
    },

    /** Recomputes the whole chain and reports the first broken link, if any. */
    audit(log) {
      let prev = genesis;
      for (let i = 0; i < log.length; i++) {
        const expected = link(prev, log[i]);
        if (log[i][hashField] !== expected) return { intact: false, brokenAt: i };
        prev = expected;
      }
      return { intact: true, head: prev, length: log.length };
    },
  };
}

/** Everything the entry numbered seq follows from, nearest first. */
export function ancestors(log, seq) {
  const seen = new Set(), queue = [seq];
  while (queue.length) for (const c of list(find(log, queue.pop())?.cause)) if (!seen.has(c)) { seen.add(c); queue.push(c); }
  return [...seen].sort((a, b) => b - a).map(s => find(log, s)).filter(Boolean);
}

/** Everything that follows from the entry numbered seq, oldest first. */
export function descendants(log, seq) {
  const line = new Set([seq]), out = [];
  log.forEach((e, i) => {
    const s = seqAt(log, i);
    if (s > seq && list(e.cause).some(c => line.has(c))) { line.add(s); out.push(e); }
  });
  return out;
}

/**
 * The five questions about one entry. `owner` is the actor for entries that don't name one.
 * @returns {{ subject, who, why, causes, approvals, effects } | null}
 *   causes     what it follows from, nearest first
 *   approvals  other entries that vouch for it or for anything it follows from (an entry that approves its
 *              own causes, like a sign-off that completes the work it signs, is not its own approval)
 *   effects    what followed from it
 */
export function story(log, seq, { owner = null } = {}) {
  const subject = find(log, seq);
  if (!subject) return null;
  const number = new Map(log.map((e, i) => [e, seqAt(log, i)]));
  const view = e => ({ ...e, seq: number.get(e), actor: e.actor ?? owner });
  const causes = ancestors(log, seq);
  const line = new Set([seq, ...causes.map(e => number.get(e))]);
  return {
    subject: view(subject),
    who: subject.actor ?? owner,
    why: subject.why ?? null,
    causes: causes.map(view),
    approvals: log.filter(e => e !== subject && list(e.approves).some(a => line.has(a))).map(view),
    effects: descendants(log, seq).map(view),
  };
}
