// §38 meeting-provider credentials: encrypted at rest (AES-256-GCM, AAD integration:<provider>:<field>), write-only
// secrets, cached access tokens, connection tests, Google OAuth (state + PKCE, single use, 10 min), disconnect, settings.
import crypto from 'node:crypto';
import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { encrypt, decrypt, sha256, randomToken } from '../../utils/crypto.js';
import { nowIso } from '../../utils/sql.js';
import * as zoom from './providers/zoom.js';
import * as google from './providers/google.js';
import * as teams from './providers/teams.js';

export const PROVIDERS = { zoom, google_meet: google, teams };
export const PROVIDER_KEYS = Object.keys(PROVIDERS);
export const providerName = (p) => PROVIDERS[p]?.NAME || p;
export const PORTAL_PAGE = '/portal/admin/integrations';
export const STATE_TTL_MS = 10 * 60 * 1000;

const aad = (p, field) => `integration:${p}:${field}`;
const row = (p) => db.prepare('SELECT * FROM meeting_integrations WHERE provider = ?').get(p) || null;
const ensureRow = (p) => db.prepare('INSERT OR IGNORE INTO meeting_integrations (provider) VALUES (?)').run(p);

export function assertProvider(p) {
  if (!PROVIDERS[p]) throw ApiError.notFound('Integration');
  return p;
}

function originFor(req) {
  const fixed = String(process.env.PUBLIC_ORIGIN || '').split(',')[0].trim().replace(/\/+$/, '');
  if (fixed) return fixed;
  if (process.env.NODE_ENV === 'production') {
    const allowed = String(process.env.ALLOWED_ORIGINS || '').split(',')[0].trim().replace(/\/+$/, '');
    if (allowed) return allowed;
  }
  return `${req.protocol}://${req.get('host')}`;
}
export const googleRedirectUri = (req) => `${originFor(req)}/api/v1/integrations/google_meet/callback`;
export const zoomWebhookUrl = (req) => `${originFor(req)}/api/v1/integrations/zoom/webhook`;

const isConfigured = (p, r) => {
  if (!r?.client_id || !r.client_secret_enc) return false;
  if (p === 'zoom') return !!(r.account_id && r.host_user);
  if (p === 'teams') return !!(r.tenant_id && r.host_user);
  return true;
};
const isConnected = (p, r) => isConfigured(p, r) && (p === 'google_meet' ? !!r.refresh_token_enc : !!r.enabled);

/** True when classes may use this provider. */
export const connected = (p) => isConnected(p, row(p));

function stats(p) {
  const r = db.prepare(`SELECT
      SUM(CASE WHEN sync_status IN ('synced','pending') AND class_id IS NOT NULL AND sync_action <> 'delete' THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN sync_status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN sync_status = 'failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN recording_status IN ('waiting','importing') THEN 1 ELSE 0 END) AS waiting,
      SUM(CASE WHEN recording_status = 'failed' THEN 1 ELSE 0 END) AS import_failed,
      SUM(CASE WHEN recording_status = 'imported' THEN 1 ELSE 0 END) AS imported
    FROM class_meetings WHERE provider = ?`).get(p);
  return {
    meetings_active: r.active || 0, meetings_pending: r.pending || 0, meetings_failed: r.failed || 0,
    imports_waiting: r.waiting || 0, imports_failed: r.import_failed || 0, imported: r.imported || 0,
  };
}

/** Public (super-admin) status of one provider — never any secret, only has_* flags. */
export function status(p) {
  const r = row(p) || {};
  const out = {
    provider: p, name: providerName(p),
    configured: isConfigured(p, r), connected: isConnected(p, r),
    client_id: r.client_id ?? null, has_client_secret: !!r.client_secret_enc,
    connected_account: isConnected(p, r) ? (r.connected_account ?? null) : null,
    connected_at: isConnected(p, r) ? (r.connected_at ?? null) : null,
    last_test_at: r.last_test_at ?? null, last_test_ok: r.last_test_ok == null ? null : !!r.last_test_ok, last_error: r.last_error ?? null,
    scopes: PROVIDERS[p].SCOPES,
    stats: stats(p),
  };
  if (p === 'zoom') Object.assign(out, { account_id: r.account_id ?? null, host_user: r.host_user ?? null, has_webhook_secret: !!r.webhook_secret_enc });
  if (p === 'teams') Object.assign(out, { tenant_id: r.tenant_id ?? null, organizer: r.host_user ?? null });
  return out;
}

