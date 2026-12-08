import * as service from './notifications.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';

export function list(req, res) {
  const { rows, meta } = service.list(req.user.id, req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const read = (req, res) => ok(res, service.markRead(req.user.id, req.valid.params.id));
export const readAll = (req, res) => ok(res, service.markAllRead(req.user.id));

export function broadcast(req, res) {
  const r = service.broadcast(req.user, req.body);
  audit(req, 'notification.broadcast', 'batch', r.batch_id, { audience: r.audience, title: req.body.title, recipients: r.recipients });
  return created(res, r);
}
