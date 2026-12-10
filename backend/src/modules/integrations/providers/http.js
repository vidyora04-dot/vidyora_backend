// §38 outbound HTTP for meeting providers: timeouts, one circuit breaker per provider, uniform errors that never carry
// tokens/secrets (messages come from the provider's error body, truncated). Base URLs are env-overridable (tests and
// the E2E suite point them at backend/test/mocks/meeting-providers.js).
import { breaker } from '../../../utils/circuitBreaker.js';

export const TIMEOUT_MS = 20_000;

export class ProviderError extends Error {
  constructor(message, { status = 0, code = null, retryable = false, provider = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.provider = provider;
  }
}

const trimBase = (v, d) => String(v || d).replace(/\/+$/, '');
export const bases = () => ({
  zoomApi: trimBase(process.env.ZOOM_API_BASE, 'https://api.zoom.us/v2'),
  zoomOauth: trimBase(process.env.ZOOM_OAUTH_BASE, 'https://zoom.us'),
  googleAuth: process.env.GOOGLE_OAUTH_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
  googleToken: process.env.GOOGLE_OAUTH_TOKEN_URL || 'https://oauth2.googleapis.com/token',
  googleRevoke: process.env.GOOGLE_OAUTH_REVOKE_URL || 'https://oauth2.googleapis.com/revoke',
  calendar: trimBase(process.env.GOOGLE_CALENDAR_BASE, 'https://www.googleapis.com/calendar/v3'),
  drive: trimBase(process.env.GOOGLE_DRIVE_BASE, 'https://www.googleapis.com/drive/v3'),
  meet: trimBase(process.env.GOOGLE_MEET_BASE, 'https://meet.googleapis.com/v2'),
  graph: trimBase(process.env.GRAPH_BASE, 'https://graph.microsoft.com/v1.0'),
  msLogin: trimBase(process.env.MS_LOGIN_BASE, 'https://login.microsoftonline.com'),
});

const NAMES = { zoom: 'Zoom', google_meet: 'Google', teams: 'Microsoft' };
const circuit = (provider) => breaker(provider, { failureThreshold: Number(process.env.INTEGRATIONS_CIRCUIT_FAILURES) || 5, resetMs: 30_000 });

/** Extract a short, secret-free message from a provider error response. */
export async function readError(provider, res) {
  let code = null;
  let msg = `HTTP ${res.status}`;
  try {
    const j = await res.json();
    if (typeof j.error === 'string') { code = j.error; msg = j.error_description ? `${j.error}: ${String(j.error_description).split('\r\n')[0]}` : j.error; }
    else if (j.error && typeof j.error === 'object') { code = j.error.code || j.error.status || null; msg = j.error.message || msg; }
    else if (j.message) { code = j.code ?? null; msg = j.message; }
    else if (j.reason) msg = j.reason;
  } catch { /* not JSON */ }
  const retryable = res.status >= 500 || res.status === 429 || res.status === 408;
  return new ProviderError(`${NAMES[provider] || provider}: ${String(msg).slice(0, 250)}`, { status: res.status, code: code == null ? null : String(code), retryable, provider });
}

/**
 * fetch through the provider's circuit breaker with a timeout. Network errors / timeouts / 5xx count as failures.
 * Returns the Response (caller checks status). `signal` may add an extra abort (stall watchdog).
 */
export async function call(provider, url, init = {}, { timeout = TIMEOUT_MS, signal = null, redirect = 'manual' } = {}) {
  const cb = circuit(provider);
  const ticket = cb.allow();
  if (!ticket) throw new ProviderError(`${NAMES[provider] || provider} is temporarily unavailable (too many errors). Retrying shortly.`, { retryable: true, code: 'circuit_open', provider });
  const sig = signal ? AbortSignal.any([AbortSignal.timeout(timeout), signal]) : AbortSignal.timeout(timeout);
  let res;
  try {
    res = await fetch(url, { ...init, redirect, signal: sig });
  } catch (err) {
    cb.failure(err, ticket);
    if (signal?.aborted) throw new ProviderError('Download stalled (no progress)', { retryable: true, code: 'stalled', provider });
    throw new ProviderError(`Could not reach ${NAMES[provider] || provider} (${err.name === 'TimeoutError' ? 'timeout' : 'network error'})`, { retryable: true, code: 'network', provider });
  }
  if (res.status >= 500) cb.failure(new Error(`HTTP ${res.status}`), ticket);
  else cb.success(ticket);
  return res;
}

/** JSON request helper: returns parsed JSON (or null for 204), throws ProviderError for non-2xx. */
export async function jsonCall(provider, url, { method = 'GET', token, body, form, headers = {}, okStatuses = [] } = {}) {
  const h = { accept: 'application/json', ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await call(provider, url, { method, headers: h, body: payload });
  if (okStatuses.includes(res.status)) { await res.body?.cancel().catch(() => {}); return { __status: res.status }; }
  if (!res.ok) throw await readError(provider, res);
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { throw new ProviderError(`${NAMES[provider]}: unexpected response`, { status: res.status, provider }); }
}

/** Host of a configured base URL (lets the local mock's downloads pass the allow-list). */
export const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };

/** True when url is https (or http to an explicitly configured base host) and its host is allowed. */
export function urlAllowed(url, allowedSuffixes, configuredBases = []) {
  let u;
  try { u = new URL(url); } catch { return false; }
  const baseHosts = configuredBases.map(hostOf).filter(Boolean);
  if (baseHosts.includes(u.host)) return u.protocol === 'https:' || u.protocol === 'http:';
  if (u.protocol !== 'https:') return false;
  return allowedSuffixes.some((s) => u.hostname === s || u.hostname.endsWith(`.${s}`));
}