export function settings() {
  const get = (k, d) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? d;
  const yt = get('integrations_auto_youtube', 'off');
  return { auto_import_recordings: get('integrations_auto_import', '1') !== '0', auto_youtube_privacy: ['private', 'unlisted'].includes(yt) ? yt : 'off' };
}

export function updateSettings(d) {
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  if (d.auto_import_recordings !== undefined) up.run('integrations_auto_import', d.auto_import_recordings ? '1' : '0');
  if (d.auto_youtube_privacy !== undefined) up.run('integrations_auto_youtube', d.auto_youtube_privacy);
  return settings();
}

export const overview = (req) => ({
  providers: PROVIDER_KEYS.map(status),
  settings: settings(),
  google_redirect_uri: googleRedirectUri(req),
  zoom_webhook_url: zoomWebhookUrl(req),
});

/** For the class form: every place a class can happen + whether it is usable now. */
export const available = () => [
  { provider: 'vidyora_live', name: 'VIDYORA Live', connected: true },
  ...PROVIDER_KEYS.map((p) => ({ provider: p, name: providerName(p), connected: connected(p) })),
  { provider: 'external', name: 'Other link', connected: true },
];

const TOKEN_COLS = 'access_token_enc = NULL, access_token_expires_at = NULL';

/** PUT /integrations/:provider/config. Returns {fields_changed, secret_changed} for the audit (no values). */
export function setConfig(p, d) {
  ensureRow(p);
  const r = row(p);
  const identity = { zoom: ['account_id', 'client_id'], google_meet: ['client_id'], teams: ['tenant_id', 'client_id'] }[p];
  const map = { account_id: 'account_id', tenant_id: 'tenant_id', client_id: 'client_id', host_user: 'host_user', organizer: 'host_user' };
  const set = {};
  const changed = [];
  for (const [k, col] of Object.entries(map)) {
    if (d[k] === undefined) continue;
    if (d[k] !== r[col]) changed.push(k);
    set[col] = d[k];
  }
  const secretChanged = d.client_secret !== undefined;
  if (secretChanged) set.client_secret_enc = encrypt(d.client_secret, aad(p, 'client_secret'));
  else if (!r.client_secret_enc) throw ApiError.validation('client_secret is required', [{ field: 'client_secret', message: 'Required' }]);
  if (p === 'zoom' && d.webhook_secret !== undefined) {
    set.webhook_secret_enc = d.webhook_secret === null ? null : encrypt(d.webhook_secret, aad(p, 'webhook_secret'));
    changed.push('webhook_secret');
  }
  const identityChanged = identity.some((k) => changed.includes(k) && r[k] != null);
  const drop = identityChanged || secretChanged || changed.includes('host_user') || changed.includes('organizer');
  const cols = Object.keys(set);
  db.prepare(`UPDATE meeting_integrations SET ${cols.map((c) => `${c} = ?`).join(', ')}, ${TOKEN_COLS}, updated_at = ?
              ${drop && p !== 'google_meet' ? ', enabled = 0' : ''}
              ${identityChanged && p === 'google_meet' ? ', refresh_token_enc = NULL, connected_account = NULL, connected_at = NULL' : ''}
              WHERE provider = ?`).run(...Object.values(set), nowIso(), p);
  return { fields_changed: changed, secret_changed: secretChanged, disconnected: identityChanged };
}

function creds(p) {
  const r = row(p);
  if (!isConfigured(p, r)) throw ApiError.conflict(`${providerName(p)} is not set up yet: save its credentials first`);
  return {
    account_id: r.account_id, tenant_id: r.tenant_id, client_id: r.client_id, host_user: r.host_user,
    client_secret: decrypt(r.client_secret_enc, aad(p, 'client_secret')),
    refresh_token: r.refresh_token_enc ? decrypt(r.refresh_token_enc, aad(p, 'refresh_token')) : null,
    connected_account: r.connected_account,
  };
}

