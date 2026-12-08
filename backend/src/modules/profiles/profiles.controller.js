import * as service from './profiles.service.js';
import { ok } from '../../utils/response.js';
import { audit } from '../../utils/audit.js';
import { sendStored } from '../../utils/fileUpload.js';

export const getMyTeacherProfile = (req, res) => {
  if (req.user.role !== 'teacher') return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Only teachers have a teacher profile' } });
  return ok(res, service.teacherProfileOf(req.user.id));
};

export function putMyTeacherProfile(req, res) {
  const p = service.saveTeacherProfile(req.user.id, req.body);
  audit(req, 'teacher_profile.update', 'user', req.user.id);
  return ok(res, p);
}

export function putUserTeacherProfile(req, res) {
  const p = service.saveTeacherProfile(req.valid.params.id, req.body, { admin: true });
  audit(req, 'teacher_profile.update', 'user', req.valid.params.id, { is_public: p.is_public });
  return ok(res, p);
}

export function putAvatar(req, res) {
  const out = service.setAvatar(req.user.id, req.upload);
  audit(req, 'avatar.update', 'user', req.user.id);
  return ok(res, out);
}

export function deleteAvatar(req, res) {
  const out = service.removeAvatar(req.user.id);
  audit(req, 'avatar.delete', 'user', req.user.id);
  return ok(res, out);
}

export function getAvatar(req, res, next) {
  const f = service.avatarFile(req.valid.params.userId, req.user);
  // Public teacher photos may be cached briefly by the browser only; others stay private.
  sendStored(res, next, { ...f, cache: f.publicTeacher ? 'public, max-age=300' : 'private, max-age=300' });
}

export const publicTeachers = (req, res) => ok(res, service.publicTeachers());

export function exportMe(req, res) {
  const data = service.exportMyData(req.user.id);
  audit(req, 'data.export', 'user', req.user.id);
  const day = new Date().toISOString().slice(0, 10);
  res.set('Content-Disposition', `attachment; filename="vidyora-my-data-${day}.json"`);
  return ok(res, data);
}
