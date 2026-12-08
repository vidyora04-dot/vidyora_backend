import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { exportLimiter } from '../../middleware/rateLimiters.js';
import { idParam } from '../../utils/schemas.js';
import { fileUpload } from '../../utils/fileUpload.js';
import * as c from './profiles.controller.js';
import * as s from './profiles.schemas.js';

const r = Router();
// Signed-in viewer is optional for avatars: an invalid/absent cookie simply means "anonymous".
const optionalAuth = (req, res, next) => authenticate(req, res, () => next());
const avatarUpload = fileUpload({ field: 'avatar', subdir: 'avatars', exts: ['png', 'jpg', 'jpeg', 'webp'], maxMb: 2, required: true });

r.get('/public/teachers', c.publicTeachers);
r.get('/avatars/:userId', optionalAuth, validate(s.userIdParam, 'params'), c.getAvatar);
r.put('/auth/me/avatar', authenticate, avatarUpload, c.putAvatar);
r.delete('/auth/me/avatar', authenticate, c.deleteAvatar);
r.get('/auth/me/teacher-profile', authenticate, c.getMyTeacherProfile);
r.put('/auth/me/teacher-profile', authenticate, validate(s.teacherProfileSchema), c.putMyTeacherProfile);
r.put('/users/:id/teacher-profile', authenticate, can('users.update'), validate(idParam, 'params'), validate(s.adminTeacherProfileSchema), c.putUserTeacherProfile);
r.get('/auth/me/export', authenticate, exportLimiter, c.exportMe);

export default r;
