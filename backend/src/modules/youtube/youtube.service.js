// YouTube channel connection (§24): OAuth 2.0 (state + PKCE, single use, 10 min), AES-256-GCM secrets at rest,
// token refresh, revoke on disconnect, resumable uploads through the in-process job queue, public videos.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { encrypt, decrypt, sha256, randomToken } from '../../utils/crypto.js';
import { enqueue } from '../../utils/jobs.js';
import { isPrimary } from '../../utils/instance.js';
import { nowIso } from '../../utils/sql.js';
import { notify } from '../notifications/notifications.service.js';
import { findRaw, shape as shapeRecording, staffCanSee } from '../recordings/recordings.service.js';
import { resolveRecording } from '../recordings/recordings.storage.js';
import * as google from './youtube.client.js';

export const STATE_TTL_MS = 10 * 60 * 1000;
const CTX = { secret: 'youtube.client_secret', refresh: 'youtube.refresh_token', access: 'youtube.access_token', verifier: 'oauth.code_verifier' };
export const PORTAL_PAGE = '/portal/admin/youtube.html';

const account = () => db.prepare('SELECT * FROM youtube_account WHERE id = 1').get() || null;

function ensureRow() {
  db.prepare('INSERT OR IGNORE INTO youtube_account (id) VALUES (1)').run();
}

/** Redirect URI registered in Google Cloud: env PUBLIC_ORIGIN wins (e.g. https://vidyora.example), else this request's origin. */
export function redirectUriFor(req) {
  const fixed = String(process.env.PUBLIC_ORIGIN || '').split(',')[0].trim().replace(/\/+$/, '');
  const origin = fixed || `${req.protocol}://${req.get('host')}`;
  return `${origin}/api/v1/youtube/callback`;
}

export function isConnected() {
  const a = account();
  return !!(a?.refresh_token_enc && a?.channel_id);
}

export function status(req) {
  const a = account();
  const connected = !!(a?.refresh_token_enc && a?.channel_id);
  return {
    configured: !!(a?.client_id && a?.client_secret_enc),
    connected,
    client_id: a?.client_id ?? null,
    has_client_secret: !!a?.client_secret_enc,
    channel: connected ? { id: a.channel_id, title: a.channel_title, thumbnail_url: a.channel_thumbnail_url } : null,
    connected_at: connected ? a.connected_at : null,
    redirect_uri: redirectUriFor(req),
    queue: db.prepare(`SELECT COUNT(*) AS n FROM recordings WHERE youtube_status IN ('queued','uploading') AND deleted_at IS NULL`).get().n,
  };
}

/** PUT /youtube/config — the client secret is write-only (stored encrypted, never returned). */
export function setConfig(d) {
  ensureRow();
  const a = account();
  const now = nowIso();
  transaction(() => {
    if (a.client_id && a.client_id !== d.client_id) {
      // Tokens belong to the old OAuth client: drop them (cannot be revoked without the old secret's client).
      db.prepare(`UPDATE youtube_account SET refresh_token_enc = NULL, access_token_enc = NULL, access_token_expires_at = NULL, scope = NULL,
                  channel_id = NULL, channel_title = NULL, channel_thumbnail_url = NULL, connected_at = NULL, connected_by = NULL WHERE id = 1`).run();
    }
    const secret = d.client_secret !== undefined ? encrypt(d.client_secret, CTX.secret) : a.client_secret_enc;
    if (!secret) throw ApiError.validation('client_secret is required', [{ field: 'client_secret', message: 'Required' }]);
    db.prepare('UPDATE youtube_account SET client_id = ?, client_secret_enc = ?, updated_at = ? WHERE id = 1').run(d.client_id, secret, now);
  });
}

function clientCreds() {
  const a = account();
  if (!a?.client_id || !a?.client_secret_enc) throw ApiError.conflict('YouTube is not configured yet: save the OAuth client ID and secret first');
  return { clientId: a.client_id, clientSecret: decrypt(a.client_secret_enc, CTX.secret) };
}

