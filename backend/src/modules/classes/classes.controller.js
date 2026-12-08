import * as service from './classes.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';

export function list(req, res) {
  const { rows, meta } = service.list(req.user, req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export function create(req, res) {
  const c = service.create(req.user, req.body);
  audit(req, 'class.create', 'class', c.id, { title: c.title, batch_id: c.batch_id, starts_at: c.starts_at });
  return created(res, c);
}

export function update(req, res) {
  const c = service.update(req.user, req.valid.params.id, req.body);
  audit(req, 'class.update', 'class', c.id, { changes: req.body });
  return ok(res, c);
}

export function remove(req, res) {
  const c = service.remove(req.user, req.valid.params.id);
  audit(req, 'class.delete', 'class', c.id, { title: c.title, batch_id: c.batch_id });
  return ok(res, { id: c.id, deleted: true });
}

export function start(req, res) {
  const c = service.start(req.user, req.valid.params.id);
  audit(req, 'class.start', 'class', c.id, { title: c.title });
  return ok(res, c);
}

export function end(req, res) {
  const c = service.end(req.user, req.valid.params.id);
  audit(req, 'class.end', 'class', c.id, { title: c.title });
  return ok(res, c);
}

export const publicFreeSessions = (req, res) => ok(res, service.publicFreeSessions());
