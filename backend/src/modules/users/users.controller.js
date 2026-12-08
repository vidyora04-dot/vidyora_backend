import * as service from './users.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';
import { sendWelcomeMail, sendPasswordChangedMail } from '../email/email.service.js';
import * as progressService from '../reports/progress.service.js';

export function list(req, res) {
  const { rows, meta } = service.list(req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const get = (req, res) => ok(res, service.getById(req.valid.params.id));

export function create(req, res) {
  const user = service.create(req.user, req.body);
  audit(req, 'user.create', 'user', user.id, { email: user.email, role: user.role });
  sendWelcomeMail(req, user); // v5 §28.1 — no password in the mail
  return created(res, user);
}

export function update(req, res) {
  const { user, changes, before } = service.update(req.user, req.valid.params.id, req.body);
  audit(req, 'user.update', 'user', user.id, { changes, before });
  return ok(res, user);
}

export function remove(req, res) {
  const t = service.remove(req.user, req.valid.params.id);
  audit(req, 'user.delete', 'user', t.id, { email: t.email, role: t.role });
  return ok(res, { id: t.id, deleted: true });
}

export function resetPassword(req, res) {
  const t = service.resetPassword(req.user, req.valid.params.id, req.body.new_password);
  audit(req, 'user.password.reset', 'user', t.id, { email: t.email });
  sendPasswordChangedMail(req, t.id, { byAdmin: true });
  return ok(res, { id: t.id, message: 'Password updated' });
}

export const progress = (req, res) => ok(res, progressService.userProgress(req.valid.params.id));

export function anonymize(req, res) {
  const t = service.anonymize(req.user, req.valid.params.id);
  audit(req, 'user.anonymize', 'user', t.id, { role: t.role });
  return ok(res, { id: t.id, anonymized: true });
}
