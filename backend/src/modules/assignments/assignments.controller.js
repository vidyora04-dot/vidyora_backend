import * as service from './assignments.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';
import { discardUpload, sendStored } from '../../utils/fileUpload.js';

/** Run fn; if it throws, the just-uploaded file is deleted. */
function cleanOnError(req, fn) {
  try { return fn(); } catch (err) { discardUpload(req); throw err; }
}

export function list(req, res) {
  const { rows, meta } = service.list(req.user, req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const get = (req, res) => ok(res, service.get(req.user, req.valid.params.id));

export function create(req, res) {
  const a = cleanOnError(req, () => service.create(req.user, req.body, req.upload));
  audit(req, 'assignment.create', 'assignment', a.id, { title: a.title, course_id: a.course_id });
  return created(res, a);
}

export function update(req, res) {
  const a = cleanOnError(req, () => service.update(req.user, req.valid.params.id, req.body, req.upload));
  audit(req, 'assignment.update', 'assignment', a.id, { fields: Object.keys(req.body) });
  return ok(res, a);
}

export function remove(req, res) {
  const a = service.remove(req.user, req.valid.params.id);
  audit(req, 'assignment.delete', 'assignment', a.id, { title: a.title });
  return ok(res, { id: a.id, deleted: true });
}

export function publish(req, res) {
  const a = service.publish(req.user, req.valid.params.id);
  audit(req, 'assignment.publish', 'assignment', a.id);
  return ok(res, a);
}

export function close(req, res) {
  const a = service.close(req.user, req.valid.params.id);
  audit(req, 'assignment.close', 'assignment', a.id);
  return ok(res, a);
}

export const submissions = (req, res) => ok(res, service.submissions(req.user, req.valid.params.id));

export function grade(req, res) {
  const s = service.grade(req.user, req.valid.params.id, req.body);
  audit(req, 'assignment.grade', 'submission', s.id, { assignment_id: s.assignment_id, marks: s.marks, status: s.status });
  return ok(res, s);
}

export function attachment(req, res, next) {
  sendStored(res, next, service.attachmentFor(req.user, req.valid.params.id));
}

export function submissionFile(req, res, next) {
  sendStored(res, next, service.submissionFileFor(req.user, req.valid.params.id));
}

export const studentList = (req, res) => ok(res, service.studentList(req.user.id));
export const studentGet = (req, res) => ok(res, service.studentGet(req.user.id, req.valid.params.id));

export function submit(req, res) {
  const out = cleanOnError(req, () => service.submit(req.user.id, req.valid.params.id, req.body, req.upload));
  audit(req, 'assignment.submit', 'assignment', out.id, { late: out.submission?.is_late, has_file: out.submission?.has_file });
  return ok(res, out);
}
