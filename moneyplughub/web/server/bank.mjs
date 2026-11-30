// Bank connection: links a user's bank through Plaid, syncs read-only data, and turns it into the
// evidence records the authority already accepts (content/docs/achievement-proofs.md). Raw
// transactions are never stored: only derived facts, the ids already counted, and per-account
// metadata (type, chosen role, last balance).
//
//   POST /api/bank/link-token        -> { linkToken }            then the browser opens Plaid Link
//   POST /api/bank/exchange          { publicToken, institution } after Link succeeds
//   POST /api/bank/sandbox-link      (sandbox only) link a Plaid test bank without Link
//   GET  /api/bank/items
//   POST /api/bank/sync              { itemId }
//   POST /api/bank/account-role      { itemId, accountId, role: general | emergency | ignore }
//   POST /api/bank/remove            { itemId }
import { BankError } from "./plaid.mjs";

const SAVINGS_SUBTYPES = ["savings", "money market", "cd", "cash management"];
const PERIODS_PER_YEAR = { WEEKLY: 52, BIWEEKLY: 26, SEMI_MONTHLY: 24, MONTHLY: 12, ANNUALLY: 1 };
const SUBSCRIPTION_CATEGORIES = ["ENTERTAINMENT", "GENERAL_SERVICES", "PERSONAL_CARE"];
// Debt that "debt-free" means: cards and consumer loans. Home loans are left out, so owning a home
// doesn't block the debt achievements.
const HOME_LOANS = ["mortgage", "home equity"];
export const isConsumerDebt = a => (a.type === "credit" || a.type === "loan") && !HOME_LOANS.includes(a.subtype);
const dayMs = date => { const t = Date.parse(`${date}T12:00:00Z`); return Number.isFinite(t) ? t : undefined; };
const money = n => Math.round(Math.abs(Number(n) || 0) * 100) / 100;

// Pure: (previous state, fresh Plaid data) -> evidence records with stable refs, and the new state.
export function matchEvidence({ state: prev = {}, accounts = [], transactions = [], recurring = { inflows: [], outflows: [] }, now = Date.now() }) {
  const state = { accounts: { ...(prev.accounts || {}) }, streams: { ...(prev.streams || {}) }, debtTotal: prev.debtTotal ?? null, monthlyExpenses: prev.monthlyExpenses ?? null, emergencyTotal: prev.emergencyTotal ?? null };
  const out = [];
  const add = (ref, record) => out.push({ ref, record: { ...record, ref } });

  // Accounts: keep the user's chosen role; default savings-like accounts to "general".
  for (const a of accounts) {
    const old = state.accounts[a.account_id] || {};
    const role = old.role || (a.type === "depository" && SAVINGS_SUBTYPES.includes(a.subtype) ? "general" : "ignore");
    state.accounts[a.account_id] = { name: String(a.name || "").slice(0, 60), mask: a.mask || null, type: a.type, subtype: a.subtype || null, role, lastBalance: old.lastBalance ?? null };
  }
  const roleOf = id => state.accounts[id]?.role || "ignore";

  // Transactions (Plaid: positive amount = money out, negative = money in).
  for (const t of transactions) {
    if (t.pending || !state.accounts[t.account_id]) continue;
    const cat = t.personal_finance_category || {};
    const at = dayMs(t.date);
    const role = roleOf(t.account_id);
    if (t.amount < 0 && (role === "general" || role === "emergency") && cat.primary !== "INCOME") {
      add(`txn:${t.transaction_id}`, { kind: "savings-deposit", amount: money(t.amount), account: role === "emergency" ? "emergency" : "general", occurredAt: at });
    } else if (t.amount < 0 && state.accounts[t.account_id].type === "depository" && cat.detailed === "INCOME_OTHER_INCOME") {
      add(`txn:${t.transaction_id}`, { kind: "income", amount: money(t.amount), occurredAt: at });
    }
  }

  // Emergency fund: the total balance of the accounts the player marked as their emergency fund.
  const emergency = accounts.filter(a => a.type === "depository" && roleOf(a.account_id) === "emergency");
  if (emergency.length) {
    const total = Math.round(emergency.reduce((s, a) => s + Math.max(0, Number(a.balances?.current) || 0), 0));
    if (total !== state.emergencyTotal) add(`emergency-balance:${total}:${Math.floor(now / 86400e3)}`, { kind: "emergency-balance", amount: total });
    state.emergencyTotal = total;
  }

  // Debt: total consumer debt, and any card or loan that went from owing to paid off.
  const debts = accounts.filter(isConsumerDebt);
  if (debts.length) {
    const total = Math.round(debts.reduce((s, a) => s + Math.max(0, Number(a.balances?.current) || 0), 0));
    if (total !== state.debtTotal) add(`debt-balance:${total}:${Math.floor(now / 86400e3)}`, { kind: "debt-balance", amount: total });
    state.debtTotal = total;
    for (const a of debts) {
      const cur = Math.max(0, Number(a.balances?.current) || 0);
      const before = state.accounts[a.account_id].lastBalance;
      if (before !== null && before > 1 && cur <= 0.5) add(`cleared:${a.account_id}:${Math.floor(now / 86400e3)}`, { kind: "debt-cleared" });
      state.accounts[a.account_id].lastBalance = cur;
    }
  }

  // Recurring streams: automation, cancelled subscriptions, and essential monthly costs.
  const regular = s => s.is_active && PERIODS_PER_YEAR[s.frequency] && PERIODS_PER_YEAR[s.frequency] >= 12;
  if (recurring.inflows.some(s => regular(s) && ["general", "emergency"].includes(roleOf(s.account_id)))) add("auto:savings", { kind: "automation", what: "savings" });
  if (recurring.outflows.some(s => regular(s) && s.personal_finance_category?.primary === "LOAN_PAYMENTS")) add("auto:debt", { kind: "automation", what: "debt" });
  if (recurring.outflows.some(s => regular(s) && s.personal_finance_category?.primary === "RENT_AND_UTILITIES")) add("auto:bills", { kind: "automation", what: "bills" });
  for (const s of recurring.outflows) {
    if (!SUBSCRIPTION_CATEGORIES.includes(s.personal_finance_category?.primary)) continue;
    const was = state.streams[s.stream_id];
    if (was?.active && !s.is_active) add(`cancel:${s.stream_id}`, { kind: "subscription-cancelled", amount: Math.round(money(s.average_amount?.amount) * (PERIODS_PER_YEAR[s.frequency] || 12)) });
    state.streams[s.stream_id] = { active: Boolean(s.is_active) };
  }
  const monthly = Math.round(recurring.outflows
    .filter(s => s.is_active && PERIODS_PER_YEAR[s.frequency] && s.personal_finance_category?.primary !== "TRANSFER_OUT")
    .reduce((sum, s) => sum + money(s.average_amount?.amount) * PERIODS_PER_YEAR[s.frequency] / 12, 0));
  if (monthly > 0 && (!state.monthlyExpenses || Math.abs(monthly - state.monthlyExpenses) / state.monthlyExpenses > 0.05)) {
    add(`expenses:${monthly}:${Math.floor(now / 86400e3)}`, { kind: "monthly-expenses", amount: monthly });
    state.monthlyExpenses = monthly;
  }
  return { records: out, state };
}