/** Provider call context: { creds, token() } — token() returns a cached access token, refreshed ≥ 60 s before expiry. */
export function context(p) {
  const c = creds(p);
  let memo = null;
  return {
    creds: c,
    async token() {
      if (memo) return memo;
      const r = row(p);
      if (r.access_token_enc && r.access_token_expires_at && Date.parse(r.access_token_expires_at) - Date.now() > 60_000) {
        memo = decrypt(r.access_token_enc, aad(p, 'access_token'));
        return memo;
      }
      const t = await PROVIDERS[p].fetchToken(c);
      db.prepare(`UPDATE meeting_integrations SET access_token_enc = ?, access_token_expires_at = ?,
                  refresh_token_enc = COALESCE(?, refresh_token_enc), updated_at = ? WHERE provider = ?`)
        .run(encrypt(t.access_token, aad(p, 'access_token')), new Date(Date.now() + t.expires_in * 1000).toISOString(),
          t.refresh_token ? encrypt(t.refresh_token, aad(p, 'refresh_token')) : null, nowIso(), p);
      memo = t.access_token;
      return memo;
    },
  };
}

/** Plain-English hints for common failures (no secrets: messages come from status codes / provider error text). */
function hint(p, err) {
  const s = err?.status;
  if (err?.code === 'not_connected') return 'Click “Connect with Google” and sign in with the Workspace account first.';
  if (s === 400 || s === 401) {
    return { zoom: 'Zoom rejected the Account ID / Client ID / Client secret. Copy them again from the Zoom app’s “App Credentials” page and make sure the app is activated.',
      google_meet: 'Google rejected the connection. Reconnect the Google account; check the client ID and secret.',
      teams: 'Microsoft rejected the Tenant ID / Client ID / Client secret. Use the secret “Value” (not the Secret ID) and check it has not expired.' }[p];
  }
  if (s === 403) {
    return { zoom: 'Zoom refused: add the scopes meeting:read:admin, meeting:write:admin, recording:read:admin, report:read:admin to the app.',
      google_meet: 'Google refused: enable the Google Calendar API, Google Drive API and Google Meet REST API in the Cloud project.',
      teams: 'Microsoft refused: grant admin consent for the app permissions and the Teams application access policy for the organiser.' }[p];
  }
  if (s === 404) {
    return { zoom: 'Zoom could not find the host user. Use the email of a licensed user in this Zoom account.',
      google_meet: 'Google could not find the calendar.', teams: 'Microsoft could not find the organiser. Use the user’s Object ID from Entra ID → Users.' }[p];
  }
  return null;
}

export async function testConnection(p) {
  creds(p); // 409 when not configured
  const now = nowIso();
  try {
    const out = await PROVIDERS[p].test(context(p));
    db.prepare(`UPDATE meeting_integrations SET last_test_at = ?, last_test_ok = 1, last_error = NULL,
                ${p === 'google_meet' ? '' : 'enabled = 1, connected_at = COALESCE(CASE WHEN enabled = 1 THEN connected_at END, ?), connected_account = ?,'} updated_at = ? WHERE provider = ?`)
      .run(...(p === 'google_meet' ? [now, now, p] : [now, now, out?.account ?? null, now, p]));
    return { ok: true, message: `${providerName(p)} is connected and working.` };
  } catch (err) {
    const msg = String(err?.message || 'Connection failed').slice(0, 300);
    const help = hint(p, err);
    db.prepare('UPDATE meeting_integrations SET last_test_at = ?, last_test_ok = 0, last_error = ?, updated_at = ? WHERE provider = ?').run(now, msg, now, p);
    return { ok: false, message: help ? `${msg}. ${help}` : msg };
  }
}

export function markConnected(p, connectedBy) {
  db.prepare('UPDATE meeting_integrations SET connected_by = ? WHERE provider = ?').run(connectedBy, p);
}

