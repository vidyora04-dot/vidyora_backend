import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './attendance.controller.js';
import * as s from './attendance.schemas.js';

const r = Router();
const params = validate(idParam, 'params');

r.get('/classes/:id/attendance', authenticate, can('attendance.manage'), params, c.getForClass);
r.put('/classes/:id/attendance', authenticate, can('attendance.manage'), params, validate(s.setAttendanceSchema), c.setForClass);
r.post('/student/classes/:id/join', authenticate, can('student.self'), params, c.join);
r.get('/student/attendance', authenticate, can('student.self'), c.mine);

export default r;
