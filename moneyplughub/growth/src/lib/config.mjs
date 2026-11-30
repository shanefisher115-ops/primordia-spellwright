// Environment parsing that fails at start-up, by name, rather than at 3am inside a request.
export class ConfigError extends Error {}

const raw = (env, name) => { const v = env[name]; return v === undefined || String(v).trim() === "" ? undefined : String(v).trim(); };

export function need(env, name) {
  const v = raw(env, name);
  if (v === undefined) throw new ConfigError(`Missing required environment variable ${name}`);
  return v;
}
export const opt = (env, name, fallback) => raw(env, name) ?? fallback;

export function int(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const v = raw(env, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be a whole number between ${min} and ${max}`);
  return n;
}
export function bool(env, name, fallback = false) {
  const v = raw(env, name);
  if (v === undefined) return fallback;
  if (/^(1|true|yes|on)$/i.test(v)) return true;
  if (/^(0|false|no|off)$/i.test(v)) return false;
  throw new ConfigError(`${name} must be true or false`);
}
export const list = (env, name) => (raw(env, name) ?? "").split(",").map(s => s.trim()).filter(Boolean);

export function isHttps(u) { try { return new URL(u).protocol === "https:"; } catch { return false; } }
export function httpsUrl(env, name, { required = true } = {}) {
  const v = required ? need(env, name) : raw(env, name);
  if (v === undefined) return undefined;
  if (!isHttps(v)) throw new ConfigError(`${name} must be an https URL`);
  return v.replace(/\/+$/, "");
}