export function createBank({ store, authority, plaid, box, HttpError, auth }) {
  const enabled = Boolean(plaid && box);
  const locks = new Map();
  const locked = (key, fn) => { const run = (locks.get(key) || Promise.resolve()).then(fn, fn); locks.set(key, run.catch(() => {})); return run; };
  const tokenOf = item => box.open(item.accessTokenEnc, item.itemId);
  const publicItem = i => ({
    itemId: i.itemId, institution: i.institution, lastSyncAt: i.lastSyncAt, lastError: i.lastError,
    accounts: Object.entries(i.state.accounts || {}).map(([id, a]) => ({ id, name: a.name, mask: a.mask, type: a.type, subtype: a.subtype, role: a.role })),
  });

  async function sync(itemId) {
    return locked(itemId, async () => {
      const item = await store.bankItem(itemId);
      if (!item) throw new HttpError(404, "That bank connection doesn't exist.");
      try {
        const token = tokenOf(item);
        const accounts = await plaid.accounts(token);
        const { transactions, cursor } = await plaid.transactionsSince(token, item.cursor);
        let recurring = { inflows: [], outflows: [] };
        try { recurring = await plaid.recurring(token); } catch { /* not every institution supports recurring streams */ }
        const { records, state } = matchEvidence({ state: item.state, accounts, transactions, recurring });
        const fresh = await store.unseen(item.itemId, records.map(r => r.ref));
        const toRecord = records.filter(r => fresh.includes(r.ref));
        let result = { recorded: 0 };
        if (toRecord.length) {
          result = (await authority.evidence(item.userId, toRecord.map(r => r.record), `bank:${item.provider}`)).result;
          await store.markSeen(item.itemId, toRecord.map(r => r.ref));
        }
        Object.assign(item, { state, cursor, lastSyncAt: Date.now(), lastError: null });
        await store.saveBankItem(item);
        return { recorded: toRecord.length, notices: result.notices || [] };
      } catch (err) {
        const message = err instanceof BankError
          ? (err.code === "ITEM_LOGIN_REQUIRED" ? "Your bank needs you to sign in again. Disconnect it and connect it again." : err.message)
          : err.status === 409 ? "Create your profile first." : "Syncing failed. Try again later.";
        if (!(err instanceof BankError) && !err.status) console.error("Bank sync failed:", err);
        Object.assign(item, { lastError: message, lastSyncAt: Date.now() });
        await store.saveBankItem(item);
        return { recorded: 0, error: message };
      }
    });
  }

  async function link(userId, publicToken, institution) {
    const { accessToken, itemId } = await plaid.exchange(publicToken);
    await store.addBankItem({ itemId, userId, provider: "plaid", accessTokenEnc: box.seal(accessToken, itemId), institution: String(institution || "Your bank").slice(0, 60), state: {} });
    return sync(itemId);
  }
  async function ownItem(req, body) {
    const userId = await auth.requireUser(req);
    const item = await store.bankItem(body.itemId);
    if (!item || item.userId !== userId) throw new HttpError(404, "That bank connection doesn't exist.");
    return { userId, item };
  }
  const guard = fn => async (...args) => {
    if (!enabled) throw new HttpError(404, "Bank connections aren't set up on this server.");
    try { return await fn(...args); } catch (err) { if (err instanceof BankError) throw new HttpError(502, err.message); throw err; }
  };

  const routes = {
    "POST /api/bank/link-token": guard(async req => {
      const userId = await auth.requireUser(req);
      const user = await store.load(userId);
      return { linkToken: await plaid.linkToken(user.userRef), env: plaid.env };
    }),
    "POST /api/bank/exchange": guard(async (req, body) => {
      const userId = await auth.requireUser(req);
      if (typeof body.publicToken !== "string" || !body.publicToken) throw new HttpError(400, "Missing the token from Plaid Link.");
      const r = await link(userId, body.publicToken, body.institution);
      return { ...r, items: (await store.bankItems(userId)).map(publicItem) };
    }),
    "POST /api/bank/sandbox-link": guard(async req => {
      const userId = await auth.requireUser(req);
      if (plaid.env !== "sandbox") throw new HttpError(404, "Test banks are only available in the Plaid sandbox.");
      const r = await link(userId, await plaid.sandboxPublicToken(), "First Platypus Bank (test)");
      return { ...r, items: (await store.bankItems(userId)).map(publicItem) };
    }),
    "GET /api/bank/items": guard(async req => {
      const userId = await auth.requireUser(req);
      return { env: plaid.env, items: (await store.bankItems(userId)).map(publicItem) };
    }),
    "POST /api/bank/sync": guard(async (req, body) => {
      const { userId, item } = await ownItem(req, body);
      const r = await sync(item.itemId);
      return { ...r, items: (await store.bankItems(userId)).map(publicItem) };
    }),
    "POST /api/bank/account-role": guard(async (req, body) => {
      const { userId, item } = await ownItem(req, body);
      if (!["general", "emergency", "ignore"].includes(body.role)) throw new HttpError(400, "Role must be general, emergency or ignore.");
      const acct = item.state.accounts?.[body.accountId];
      if (!acct) throw new HttpError(404, "That account isn't part of this connection.");
      if (acct.type !== "depository") throw new HttpError(400, "Only bank accounts (not cards or loans) can count as savings.");
      acct.role = body.role;
      await store.saveBankItem(item);
      return { items: (await store.bankItems(userId)).map(publicItem) };
    }),
    "POST /api/bank/remove": guard(async (req, body) => {
      const { userId, item } = await ownItem(req, body);
      try { await plaid.remove(tokenOf(item)); } catch { /* still delete our copy */ }
      await store.removeBankItem(item.itemId);
      return { items: (await store.bankItems(userId)).map(publicItem) };
    }),
  };

  // Daily background sync for every linked bank.
  async function syncDue() {
    if (!enabled) return;
    for (const item of await store.bankItems()) if (!item.lastSyncAt || Date.now() - item.lastSyncAt > 24 * 3600e3) await sync(item.itemId);
  }

  // Before an account is deleted: end Plaid's access to every linked bank. Throws (so nothing is
  // deleted) unless each one is revoked or Plaid says it no longer exists.
  async function revokeAll(userId) {
    for (const { itemId } of await store.bankItems(userId)) await locked(itemId, async () => {
      const item = await store.bankItem(itemId);
      if (!item) return;
      try {
        if (!enabled) throw new Error("bank connections are off");
        await plaid.remove(tokenOf(item));
      } catch (err) {
        if (!["ITEM_NOT_FOUND", "INVALID_ACCESS_TOKEN"].includes(err.code)) {
          console.error("Bank access couldn't be revoked:", err.message);
          throw new HttpError(502, "We couldn't disconnect your bank just now, so nothing was deleted. Try again in a few minutes.");
        }
      }
      await store.removeBankItem(itemId);
    });
  }

  return { enabled, env: plaid?.env || null, routes, sync, syncDue, revokeAll };
}
