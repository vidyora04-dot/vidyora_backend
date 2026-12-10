// §39 Course builder & curriculum routes. Order: authenticate → permission → params → body/upload → row scope (service).
import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can, requireAnyPermission as canAny } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { exportLimiter } from '../../middleware/rateLimiters.js';
import { idParam } from '../../utils/schemas.js';
import { fileUpload, validateUpload } from '../../utils/fileUpload.js';
import * as c from './curriculum.controller.js';
import * as s from './curriculum.schemas.js';

const r = Router();
const params = validate(idParam, 'params');
const editor = canAny('courses.manage', 'curriculum.edit');
const learner = canAny('student.self', 'courses.manage', 'curriculum.edit');
const coverUpload = fileUpload({ field: 'cover', subdir: 'covers', exts: ['png', 'jpg', 'jpeg', 'webp'], maxMb: 5, required: true });
const videoUpload = fileUpload({ field: 'video', subdir: 'lessons', exts: ['mp4'], maxMb: Number(process.env.LESSON_VIDEO_MAX_MB) || 500 });

// Public (website)
r.get('/public/courses/:slug/curriculum', validate(s.slugParam, 'params'), c.publicOutline);
r.get('/public/courses/:slug/cover', validate(s.slugParam, 'params'), c.getPublicCover);
r.get('/public/lessons/:id', params, c.publicLesson);
r.get('/public/lessons/:id/file', params, c.publicLessonFile);

// Builder
r.get('/builder/courses', authenticate, editor, validate(s.builderCoursesQuery, 'query'), c.builderCourses);
r.get('/courses/:id/curriculum', authenticate, editor, params, c.curriculum);
r.put('/courses/:id/curriculum/order', authenticate, editor, params, validate(s.orderSchema), c.reorder);
r.get('/courses/:id/curriculum/sources', authenticate, editor, params, validate(s.sourcesQuery, 'query'), c.sources);
r.post('/courses/:id/publish', authenticate, can('courses.manage'), params, c.publish);
r.post('/courses/:id/unpublish', authenticate, can('courses.manage'), params, c.setStatus('draft'));
r.post('/courses/:id/archive', authenticate, can('courses.manage'), params, c.setStatus('archived'));
r.post('/courses/:id/duplicate', authenticate, can('courses.manage'), params, validate(s.duplicateSchema), c.duplicate);
r.get('/courses/:id/cover', authenticate, params, c.getCover);
r.put('/courses/:id/cover', authenticate, can('courses.manage'), params, coverUpload, c.putCover);
r.delete('/courses/:id/cover', authenticate, can('courses.manage'), params, c.deleteCover);
r.post('/courses/:id/modules', authenticate, editor, params, validate(s.moduleCreateSchema), c.createModule);
r.patch('/modules/:id', authenticate, editor, params, validate(s.moduleUpdateSchema), c.updateModule);
r.delete('/modules/:id', authenticate, editor, params, c.deleteModule);
r.post('/modules/:id/lessons', authenticate, editor, params, videoUpload, validateUpload(s.lessonCreateSchema), c.createLesson);
r.get('/lessons/:id', authenticate, editor, params, c.getLesson);
r.patch('/lessons/:id', authenticate, editor, params, videoUpload, validateUpload(s.lessonUpdateSchema), c.updateLesson);
r.delete('/lessons/:id', authenticate, editor, params, c.deleteLesson);

// Learning (students; editors preview)
r.get('/student/learning', authenticate, can('student.self'), c.myLearning);
r.get('/learn/courses/:id', authenticate, learner, params, c.learnCourse);
r.get('/learn/lessons/:id', authenticate, learner, params, c.learnLesson);
r.get('/learn/lessons/:id/file', authenticate, learner, params, validate(s.fileQuery, 'query'), c.lessonFile);
r.post('/learn/lessons/:id/progress', authenticate, can('student.self'), params, validate(s.progressSchema), c.progress);

// Staff progress
r.get('/batches/:id/curriculum-progress', authenticate, can('batches.read'), params, c.batchProgress);
r.get('/exports/curriculum-progress.csv', authenticate, exportLimiter, canAny('reports.export', 'batches.read'),
  validate(s.progressExportQuery, 'query'), c.progressCsv);

export default r;
