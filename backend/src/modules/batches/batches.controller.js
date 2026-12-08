import * as service from './batches.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';

export function list(req, res) {
  const { rows, meta } = service.list(req.user, req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const get = (req, res) => ok(res, service.getDetail(req.user, req.valid.params.id));

export function create(req, res) {
  const b = service.create(req.user, req.body);
  audit(req, 'batch.create', 'batch', b.id, { name: b.name, course_id: b.course_id });
  return created(res, b);
}

export function update(req, res) {
  const b = service.update(req.user, req.valid.params.id, req.body);
  audit(req, 'batch.update', 'batch', b.id, { changes: req.body });
  return ok(res, b);
}

export function remove(req, res) {
  const b = service.remove(req.user, req.valid.params.id);
  audit(req, 'batch.delete', 'batch', b.id, { name: b.name });
  return ok(res, { id: b.id, deleted: true });
}

export function enroll(req, res) {
  const e = service.enroll(req.user, req.valid.params.id, req.body.student_id);
  audit(req, 'enrollment.create', 'enrollment', e.id, { batch_id: e.batch_id, student_id: e.student_id });
  return created(res, e);
}

export function unenroll(req, res) {
  const e = service.unenroll(req.user, req.valid.params.id);
  audit(req, 'enrollment.remove', 'enrollment', e.id, { batch_id: e.batch_id, student_id: e.student_id });
  return ok(res, e);
}
