// A stand-in for Plaid's API, used only by the test suite. Each linked item is a small scripted
// bank (checking, savings, a credit card) that tests can change between syncs via POST /__script
// with an action: stopStream, setBalance or addTransaction.
import { createServer } from "node:http";

const today = () => new Date().toISOString().slice(0, 10);

function newBank(n) {
  return {
    accessToken: `access-sandbox-${n}`, itemId: `item-${n}`, removed: false,
    accounts: [
      { account_id: `chk-${n}`, name: "Plaid Checking", mask: "0000", type: "depository", subtype: "checking", balances: { current: 1100 } },
      { account_id: `sav-${n}`, name: "Plaid Saving", mask: "1111", type: "depository", subtype: "savings", balances: { current: 4200 } },
      { account_id: `cc-${n}`, name: "Plaid Credit Card", mask: "3333", type: "credit", subtype: "credit card", balances: { current: 500 } },
      { account_id: `mtg-${n}`, name: "Plaid Mortgage", mask: "8888", type: "loan", subtype: "mortgage", balances: { current: 180000 } },
    ],
    transactions: [
      { transaction_id: `t-dep-${n}`, account_id: `sav-${n}`, amount: -250, date: today(), name: "Transfer from checking", personal_finance_category: { primary: "TRANSFER_IN", detailed: "TRANSFER_IN_ACCOUNT_TRANSFER" } },
      { transaction_id: `t-side-${n}`, account_id: `chk-${n}`, amount: -120, date: today(), name: "Etsy payout", personal_finance_category: { primary: "INCOME", detailed: "INCOME_OTHER_INCOME" } },
      { transaction_id: `t-wage-${n}`, account_id: `chk-${n}`, amount: -2000, date: today(), name: "Payroll", personal_finance_category: { primary: "INCOME", detailed: "INCOME_WAGES" } },
      { transaction_id: `t-int-${n}`, account_id: `sav-${n}`, amount: -3.1, date: today(), name: "Interest", personal_finance_category: { primary: "INCOME", detailed: "INCOME_INTEREST_EARNED" } },
      { transaction_id: `t-coffee-${n}`, account_id: `chk-${n}`, amount: 4.5, date: today(), name: "Coffee", personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_COFFEE" } },
      { transaction_id: `t-pend-${n}`, account_id: `sav-${n}`, amount: -999, date: today(), pending: true, name: "Pending transfer", personal_finance_category: { primary: "TRANSFER_IN", detailed: "TRANSFER_IN_ACCOUNT_TRANSFER" } },
    ],
    recurring: {
      inflows: [{ stream_id: `in-sav-${n}`, account_id: `sav-${n}`, frequency: "MONTHLY", is_active: true, average_amount: { amount: -250 }, personal_finance_category: { primary: "TRANSFER_IN" } }],
      outflows: [
        { stream_id: `out-netflix-${n}`, account_id: `cc-${n}`, frequency: "MONTHLY", is_active: true, average_amount: { amount: 15.5 }, merchant_name: "Netflix", personal_finance_category: { primary: "ENTERTAINMENT", detailed: "ENTERTAINMENT_TV_AND_MOVIES" } },
        { stream_id: `out-power-${n}`, account_id: `chk-${n}`, frequency: "MONTHLY", is_active: true, average_amount: { amount: 80 }, merchant_name: "City Power", personal_finance_category: { primary: "RENT_AND_UTILITIES", detailed: "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY" } },
      ],
    },
    served: 0, // how many transactions /transactions/sync has handed out (the cursor)
  };
}

export async function startFakePlaid({ clientId, secret }) {
  const banks = new Map(); // accessToken -> bank
  const publicTokens = new Map();
  let n = 0;
  const latest = () => [...banks.values()].at(-1);
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const send = (status, data) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
    const fail = (status, code, msg) => send(status, { error_code: code, error_message: msg });
    const route = req.url;
    // Test controls: change the latest (or a named) bank between syncs.
    if (route === "/__script") {
      const b = body.itemId ? [...banks.values()].find(x => x.itemId === body.itemId) : latest();
      if (body.action === "stopStream") b.recurring.outflows.find(x => x.stream_id.startsWith(body.streamPrefix)).is_active = false;
      if (body.action === "setBalance") b.accounts.find(x => x.account_id.startsWith(body.accountPrefix)).balances.current = body.current;
      if (body.action === "addTransaction") b.transactions.push({ date: today(), personal_finance_category: { primary: "TRANSFER_IN", detailed: "TRANSFER_IN_ACCOUNT_TRANSFER" }, ...body.transaction, account_id: b.accounts.find(x => x.account_id.startsWith(body.accountPrefix)).account_id });
      return send(200, { ok: true });
    }
    if (route === "/__state") return send(200, { items: [...banks.values()].map(b => ({ itemId: b.itemId, removed: b.removed })) });
    if (body.client_id !== clientId || body.secret !== secret) return fail(400, "INVALID_API_KEYS", "invalid client_id or secret");
    if (route === "/link/token/create") return send(200, { link_token: `link-sandbox-${body.user?.client_user_id}` });
    if (route === "/sandbox/public_token/create") { n++; const pt = `public-sandbox-${n}`; publicTokens.set(pt, newBank(n)); return send(200, { public_token: pt }); }
    if (route === "/item/public_token/exchange") {
      const b = publicTokens.get(body.public_token);
      if (!b) return fail(400, "INVALID_PUBLIC_TOKEN", "invalid public token");
      publicTokens.delete(body.public_token); banks.set(b.accessToken, b);
      return send(200, { access_token: b.accessToken, item_id: b.itemId });
    }
    const b = banks.get(body.access_token);
    if (!b || b.removed) return fail(400, "ITEM_NOT_FOUND", "the item was removed or doesn't exist");
    if (route === "/accounts/get") return send(200, { accounts: b.accounts });
    if (route === "/transactions/sync") {
      const start = Number(body.cursor || 0);
      const added = b.transactions.slice(start);
      return send(200, { added, modified: [], removed: [], next_cursor: String(b.transactions.length), has_more: false });
    }
    if (route === "/transactions/recurring/get") return send(200, { inflow_streams: b.recurring.inflows, outflow_streams: b.recurring.outflows });
    if (route === "/item/remove") { b.removed = true; return send(200, { removed: true }); }
    fail(404, "NOT_FOUND", "unknown endpoint");
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}
