// Small Node-style request/response objects over the Fetch API, so server/app.mjs runs unchanged
// in a Worker. Only what the app uses is implemented.

// req.method, req.url (path + query), req.headers (lowercase), req.socket.remoteAddress, and the
// body as an async iterable of Buffers.
export function nodeRequest(request) {
  const url = new URL(request.url);
  const headers = {};
  for (const [k, v] of request.headers) headers[k] = v;
  return {
    method: request.method,
    url: url.pathname + url.search,
    headers,
    // Cloudflare sets CF-Connecting-IP itself; clients can't override it.
    socket: { remoteAddress: request.headers.get("cf-connecting-ip") || "unknown" },
    async *[Symbol.asyncIterator]() {
      if (!request.body) return;
      const reader = request.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield Buffer.from(value);
      }
    },
  };
}

// setHeader / getHeader / writeHead / end, collected into a Fetch Response by toResponse().
export function nodeResponse() {
  const headers = new Map(); // lowercase name -> [display name, value or array]
  let status = 200, body = null, ended = false;
  const res = {
    get headersSent() { return ended; },
    get statusCode() { return status; },
    setHeader(name, value) { headers.set(name.toLowerCase(), [name, value]); return res; },
    getHeader(name) { return headers.get(name.toLowerCase())?.[1]; },
    writeHead(code, extra = {}) {
      status = code;
      for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
      return res;
    },
    end(chunk) { if (chunk !== undefined) body = chunk; ended = true; return res; },
    toResponse() {
      const h = new Headers();
      for (const [, [name, value]] of headers) for (const v of [].concat(value)) h.append(name, String(v));
      return new Response(status === 204 || status === 304 ? null : body, { status, headers: h });
    },
  };
  return res;
}