// ---------- Google OAuth ----------
export function beginGoogleConnect(req) {
  const r = row('google_meet');
  if (!isConfigured('google_meet', r)) throw ApiError.conflict('Google Meet is not set up yet: save the OAuth client ID and secret first');
  const state = randomToken(32);
  const verifier = randomToken(48);
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const redirectUri = googleRedirectUri(req);
  db.prepare("DELETE FROM oauth_states WHERE expires_at < ? OR (user_id = ? AND provider = 'google_meet')").run(nowIso(), req.user.id);
  db.prepare(`INSERT INTO oauth_states (provider, state_hash, code_verifier_enc, redirect_uri, user_id, expires_at)
              VALUES ('google_meet', ?, ?, ?, ?, ?)`).run(sha256(state), encrypt(verifier, 'oauth.code_verifier'), redirectUri, req.user.id,
    new Date(Date.now() + STATE_TTL_MS).toISOString());
  return google.authorizationUrl({ clientId: r.client_id, redirectUri, state, codeChallenge: challenge });
}

function consumeState(state, userId) {
  if (typeof state !== 'string' || state.length < 20 || state.length > 200) return null;
  const st = db.prepare("SELECT * FROM oauth_states WHERE state_hash = ? AND provider = 'google_meet'").get(sha256(state));
  if (!st) return null;
  db.prepare('DELETE FROM oauth_states WHERE id = ?').run(st.id); // single use, even when invalid below
  if (st.user_id !== userId || Date.parse(st.expires_at) < Date.now()) return null;
  return st;
}

export async function finishGoogleConnect(req, { code, state, error }) {
  const fail = (reason) => ({ redirect: `${PORTAL_PAGE}?error=${encodeURIComponent(reason)}`, ok: false, reason });
  const st = consumeState(state, req.user.id);
  if (!st) return fail('invalid_state');
  if (error) return fail(error === 'access_denied' ? 'access_denied' : 'google_error');
  if (typeof code !== 'string' || !code || code.length > 2000) return fail('missing_code');
  try {
    const c = creds('google_meet');
    const tok = await google.exchangeCode({ clientId: c.client_id, clientSecret: c.client_secret, code, redirectUri: st.redirect_uri, codeVerifier: decrypt(st.code_verifier_enc, 'oauth.code_verifier') });
    if (!tok.refresh_token) return fail('no_refresh_token');
    const email = google.emailFromIdToken(tok.id_token);
    const now = nowIso();
    db.prepare(`UPDATE meeting_integrations SET refresh_token_enc = ?, access_token_enc = ?, access_token_expires_at = ?, scope = ?,
                connected_account = ?, connected_at = ?, connected_by = ?, enabled = 1, last_error = NULL, updated_at = ? WHERE provider = 'google_meet'`)
      .run(encrypt(tok.refresh_token, aad('google_meet', 'refresh_token')), encrypt(tok.access_token, aad('google_meet', 'access_token')),
        new Date(Date.now() + (Number(tok.expires_in) || 3600) * 1000).toISOString(), String(tok.scope || '').slice(0, 500), email, now, req.user.id, now);
    return { redirect: `${PORTAL_PAGE}?connected=google_meet`, ok: true, account: email };
  } catch {
    return fail('token_exchange_failed');
  }
}

/** Drop credentials (zoom/teams) or tokens (google, revoked best effort). Meetings already made stay at the provider. */
export async function disconnect(p) {
  const r = row(p);
  if (!r) return { was_connected: false, revoked: false };
  const was = isConnected(p, r);
  let revoked = false;
  if (p === 'google_meet') {
    if (r.refresh_token_enc) {
      try { revoked = await google.revoke(decrypt(r.refresh_token_enc, aad(p, 'refresh_token'))); } catch { revoked = false; }
    }
    db.prepare(`UPDATE meeting_integrations SET refresh_token_enc = NULL, ${TOKEN_COLS}, scope = NULL, connected_account = NULL,
                connected_at = NULL, connected_by = NULL, enabled = 0, updated_at = ? WHERE provider = ?`).run(nowIso(), p);
  } else {
    db.prepare(`UPDATE meeting_integrations SET client_secret_enc = NULL, webhook_secret_enc = NULL, ${TOKEN_COLS}, enabled = 0,
                connected_account = NULL, connected_at = NULL, connected_by = NULL, last_test_ok = NULL, updated_at = ? WHERE provider = ?`).run(nowIso(), p);
  }
  return { was_connected: was, revoked };
}

/** Zoom webhook secret (plaintext) or null. */
export function zoomWebhookSecret() {
  const r = row('zoom');
  return r?.webhook_secret_enc ? decrypt(r.webhook_secret_enc, aad('zoom', 'webhook_secret')) : null;
}
