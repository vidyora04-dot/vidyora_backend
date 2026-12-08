import * as service from './youtube.service.js';
import { ok } from '../../utils/response.js';
import { audit } from '../../utils/audit.js';

export const status = (req, res) => ok(res, service.status(req));

export function setConfig(req, res) {
  service.setConfig(req.body);
  // Never log or echo the secret.
  audit(req, 'youtube.config', 'youtube', null, { client_id: req.body.client_id, secret_changed: req.body.client_secret !== undefined });
  return ok(res, service.status(req));
}

export function connect(req, res) {
  const url = service.beginConnect(req);
  audit(req, 'youtube.connect.start', 'youtube');
  if (req.valid.query.format === 'json') return ok(res, { auth_url: url });
  return res.redirect(302, url);
}

export async function callback(req, res) {
  const out = await service.finishConnect(req, req.valid.query);
  audit(req, out.ok ? 'youtube.connect' : 'youtube.connect.failed', 'youtube', null, out.ok ? { channel_id: out.channel.id, channel_title: out.channel.title } : { reason: out.reason });
  res.set('Referrer-Policy', 'no-referrer'); // the callback URL carries the one-time code
  return res.redirect(302, out.redirect);
}

export async function disconnect(req, res) {
  const out = await service.disconnect();
  audit(req, 'youtube.disconnect', 'youtube', null, out);
  return ok(res, { ...service.status(req), revoked: out.revoked });
}

export function publish(req, res) {
  const r = service.requestPublish(req.user, req.valid.params.id, req.body);
  audit(req, 'recording.publish', 'recording', r.id, { privacy: req.body.privacy, checklist: req.body.checklist });
  return ok(res, r, undefined, 202);
}

export const publicVideos = (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  return ok(res, service.publicVideos());
};
