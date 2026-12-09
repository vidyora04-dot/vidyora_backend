import * as service from './enquiries.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';
import { sendEnquiryMail, sendWelcomeMail } from '../email/email.service.js';

export function create(req, res) {
  const e = service.create(req.body);
  sendEnquiryMail(req, { ...e, course_interest: req.body.course_interest ?? null, message: req.body.message ?? null }); // v5 §28.1
  return created(res, e);
}

export function list(req, res) {
  const { rows, meta } = service.list(req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const get = (req, res) => ok(res, service.getOne(req.valid.params.id));

export function update(req, res) {
  const { enquiry, before } = service.update(req.valid.params.id, req.body);
  audit(req, 'enquiry.update', 'enquiry', enquiry.id, { from: before.status, to: enquiry.status, notes_changed: req.body.notes !== undefined });
  return ok(res, enquiry);
}

export function convert(req, res) {
  const r = service.convert(req.user, req.valid.params.id, req.body);
  audit(req, 'user.create', 'user', r.user.id, { email: r.user.email, role: 'student', from_enquiry: r.enquiry.id });
  audit(req, 'enquiry.convert', 'enquiry', r.enquiry.id, { user_id: r.user.id });
  sendWelcomeMail(req, r.user); // the temp password is shown to the admin only, never mailed
  return created(res, r);
}
