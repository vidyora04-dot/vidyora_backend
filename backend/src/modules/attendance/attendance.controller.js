import * as service from './attendance.service.js';
import { ok } from '../../utils/response.js';
import { audit } from '../../utils/audit.js';

export const getForClass = (req, res) => ok(res, service.getForClass(req.user, req.valid.params.id));

export function setForClass(req, res) {
  const r = service.setForClass(req.user, req.valid.params.id, req.body.records);
  audit(req, 'attendance.update', 'class', r.class.id, { records: req.body.records.length });
  return ok(res, r);
}

export function join(req, res) {
  const r = service.join(req.user.id, req.valid.params.id);
  audit(req, 'class.join', 'class', r.class_id, { status: r.attendance_status });
  return ok(res, r);
}

export const mine = (req, res) => ok(res, service.studentAttendance(req.user.id));
