// Minimal Google OAuth 2.0 + YouTube Data API v3 client over fetch. Base URLs are env-overridable so tests can point
// at a local mock (GOOGLE_OAUTH_AUTH_URL, GOOGLE_OAUTH_TOKEN_URL, GOOGLE_OAUTH_REVOKE_URL, YOUTUBE_API_BASE,
// YOUTUBE_UPLOAD_BASE). Error messages never include tokens, codes or secrets.
import fs from 'node:fs';
import { breaker } from '../../utils/circuitBreaker.js';
import { Readable, Transform } from 'node:stream';

export const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];

export const urls = () => ({
  auth: process.env.GOOGLE_OAUTH_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
  token: process.env.GOOGLE_OAUTH_TOKEN_URL || 'https://oauth2.googleapis.com/token',
  revoke: process.env.GOOGLE_OAUTH_REVOKE_URL || 'https://oauth2.googleapis.com/revoke',
  api: (process.env.YOUTUBE_API_BASE || 'https://www.googleapis.com').replace(/\/+$/, ''),
  upload: (process.env.YOUTUBE_UPLOAD_BASE || 'https://www.googleapis.com').replace(/\/+$/, ''),
});

export class GoogleError extends Error {
  constructor(message, { status = 0, code = null, retryable = false } = {}) {
    super(message);
    this.name = 'GoogleError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

const TIMEOUT_MS = 30_000;

async function readError(res) {
  let code = null;
  let msg = `HTTP ${res.status}`;
  try {
    const j = await res.json();
    if (typeof j.error === 'string') { code = j.error; msg = j.error_description ? `${j.error}: ${j.error_description}` : j.error; }
    else if (j.error?.message) { code = j.error.errors?.[0]?.reason || j.error.status || null; msg = j.error.message; }
  } catch { /* not JSON */ }
  return new GoogleError(String(msg).slice(0, 300), { status: res.status, code, retryable: res.status >= 500 || res.status === 429 });
}

// §34: after GOOGLE_CIRCUIT_FAILURES (default 5) consecutive network errors/timeouts/5xx, calls fail fast for 30 s.
const googleCircuit = breaker('google', { failureThreshold: Number(process.env.GOOGLE_CIRCUIT_FAILURES) || 5, resetMs: 30_000 });

/** No upload progress (bytes taken by the socket, or the final response) for this long → abort and resume. */
export const stallMs = () => Number(process.env.YOUTUBE_STALL_MS) || 120_000;

async function call(url, init = {}, timeout = TIMEOUT_MS, extraSignal = null) {
  const ticket = googleCircuit.allow();
  if (!ticket) throw new GoogleError('Google is temporarily unavailable (circuit open). Please try again shortly.', { retryable: true });
  let res;
  const signal = extraSignal ? AbortSignal.any([AbortSignal.timeout(timeout), extraSignal]) : AbortSignal.timeout(timeout);
  try {
    res = await fetch(url, { ...init, redirect: 'manual', signal });
  } catch (err) {
    googleCircuit.failure(err, ticket);
    if (extraSignal?.aborted) throw new GoogleError('Upload stalled (no progress); resuming', { retryable: true, code: 'stalled' });
    throw new GoogleError(`Could not reach Google (${err.name === 'TimeoutError' ? 'timeout' : 'network error'})`, { retryable: true });
  }
  if (res.status >= 500) googleCircuit.failure(new Error(`HTTP ${res.status}`), ticket);
  else googleCircuit.success(ticket);
  return res;
}

export function authorizationUrl({ clientId, redirectUri, state, codeChallenge }) {
  const u = new URL(urls().auth);
  u.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  return u.toString();
}

async function tokenRequest(form) {
  const res = await call(urls().token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
  });
  if (!res.ok) throw await readError(res);
  const j = await res.json();
  if (!j.access_token) throw new GoogleError('Token response had no access_token');
  return j;
}

export const exchangeCode = ({ clientId, clientSecret, code, redirectUri, codeVerifier }) => tokenRequest({
  grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code_verifier: codeVerifier,
});

export const refreshAccessToken = ({ clientId, clientSecret, refreshToken }) => tokenRequest({
  grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret,
});

export async function revokeToken(token) {
  const res = await call(urls().revoke, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }).toString(),
  }, 10_000);
  return res.ok;
}