/** GET /youtube/connect → Google consent URL with single-use state + PKCE (S256), valid 10 minutes. */
export function beginConnect(req) {
  const { clientId } = clientCreds();
  const state = randomToken(32);
  const verifier = randomToken(48); // 64 chars, within RFC 7636's 43..128
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const redirectUri = redirectUriFor(req);
  db.prepare('DELETE FROM oauth_states WHERE expires_at < ? OR user_id = ?').run(nowIso(), req.user.id);
  db.prepare(`INSERT INTO oauth_states (provider, state_hash, code_verifier_enc, redirect_uri, user_id, expires_at)
              VALUES ('youtube', ?, ?, ?, ?, ?)`).run(sha256(state), encrypt(verifier, CTX.verifier), redirectUri, req.user.id,
    new Date(Date.now() + STATE_TTL_MS).toISOString());
  return google.authorizationUrl({ clientId, redirectUri, state, codeChallenge: challenge });
}

/** Consume (delete) a state row. Returns it only when it exists, is unexpired and belongs to this user. */
function consumeState(state, userId) {
  if (typeof state !== 'string' || state.length < 20 || state.length > 200) return null;
  const row = db.prepare("SELECT * FROM oauth_states WHERE state_hash = ? AND provider = 'youtube'").get(sha256(state));
  if (!row) return null;
  db.prepare('DELETE FROM oauth_states WHERE id = ?').run(row.id); // single use, even when invalid below
  if (row.user_id !== userId || Date.parse(row.expires_at) < Date.now()) return null;
  return row;
}

/** GET /youtube/callback — returns the portal redirect target. Never throws to the browser. */
export async function finishConnect(req, { code, state, error }) {
  const fail = (reason) => `${PORTAL_PAGE}?error=${encodeURIComponent(reason)}`;
  const row = consumeState(state, req.user.id);
  if (!row) return { redirect: fail('invalid_state'), ok: false, reason: 'invalid_state' };
  if (error) return { redirect: fail(error === 'access_denied' ? 'access_denied' : 'google_error'), ok: false, reason: 'google_error' };
  if (typeof code !== 'string' || !code || code.length > 2000) return { redirect: fail('missing_code'), ok: false, reason: 'missing_code' };
  try {
    const { clientId, clientSecret } = clientCreds();
    const tok = await google.exchangeCode({ clientId, clientSecret, code, redirectUri: row.redirect_uri, codeVerifier: decrypt(row.code_verifier_enc, CTX.verifier) });
    if (!tok.refresh_token) return { redirect: fail('no_refresh_token'), ok: false, reason: 'no_refresh_token' };
    const channel = await google.myChannel(tok.access_token);
    const now = nowIso();
    db.prepare(`UPDATE youtube_account SET refresh_token_enc = ?, access_token_enc = ?, access_token_expires_at = ?, scope = ?,
                channel_id = ?, channel_title = ?, channel_thumbnail_url = ?, connected_at = ?, connected_by = ?, updated_at = ? WHERE id = 1`)
      .run(encrypt(tok.refresh_token, CTX.refresh), encrypt(tok.access_token, CTX.access),
        new Date(Date.now() + (Number(tok.expires_in) || 3600) * 1000).toISOString(), String(tok.scope || '').slice(0, 500),
        channel.id, channel.title, channel.thumbnail_url, now, req.user.id, now);
    return { redirect: `${PORTAL_PAGE}?connected=1`, ok: true, channel };
  } catch (err) {
    const reason = err?.code === 'no_channel' ? 'no_channel' : 'token_exchange_failed';
    console.error('[youtube] connect failed:', err?.status || '', String(err?.code || err?.name || 'error'));
    return { redirect: fail(reason), ok: false, reason };
  }
}

