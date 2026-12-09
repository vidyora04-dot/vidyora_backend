// §35.4 tracked sessions. Each sign-in creates a `sessions` row; the vid_token JWT carries its id (`sid`) and
// authenticate() requires a live row. IPs are truncated (/24, /48) and only a user-agent summary is stored.
import net from 'node:net';
import jwt from 'jsonwebtoken';
import { db } from '../../db/connection.js';
import { config } from '../../config/env.js';
import { ApiError } from '../../utils/ApiError.js';

export const TOUCH_MS = 60_000;
const PURGE_AFTER_MS = 30 * 86_400_000;
export const AUTH_METHODS = ['password', 'password+totp', 'password+recovery', 'register'];

/** IPv4 → a.b.c.0/24, IPv6 → first 48 bits ::/48 (IPv4-mapped IPv6 is treated as IPv4). */
export function truncateIp(ip) {
  if (!ip) return null;
  let s = String(ip).trim();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (mapped) s = mapped[1];
  if (net.isIPv4(s)) return `${s.split('.').slice(0, 3).join('.')}.0/24`;
  if (net.isIPv6(s)) {
    const [head, tail = ''] = s.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
    return `${full.slice(0, 3).map((x) => (x || '0').toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/48`;
  }
  return null;
}

/** "Chrome on Android" style summary; the raw header is never stored. */
export function summarizeUserAgent(ua) {
  const s = String(ua || '');
  if (!s) return 'Unknown device';
  let browser = 'Browser';
  if (/Edg(e|A|iOS)?\//.test(s)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(s)) browser = 'Opera';
  else if (/SamsungBrowser\//.test(s)) browser = 'Samsung Internet';
  else if (/Firefox\/|FxiOS\//.test(s)) browser = 'Firefox';
  else if (/Chrome\/|CriOS\//.test(s)) browser = 'Chrome';
  else if (/Safari\//.test(s) && /Version\//.test(s)) browser = 'Safari';
  else if (/curl\//i.test(s)) browser = 'curl';
  else if (/node|undici/i.test(s)) browser = 'API client';
  let os = '';
  if (/Android/.test(s)) os = 'Android';
  else if (/iPhone|iPad|iPod/.test(s)) os = 'iOS';
  else if (/CrOS/.test(s)) os = 'ChromeOS';
  else if (/Windows/.test(s)) os = 'Windows';
  else if (/Mac OS X|Macintosh/.test(s)) os = 'macOS';
  else if (/Linux/.test(s)) os = 'Linux';
  return os ? `${browser} on ${os}` : browser;
}

const nowIso = () => new Date().toISOString();

/** Creates the session row + vid_token cookie. Returns the session id. */
export function issueSession(req, res, user, method = 'password') {
  const now = nowIso();
  const tv = db.prepare('SELECT token_version FROM users WHERE id = ?').get(user.id)?.token_version ?? 0;
  const sid = Number(db.prepare(`INSERT INTO sessions (user_id, token_version, created_at, last_seen_at, expires_at, ip, user_agent, auth_method)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(user.id, tv, now, now, now, truncateIp(req.ip), summarizeUserAgent(req.get?.('user-agent')),
    AUTH_METHODS.includes(method) ? method : 'password').lastInsertRowid);
  const exp = setCookie(res, user, sid, tv);
  db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(exp, sid);
  return sid;
}

/** Re-issues the cookie for the current session after a token_version bump (change-password). */
export function reissueCurrent(res, user, sid) {
  const tv = db.prepare('SELECT token_version FROM users WHERE id = ?').get(user.id)?.token_version ?? 0;
  const exp = setCookie(res, user, sid, tv);
  db.prepare('UPDATE sessions SET token_version = ?, expires_at = ? WHERE id = ? AND user_id = ?').run(tv, exp, sid, user.id);
}

function setCookie(res, user, sid, tv) {
  const token = jwt.sign({ sub: user.id, role: user.role, tv, sid }, config.jwt.secret, { algorithm: 'HS256', expiresIn: config.jwt.expiresIn });
  const { exp } = jwt.decode(token);
  const expires = new Date(exp * 1000);
  res.cookie(config.cookieName, token, { httpOnly: true, sameSite: 'lax', secure: config.isProd, path: '/', expires });
  return expires.toISOString();
}

/** Live row for (sid, user) or null. Refreshes last_seen_at/ip at most once per TOUCH_MS. */
export function liveSession(sid, user, ip) {
  if (!Number.isInteger(sid) || sid <= 0) return null;
  const s = db.prepare('SELECT id, user_id, token_version, expires_at, revoked_at, last_seen_at FROM sessions WHERE id = ?').get(sid);
  if (!s || s.user_id !== user.id || s.revoked_at || Date.parse(s.expires_at) <= Date.now() || s.token_version !== user.tokenVersion) return null;
  if (Date.now() - Date.parse(s.last_seen_at) > TOUCH_MS) {
    try { db.prepare('UPDATE sessions SET last_seen_at = ?, ip = COALESCE(?, ip) WHERE id = ?').run(nowIso(), truncateIp(ip), sid); } catch { /* busy: next request */ }
  }
  return s;
}

const ACTIVE = `s.revoked_at IS NULL AND s.expires_at > ? AND s.token_version = (SELECT token_version FROM users WHERE id = s.user_id)`;

export function listActive(userId, currentSid = null) {
  return db.prepare(`SELECT s.id, s.created_at, s.last_seen_at, s.expires_at, s.ip, s.user_agent, s.auth_method
    FROM sessions s WHERE s.user_id = ? AND ${ACTIVE} ORDER BY s.last_seen_at DESC, s.id DESC`).all(userId, nowIso())
    .map((r) => ({ ...r, current: r.id === currentSid }));
}

/** Revokes one active session of userId; 404 for unknown/foreign/inactive ids. */
export function revokeOne(userId, sid, reason) {
  const r = db.prepare(`UPDATE sessions SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND user_id = ? AND id IN
    (SELECT s.id FROM sessions s WHERE s.user_id = ? AND ${ACTIVE})`).run(nowIso(), reason, sid, userId, userId, nowIso());
  if (!r.changes) throw ApiError.notFound('Session');
  return sid;
}

/** Revokes every active session of userId except `exceptSid` (null = all). Returns the count. */
export function revokeAll(userId, reason, exceptSid = null) {
  return Number(db.prepare(`UPDATE sessions SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND id <> ? AND id IN
    (SELECT s.id FROM sessions s WHERE s.user_id = ? AND ${ACTIVE})`).run(nowIso(), reason, userId, exceptSid ?? -1, userId, nowIso()).changes);
}

/** Drops this user's sessions/challenges that ended more than 30 days ago (called at login). */
export function purgeOld(userId) {
  const cutoff = new Date(Date.now() - PURGE_AFTER_MS).toISOString();
  try {
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND (expires_at < ? OR revoked_at < ?)').run(userId, cutoff, cutoff);
    db.prepare('DELETE FROM twofa_challenges WHERE user_id = ? AND expires_at < ?').run(userId, nowIso());
  } catch { /* best effort */ }
}
