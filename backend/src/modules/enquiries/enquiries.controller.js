import * as service from './enquiries.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';

export const create = (req, res) => created(res, service.create(req.body));

export function list(req, res) {
  const { rows, meta } = service.list(req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export function update(req, res) {
  const { enquiry, before } = service.update(req.valid.params.id, req.body);
  audit(req, 'enquiry.update', 'enquiry', enquiry.id, { from: before.status, to: enquiry.status, notes_changed: req.body.notes !== undefined });
  return ok(res, enquiry);
}

export function convert(req, res) {
  const r = service.convert(req.user, req.valid.params.id, req.body);
  audit(req, 'user.create', 'user', r.user.id, { email: r.user.email, role: 'student', from_enquiry: r.enquiry.id });
  audit(req, 'enquiry.convert', 'enquiry', r.enquiry.id, { user_id: r.user.id });
  return created(res, r);
}
