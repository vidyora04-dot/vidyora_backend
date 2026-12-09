// §34 structured logging. One JSON object per line on stdout/stderr (production/test), readable one-liners in development.
//   LOG_LEVEL = debug | info | warn | error | silent   (default: info; tests default to silent unless LOG_LEVEL is set)
//   LOG_FORMAT = json | pretty                          (default: pretty in development, json otherwise)
// Every string that reaches the log goes through scrub(): no passwords, tokens, cookies, reset links or API keys.
// Call sites never log request bodies, query strings or headers (only method, path, status, timing, ids).

import { AsyncLocalStorage } from 'node:async_hooks';

/** Per-request context ({ id }) set by the requestId middleware; every log line written inside a request gets request_id. */
export const requestContext = new AsyncLocalStorage();

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const env = process.env.NODE_ENV || 'development';
const levelName = () => {
  const l = String(process.env.LOG_LEVEL || '').toLowerCase();
  if (LEVELS[l]) return l;
  return env === 'test' ? 'silent' : 'info';
};
let threshold = LEVELS[levelName()];
const pretty = () => (process.env.LOG_FORMAT ? process.env.LOG_FORMAT === 'pretty' : env === 'development');

// ---------- scrubbing (shared with errorHandler / security.js) ----------
const SECRET_QS = /(token|code|state|password|passwd|pwd|secret|key|session|signature|sig)=([^&#\s]*)/gi;

/** Remove secrets from a string before it is logged (query values, bearer tokens, cookies, reset links, keys). */
export function scrub(text) {
  return String(text ?? '')
    .replace(SECRET_QS, '$1=[redacted]')
    .replace(/(authorization|cookie|set-cookie|vid_token|password|passwd|secret|api[_-]?key)(["':=\s]+)(bearer\s+)?[^\s"',;]+/gi, '$1$2[redacted]')
    .replace(/\/reset-password[^\s"']*/gi, '/reset-password[redacted]')
    .replace(/\bbearer\s+[\w.~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/sk-ant-[\w-]+/g, '[redacted-key]')
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+/g, '[redacted-jwt]');
}

const SECRET_FIELD = /pass(word)?|token|secret|cookie|authorization|api_?key|hash|smtp_pass|otp|mfa|recovery_?code|private_?key|signature/i;

/** Deep-ish copy of log fields with secret-named keys dropped and every string scrubbed. */
function clean(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return scrub(value).slice(0, 4000);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    const out = { name: value.name, message: scrub(value.message) };
    if (value.code) out.code = String(value.code);
    if (env === 'development' && value.stack) out.stack = scrub(value.stack);
    return out;
  }
  if (depth > 3) return '[object]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => clean(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_FIELD.test(k) ? '[redacted]' : clean(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

// Captured sink for tests (setSink) — production writes to stdout/stderr.
let sink = null;

function write(level, msg, fields) {
  if (LEVELS[level] < threshold) return;
  // Fields can never overwrite the record's own time/level/msg (no forged levels or messages via user-influenced fields).
  const rec = { time: new Date().toISOString(), level, msg: scrub(msg) };
  for (const [k, v] of Object.entries(clean(fields || {}))) if (!(k in rec)) rec[k] = v;
  if (!rec.request_id) { const ctx = requestContext.getStore(); if (ctx?.id) rec.request_id = ctx.id; }
  if (process.env.INSTANCE_ID) rec.instance = process.env.INSTANCE_ID;
  if (sink) return sink(rec);
  const stream = LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout;
  if (pretty()) {
    const extra = Object.entries(rec).filter(([k]) => !['time', 'level', 'msg'].includes(k))
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ');
    stream.write(`${rec.time.slice(11, 23)} ${level.toUpperCase().padEnd(5)} ${rec.msg}${extra ? `  ${extra}` : ''}\n`);
  } else {
    stream.write(`${JSON.stringify(rec)}\n`);
  }
}

export const logger = {
  debug: (msg, fields) => write('debug', msg, fields),
  info: (msg, fields) => write('info', msg, fields),
  warn: (msg, fields) => write('warn', msg, fields),
  error: (msg, fields) => write('error', msg, fields),
  /** Child logger with fixed fields (e.g. { request_id }). */
  child(base) {
    return Object.fromEntries(['debug', 'info', 'warn', 'error'].map((l) => [l, (m, f) => write(l, m, { ...base, ...f })]));
  },
  setLevel(l) { if (LEVELS[l]) threshold = LEVELS[l]; },
  get level() { return Object.keys(LEVELS).find((k) => LEVELS[k] === threshold); },
  /** Tests: capture records instead of writing them. Pass null to restore. */
  setSink(fn) { sink = fn; },
};