export async function myChannel(accessToken) {
  const res = await call(`${urls().api}/youtube/v3/channels?part=snippet&mine=true`, { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' } });
  if (!res.ok) throw await readError(res);
  const j = await res.json();
  const ch = j.items?.[0];
  if (!ch) throw new GoogleError('This Google account has no YouTube channel. Create one at youtube.com first.', { code: 'no_channel' });
  const th = ch.snippet?.thumbnails || {};
  return { id: ch.id, title: ch.snippet?.title || '', thumbnail_url: (th.default || th.medium || th.high)?.url || null };
}

/** Step 1 of a resumable upload: returns the session URI. */
export async function startResumableUpload(accessToken, { size, mime, title, description, privacy }) {
  const url = `${urls().upload}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`;
  const res = await call(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-length': String(size),
      'x-upload-content-type': mime,
    },
    body: JSON.stringify({
      snippet: { title, description, categoryId: '27' }, // 27 = Education
      status: { privacyStatus: privacy, selfDeclaredMadeForKids: false, embeddable: true },
    }),
  });
  if (!res.ok) throw await readError(res);
  const loc = res.headers.get('location');
  if (!loc) throw new GoogleError('Upload session was not created (no Location header)', { retryable: true });
  return loc;
}

/** Ask the server how many bytes it has (308 + Range) — returns next byte offset, or {done, video}. */
export async function queryUploadStatus(accessToken, sessionUri, size) {
  const res = await call(sessionUri, { method: 'PUT', headers: { authorization: `Bearer ${accessToken}`, 'content-range': `bytes */${size}`, 'content-length': '0' } });
  if (res.status === 200 || res.status === 201) return { done: true, video: await res.json() };
  if (res.status === 308) {
    const range = res.headers.get('range');
    const m = range && range.match(/bytes=0-(\d+)/);
    return { done: false, offset: m ? Number(m[1]) + 1 : 0 };
  }
  if (res.status === 404 || res.status === 410) throw new GoogleError('Upload session expired', { status: res.status, code: 'session_expired' });
  throw await readError(res);
}

/** Send bytes [offset, size) of a file to the session URI. Returns {done:true, video} or {done:false} on 308. */
export async function sendUploadBytes(accessToken, sessionUri, { path, size, mime, offset }) {
  const len = size - offset;
  // Idle watchdog: every chunk pulled by the HTTP client re-arms it; a stalled connection (no bytes taken, or no
  // response after the last byte) is aborted after stallMs() so the job resumes instead of holding the queue for hours.
  const stall = new AbortController();
  let timer = null;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), stallMs()); };
  const file = fs.createReadStream(path, { start: offset, end: size - 1 });
  const progress = new Transform({ transform(chunk, enc, cb) { arm(); cb(null, chunk); } });
  file.on('error', (e) => progress.destroy(e));
  file.pipe(progress);
  const body = Readable.toWeb(progress);
  const headers = { authorization: `Bearer ${accessToken}`, 'content-type': mime, 'content-length': String(len) };
  if (offset > 0) headers['content-range'] = `bytes ${offset}-${size - 1}/${size}`;
  arm();
  try {
    const res = await call(sessionUri, { method: 'PUT', headers, body, duplex: 'half' }, 6 * 60 * 60 * 1000, stall.signal);
    clearTimeout(timer);
    if (res.status === 200 || res.status === 201) return { done: true, video: await res.json() };
    if (res.status === 308) return { done: false };
    throw await readError(res);
  } finally {
    clearTimeout(timer);
    file.destroy();
    progress.destroy();
  }
}
