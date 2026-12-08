import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import { fileUpload, validateUpload } from '../../utils/fileUpload.js';
import * as c from './assignments.controller.js';
import * as s from './assignments.schemas.js';

const r = Router();
const params = validate(idParam, 'params');
const read = [authenticate, can('assignments.read')];
const manage = [authenticate, can('assignments.manage')];
const submitPerm = [authenticate, can('assignments.submit')];

const DOC_TYPES = ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'txt', 'png', 'jpg', 'jpeg', 'webp'];
const attachmentUpload = fileUpload({ field: 'attachment', subdir: 'assignments', exts: DOC_TYPES, maxMb: 25 });
const submissionUpload = fileUpload({ field: 'file', subdir: 'submissions', exts: ['pdf', 'doc', 'docx', 'png', 'jpg', 'jpeg', 'webp'], maxMb: 25 });

// staff
r.get('/assignments', ...read, validate(s.listQuery, 'query'), c.list);
r.get('/assignments/:id', ...read, params, c.get);
r.post('/assignments', ...manage, attachmentUpload, validateUpload(s.createSchema), c.create);
r.patch('/assignments/:id', ...manage, params, attachmentUpload, validateUpload(s.updateSchema), c.update);
r.delete('/assignments/:id', ...manage, params, c.remove);
r.post('/assignments/:id/publish', ...manage, params, c.publish);
r.post('/assignments/:id/close', ...manage, params, c.close);
r.get('/assignments/:id/submissions', ...read, params, c.submissions);
r.post('/submissions/:id/grade', ...manage, params, validate(s.gradeSchema), c.grade);

// files (owner student or staff in scope — checked in the service)
r.get('/assignments/:id/attachment', authenticate, params, c.attachment);
r.get('/submissions/:id/file', authenticate, params, c.submissionFile);

// student
r.get('/student/assignments', ...submitPerm, c.studentList);
r.get('/student/assignments/:id', ...submitPerm, params, c.studentGet);
r.post('/student/assignments/:id/submit', ...submitPerm, params, submissionUpload, validateUpload(s.submitSchema), c.submit);

export default r;
