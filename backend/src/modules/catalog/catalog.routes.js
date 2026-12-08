import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './catalog.controller.js';
import * as s from './catalog.schemas.js';

const r = Router();
const params = validate(idParam, 'params');

// Public (website)
r.get('/public/categories', c.publicCategories);
r.get('/public/courses', validate(s.publicCoursesQuery, 'query'), c.publicCourses);
r.get('/public/courses/:slug', validate(s.slugParam, 'params'), c.publicCourse);

// Admin catalog
r.get('/categories', authenticate, can('courses.read'), c.listCategories);
r.get('/courses', authenticate, can('courses.read'), validate(s.coursesQuery, 'query'), c.listCourses);
r.get('/courses/:id', authenticate, can('courses.read'), params, c.getCourse);
r.post('/courses', authenticate, can('courses.manage'), validate(s.createCourseSchema), c.createCourse);
r.patch('/courses/:id', authenticate, can('courses.manage'), params, validate(s.updateCourseSchema), c.updateCourse);
r.delete('/courses/:id', authenticate, can('courses.manage'), params, c.deleteCourse);
r.post('/courses/:id/subjects', authenticate, can('courses.manage'), params, validate(s.subjectSchema), c.addSubject);
r.delete('/subjects/:id', authenticate, can('courses.manage'), params, c.deleteSubject);

export default r;
