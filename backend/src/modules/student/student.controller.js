import * as service from './student.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';
import { discardUpload } from '../../utils/fileUpload.js';

export const dashboard = (req, res) => ok(res, service.dashboard(req.user.id));
export const courses = (req, res) => ok(res, service.courses(req.user.id));
export const classes = (req, res) => ok(res, service.classes(req.user.id, req.valid.query.scope));

export function materials(req, res) {
  const { rows, meta } = service.materials(req.user.id, req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const doubts = (req, res) => ok(res, service.doubts(req.user.id));

export function askDoubt(req, res) {
  let d;
  try {
    d = service.askDoubt(req.user.id, req.body, req.upload);
  } catch (err) {
    discardUpload(req);
    throw err;
  }
  audit(req, 'doubt.create', 'doubt', d.id, { course_id: d.course_id });
  return created(res, d);
}