/** POST /youtube/disconnect — revoke at Google (best effort) and delete tokens + channel. */
export async function disconnect() {
  const a = account();
  if (!a?.refresh_token_enc) return { revoked: false, was_connected: false };
  let revoked = false;
  try {
    revoked = await google.revokeToken(decrypt(a.refresh_token_enc, CTX.refresh));
  } catch { revoked = false; }
  db.prepare(`UPDATE youtube_account SET refresh_token_enc = NULL, access_token_enc = NULL, access_token_expires_at = NULL, scope = NULL,
              channel_id = NULL, channel_title = NULL, channel_thumbnail_url = NULL, connected_at = NULL, connected_by = NULL, updated_at = ? WHERE id = 1`)
    .run(nowIso());
  return { revoked, was_connected: true };
}

/** A valid access token (refreshed when it expires within 60 s). */
export async function accessToken() {
  const a = account();
  if (!a?.refresh_token_enc) throw new google.GoogleError('YouTube channel is not connected', { code: 'not_connected' });
  if (a.access_token_enc && a.access_token_expires_at && Date.parse(a.access_token_expires_at) - Date.now() > 60_000) {
    return decrypt(a.access_token_enc, CTX.access);
  }
  const { clientId, clientSecret } = clientCreds();
  const tok = await google.refreshAccessToken({ clientId, clientSecret, refreshToken: decrypt(a.refresh_token_enc, CTX.refresh) });
  db.prepare('UPDATE youtube_account SET access_token_enc = ?, access_token_expires_at = ?, refresh_token_enc = COALESCE(?, refresh_token_enc), updated_at = ? WHERE id = 1')
    .run(encrypt(tok.access_token, CTX.access), new Date(Date.now() + (Number(tok.expires_in) || 3600) * 1000).toISOString(),
      tok.refresh_token ? encrypt(tok.refresh_token, CTX.refresh) : null, nowIso());
  return tok.access_token;
}

// ---------- publishing ----------
export function requestPublish(user, id, d) {
  const r = findRaw(id);
  if (!staffCanSee(user, r)) throw ApiError.forbidden('You do not have access to this recording');
  if (r.status !== 'ready') throw ApiError.conflict('Only ready recordings can be published');
  if (!r.file_path) throw ApiError.conflict('Only recordings with a stored video file can be uploaded to YouTube');
  if (r.youtube_status === 'queued' || r.youtube_status === 'uploading') throw ApiError.conflict('This recording is already being uploaded');
  if (r.youtube_status === 'published' && r.youtube_video_id) throw ApiError.conflict('This recording is already on YouTube');
  if (!isConnected()) throw ApiError.conflict('Connect the YouTube channel first');
  db.prepare(`UPDATE recordings SET youtube_status = 'queued', youtube_privacy = ?, youtube_title = ?, youtube_description = ?,
              youtube_requested_by = ?, youtube_error = NULL, updated_at = ? WHERE id = ?`)
    .run(d.privacy, d.title, d.description ?? '', user.id, nowIso(), r.id);
  // §34 multi-instance: only the primary runs upload jobs. A worker just leaves the row 'queued'; the primary picks it
  // up (queueWaitingUploads, every YOUTUBE_PICKUP_MS). Running it here too would let a primary restart resume the same
  // upload a second time (duplicate video on the channel).
  if (isPrimary()) queueUpload(r.id);
  return shapeRecording(findRaw(r.id));
}

export const queueUpload = (recordingId) => enqueue('youtube.upload', () => runUpload(recordingId), { key: `yt:${recordingId}` });

const MAX_ATTEMPTS = 4;
const backoff = (attempt) => new Promise((res) => { setTimeout(res, (Number(process.env.YOUTUBE_RETRY_BASE_MS) || 2000) * attempt); });

