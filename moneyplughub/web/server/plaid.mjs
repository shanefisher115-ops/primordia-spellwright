// Minimal Plaid API client (https://plaid.com/docs/api/). No SDK; plain JSON over HTTPS.
// Only read-only products are used: accounts, transactions and recurring-transaction streams.
export class BankError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

const HOSTS = { sandbox: "https://sandbox.plaid.com", production: "https://production.plaid.com" };

export function plaidClient({ clientId, secret, env = "sandbox", baseUrl }) {
  const base = baseUrl || HOSTS[env];
  if (!clientId || !secret || !base) return null;
  async function call(path, body = {}) {
    const res = await fetch(`${base}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, secret, ...body }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new BankError(data.display_message || data.error_message || `Plaid answered ${res.status}.`, data.error_code);
    return data;
  }
  return {
    env,
    async linkToken(userRef) {
      const r = await call("link/token/create", {
        client_name: "MoneyPlugHub", language: "en", country_codes: ["US"], products: ["transactions"],
        user: { client_user_id: userRef },
      });
      return r.link_token;
    },
    async exchange(publicToken) {
      const r = await call("item/public_token/exchange", { public_token: publicToken });
      return { accessToken: r.access_token, itemId: r.item_id };
    },
    // Sandbox only: a public token for a test bank without opening Plaid Link.
    async sandboxPublicToken() {
      if (env !== "sandbox") throw new BankError("Test banks only exist in the Plaid sandbox.");
      const r = await call("sandbox/public_token/create", { institution_id: "ins_109508", initial_products: ["transactions"] });
      return r.public_token;
    },
    async accounts(accessToken) {
      return (await call("accounts/get", { access_token: accessToken })).accounts || [];
    },
    // Pages through /transactions/sync from a cursor. Returns new and changed transactions only.
    async transactionsSince(accessToken, cursor) {
      const changed = [];
      let next = cursor || undefined;
      for (let page = 0; page < 20; page++) {
        const r = await call("transactions/sync", { access_token: accessToken, cursor: next, count: 250 });
        changed.push(...(r.added || []), ...(r.modified || []));
        next = r.next_cursor;
        if (!r.has_more) break;
      }
      return { transactions: changed, cursor: next };
    },
    async recurring(accessToken) {
      const r = await call("transactions/recurring/get", { access_token: accessToken });
      return { inflows: r.inflow_streams || [], outflows: r.outflow_streams || [] };
    },
    async remove(accessToken) { await call("item/remove", { access_token: accessToken }); },
  };
}
