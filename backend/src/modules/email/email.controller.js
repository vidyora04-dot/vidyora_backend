import * as service from './email.service.js';
import { ok } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';

export const status = (req, res) => ok(res, service.status());

export function list(req, res) {
  const { rows, meta } = service.list(req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const get = (req, res) => ok(res, service.get(req.valid.params.id));

export function sendTest(req, res) {
  const r = service.sendTest(req.user, req.body.to);
  audit(req, 'email.test', 'email', r.id, { mode: r.mode });
  return ok(res, r, undefined, 202);
}
