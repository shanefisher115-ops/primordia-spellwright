// MPH Condition DSL interpreter (content/docs/achievements.md#condition-dsl).
// Side-effect free, no eval. Missing paths are null; ordering comparisons with null are false.

const STEP_BUDGET = 10000;

function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1]))) {
      let j = i; while (j < src.length && /[0-9.]/.test(src[j])) j++;
      out.push({ t: "num", v: Number(src.slice(i, j)) }); i = j; continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1; while (j < src.length && src[j] !== c) j++;
      out.push({ t: "str", v: src.slice(i + 1, j) }); i = j + 1; continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i; while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const w = src.slice(i, j);
      if (w === "true" || w === "false") out.push({ t: "lit", v: w === "true" });
      else if (w === "null") out.push({ t: "lit", v: null });
      else out.push({ t: "id", v: w });
      i = j; continue;
    }
    const two = src.slice(i, i + 2);
    if (["&&", "||", "==", "!=", ">=", "<=", "=>"].includes(two)) { out.push({ t: "op", v: two }); i += 2; continue; }
    if ("<>!+-(){},:.".includes(c)) { out.push({ t: "op", v: c }); i++; continue; }
    throw new Error(`Unexpected character '${c}' at ${i}`);
  }
  return out;
}

function parse(src) {
  const toks = tokenize(src);
  let p = 0;
  const peek = (o = 0) => toks[p + o];
  const isOp = (v, o = 0) => peek(o)?.t === "op" && peek(o).v === v;
  const expect = v => { if (!isOp(v)) throw new Error(`Expected '${v}'`); p++; };

  const expr = () => {
    if (peek()?.t === "id" && isOp("=>", 1)) {
      const param = toks[p].v; p += 2;
      return { k: "lambda", param, body: expr() };
    }
    return or();
  };
  const or = () => { let l = and(); while (isOp("||")) { p++; l = { k: "or", l, r: and() }; } return l; };
  const and = () => { let l = cmp(); while (isOp("&&")) { p++; l = { k: "and", l, r: cmp() }; } return l; };
  const cmp = () => {
    const l = sum();
    for (const op of ["==", "!=", ">=", "<=", ">", "<"]) if (isOp(op)) { p++; return { k: "cmp", op, l, r: sum() }; }
    return l;
  };
  const sum = () => {
    let l = unary();
    while (isOp("+") || isOp("-")) { const op = toks[p++].v; l = { k: "arith", op, l, r: unary() }; }
    return l;
  };
  const unary = () => {
    if (isOp("!")) { p++; return { k: "not", e: unary() }; }
    if (isOp("-")) { p++; return { k: "neg", e: unary() }; }
    return postfix(primary());
  };
  const primary = () => {
    const t = peek();
    if (!t) throw new Error("Unexpected end");
    if (t.t === "num" || t.t === "str" || t.t === "lit") { p++; return { k: "lit", v: t.v }; }
    if (t.t === "id") { p++; return { k: "id", name: t.v }; }
    if (isOp("(")) { p++; const e = expr(); expect(")"); return e; }
    if (isOp("{")) {
      p++; const fields = [];
      while (!isOp("}")) {
        const key = toks[p++].v; expect(":"); fields.push([key, expr()]);
        if (isOp(",")) p++;
      }
      p++; return { k: "obj", fields };
    }
    throw new Error(`Unexpected token ${t.v}`);
  };
  const postfix = node => {
    for (;;) {
      if (isOp(".")) { p++; node = { k: "member", obj: node, name: toks[p++].v }; continue; }
      if (isOp("(")) {
        p++; const args = [];
        while (!isOp(")")) { args.push(expr()); if (isOp(",")) p++; }
        p++; node = { k: "call", callee: node, args }; continue;
      }
      return node;
    }
  };

  const ast = expr();
  if (p !== toks.length) throw new Error(`Unexpected trailing token '${toks[p].v}'`);
  return ast;
}

const cache = new Map();

export function compile(src) {
  if (!cache.has(src)) cache.set(src, parse(src));
  return cache.get(src);
}

// Static path of a node rooted in the context (not a lambda parameter), e.g. "stats.streak.longest".
function pathOf(n, scope) {
  if (n.k === "id") return n.name in scope ? null : n.name;
  if (n.k === "member") { const p = pathOf(n.obj, scope); return p && `${p}.${n.name}`; }
  return null;
}
const isScalar = v => v === null || ["number", "string", "boolean"].includes(typeof v);

// `trace` (optional object) collects the scalar context values the condition read, keyed by path.
// Receipts record them as bindings so anyone can see why an achievement unlocked.
export function evaluate(src, context, trace) {
  let steps = 0;
  const record = (n, scope, v, suffix = "") => {
    if (!trace || !isScalar(v)) return;
    const p = pathOf(n, scope);
    if (p) trace[p + suffix] = v;
  };
  const ev = (n, scope) => {
    if (++steps > STEP_BUDGET) throw new Error("Step budget exceeded");
    switch (n.k) {
      case "lit": return n.v;
      case "id": return n.name in scope ? scope[n.name] : (context[n.name] ?? null);
      case "member": {
        const o = ev(n.obj, scope);
        if (o == null) return null;
        const v = o[n.name];
        if (typeof v === "function") return v.bind(o);
        record(n, scope, v ?? null);
        return v ?? null;
      }
      case "call": {
        const f = ev(n.callee, scope);
        if (typeof f !== "function") return null;
        const args = n.args.map(a => ev(a, scope));
        const out = f(...args) ?? null;
        record(n.callee, scope, out, `(${args.filter(isScalar).map(a => JSON.stringify(a)).join(",")})`);
        return out;
      }
      case "lambda": return arg => ev(n.body, { ...scope, [n.param]: arg });
      case "obj": return Object.fromEntries(n.fields.map(([k, e]) => [k, ev(e, scope)]));
      case "not": return !ev(n.e, scope);
      case "neg": { const v = ev(n.e, scope); return typeof v === "number" ? -v : null; }
      case "and": return Boolean(ev(n.l, scope)) && Boolean(ev(n.r, scope));
      case "or": return Boolean(ev(n.l, scope)) || Boolean(ev(n.r, scope));
      case "arith": {
        const l = ev(n.l, scope), r = ev(n.r, scope);
        if (typeof l !== "number" || typeof r !== "number") return null;
        return n.op === "+" ? l + r : l - r;
      }
      case "cmp": {
        const l = ev(n.l, scope), r = ev(n.r, scope);
        if (n.op === "==") return l === r;
        if (n.op === "!=") return l !== r;
        if (l == null || r == null) return false;
        if (n.op === ">=") return l >= r;
        if (n.op === "<=") return l <= r;
        if (n.op === ">") return l > r;
        return l < r;
      }
    }
    throw new Error(`Unknown node ${n.k}`);
  };
  try {
    return Boolean(ev(compile(src), {}));
  } catch (err) {
    console.warn("Condition failed closed:", src, err.message);
    return false;
  }
}
