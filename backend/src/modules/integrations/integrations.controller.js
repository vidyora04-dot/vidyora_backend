import { ok } from '../../utils/response.js';
import { audit } from '../../utils/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { validateBody } from './validate-body.js';
import * as svc from './integrations.service.js';
import * as meetings from './meetings.service.js';
import * as imports from './imports.service.js';
import { configSchemas } from './integrations.schemas.js';
import { findClass } from '../classes/classes.service.js';
import { assertBatchAccess } from '../../utils/scope.js';

// ---------- super admin ----------
export const overview = (req, res) => ok(res, svc.overview(req));
export const one = (req, res) => ok(res, svc.status(req.valid.params.provider));

export function setConfig(req, res) {
  const p = req.valid.params.provider;
  const body = validateBody(configSchemas[p], req.body);
  const out = svc.setConfig(p, body);
  // Never log or echo secrets: only which fields changed.
  audit(req, 'integration.config', 'integration', null, { provider: p, ...out });
  return ok(res, svc.status(p));
}

export async function test(req, res) {
  const p = req.valid.params.provider;
  const out = await svc.testConnection(p);
  audit(req, 'integration.test', 'integration', null, { provider: p, ok: out.ok });
  return ok(res, { ...out, provider: svc.status(p) });
}

export async function disconnect(req, res) {
  const p = req.valid.params.provider;
  const out = await svc.disconnect(p);
  audit(req, 'integration.disconnect', 'integration', null, { provider: p, ...out });
  return ok(res, { ...svc.status(p), revoked: out.revoked });
}

export function updateSettings(req, res) {
  const s = svc.updateSettings(req.body);
  audit(req, 'integration.settings', 'integration', null, s);
  return ok(res, s);
}

export function googleConnect(req, res) {
  const url = svc.beginGoogleConnect(req);
  audit(req, 'integration.connect.start', 'integration', null, { provider: 'google_meet' });
  if (req.valid.query.format === 'json') return ok(res, { auth_url: url });
  return res.redirect(302, url);
}

export async function googleCallback(req, res) {
  const out = await svc.finishGoogleConnect(req, req.valid.query);
  audit(req, out.ok ? 'integration.connect' : 'integration.connect.failed', 'integration', null,
    out.ok ? { provider: 'google_meet', account: out.account } : { provider: 'google_meet', reason: out.reason });
  res.set('Referrer-Policy', 'no-referrer'); // the callback URL carries the one-time code
  return res.redirect(302, out.redirect);
}

// ---------- classes ----------
export const available = (req, res) => ok(res, svc.available());

function scopedClass(req) {
  const c = findClass(req.valid.params.id);
  assertBatchAccess(req.user, c);
  return c;
}

export function classMeeting(req, res) {
  const c = scopedClass(req);
  return ok(res, meetings.meetingFor(c.id));
}

export function retry(req, res) {
  const c = scopedClass(req);
  const m = meetings.retry(c.id);
  audit(req, 'class.meeting.retry', 'class', c.id, { provider: m.provider });
  return ok(res, m, undefined, 202);
}

export async function host(req, res) {
  const c = scopedClass(req);
  const out = await meetings.hostLink(c.id);
  audit(req, 'class.meeting.host_link', 'class', c.id, { provider: out.provider }); // never the link itself
  return ok(res, out);
}

export function recordingCheck(req, res) {
  const c = scopedClass(req);
  const out = imports.checkNow(c.id);
  audit(req, 'class.meeting.recording_check', 'class', c.id);
  return ok(res, out, undefined, 202);
}

export async function participants(req, res) {
  const c = scopedClass(req);
  return ok(res, await meetings.participantsFor(c.id, c.batch_id));
}

// ---------- Zoom webhook (public, signature-verified) ----------
export function zoomWebhook(req, res) {
  let secret = null;
  try { secret = svc.zoomWebhookSecret(); } catch { secret = null; }
  const out = imports.zoomWebhook(secret, req.headers, req.rawBody, req.body);
  if (out.status === 404) throw ApiError.notFound('Webhook');
  if (out.status === 401) throw ApiError.unauthenticated('Invalid webhook signature');
  if (out.raw) return res.status(200).json(out.body); // Zoom expects the bare {plainToken, encryptedToken}
  return ok(res, out.body);
}