/** The job: resumable upload with resume-on-error (queries the session for the committed offset). */
export async function runUpload(recordingId) {
  const r = db.prepare('SELECT * FROM recordings WHERE id = ?').get(recordingId);
  if (!r || r.deleted_at || !['queued', 'uploading'].includes(r.youtube_status)) return;
  const setStatus = (st, extra = {}) => {
    const cols = { youtube_status: st, updated_at: nowIso(), ...extra };
    db.prepare(`UPDATE recordings SET ${Object.keys(cols).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(cols), recordingId);
  };
  const failWith = (message) => {
    setStatus('failed', { youtube_error: String(message).slice(0, 300) });
    if (r.youtube_requested_by) {
      notify([r.youtube_requested_by], { type: 'youtube_failed', title: `YouTube upload failed: ${r.title}`, body: String(message).slice(0, 200), link: PORTAL_PAGE });
    }
  };

  const abs = r.file_path ? resolveRecording(r.file_path) : null;
  if (!abs || !fs.existsSync(abs)) return failWith('The recording file is missing');
  const size = fs.statSync(abs).size;
  setStatus('uploading', { youtube_error: null });

  let session = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const token = await accessToken();
      let offset = 0;
      if (!session) session = await google.startResumableUpload(token, { size, mime: r.mime || 'video/webm', title: r.youtube_title || r.title, description: r.youtube_description || '', privacy: r.youtube_privacy || 'private' });
      else {
        const st = await google.queryUploadStatus(token, session, size);
        if (st.done) { lastErr = null; return published(st.video); }
        offset = st.offset;
      }
      const res = await google.sendUploadBytes(token, session, { path: abs, size, mime: r.mime || 'video/webm', offset });
      if (res.done) return published(res.video);
      lastErr = new google.GoogleError('Upload incomplete', { retryable: true });
    } catch (err) {
      lastErr = err;
      if (err?.code === 'session_expired') session = null;
      else if (!err?.retryable) break;
    }
    if (attempt < MAX_ATTEMPTS) await backoff(attempt);
  }
  return failWith(lastErr?.message || 'Upload failed');

  function published(video) {
    if (!video?.id) return failWith('YouTube did not return a video id');
    setStatus('published', {
      youtube_video_id: String(video.id), youtube_url: `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}`,
      youtube_published_at: nowIso(), youtube_error: null,
    });
    if (r.youtube_requested_by) {
      notify([r.youtube_requested_by], { type: 'youtube_published', title: `Published on YouTube: ${r.youtube_title || r.title}`, body: `Privacy: ${r.youtube_privacy}`, link: PORTAL_PAGE });
    }
    return undefined;
  }
}

/** Primary, periodically: queue 'queued' uploads not yet in this process's job queue (enqueue de-duplicates by key). */
export function queueWaitingUploads() {
  const rows = db.prepare("SELECT id FROM recordings WHERE youtube_status = 'queued' AND deleted_at IS NULL").all();
  let n = 0;
  for (const r of rows) if (queueUpload(r.id)) n += 1;
  return n;
}

/** At boot: uploads that were queued/uploading when the server stopped start again (from the beginning). */
export function resumePendingUploads() {
  const rows = db.prepare("SELECT id FROM recordings WHERE youtube_status IN ('queued','uploading') AND deleted_at IS NULL").all();
  for (const r of rows) {
    db.prepare("UPDATE recordings SET youtube_status = 'queued' WHERE id = ?").run(r.id);
    queueUpload(r.id);
  }
  return rows.length;
}

// ---------- public ----------
/** 🌐 Public YouTube videos (recording visibility public + YouTube privacy public or a pasted link). No PII. */
export function publicVideos() {
  return db.prepare(`
    SELECT r.id, COALESCE(NULLIF(r.youtube_title, ''), r.title) AS title, COALESCE(NULLIF(r.youtube_description, ''), r.description) AS description,
           r.youtube_video_id, c.title AS course_title, cat.slug AS category_slug, s.name AS subject_name,
           COALESCE(r.youtube_published_at, r.recorded_at, r.created_at) AS published_at
    FROM recordings r JOIN courses c ON c.id = r.course_id JOIN categories cat ON cat.id = c.category_id
    LEFT JOIN subjects s ON s.id = r.subject_id
    WHERE r.deleted_at IS NULL AND r.visibility = 'public' AND r.youtube_video_id IS NOT NULL
      AND r.youtube_status = 'published' AND (r.youtube_privacy IS NULL OR r.youtube_privacy = 'public') AND c.is_active = 1
    ORDER BY published_at DESC LIMIT 100`).all().map((x) => ({ ...x }));
}
