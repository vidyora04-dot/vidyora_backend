import * as service from './catalog.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';

// public
export const publicCategories = (req, res) => ok(res, service.publicCategories());
export const publicCourses = (req, res) => ok(res, service.publicCourses({ ...req.valid.query, search: getPagination(req.query).search }));
export const publicCourse = (req, res) => ok(res, service.publicCourseBySlug(req.valid.params.slug));

// admin
export const listCategories = (req, res) => ok(res, service.listCategories());

export function listCourses(req, res) {
  const { rows, meta } = service.listCourses(req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const getCourse = (req, res) => ok(res, service.getCourse(req.valid.params.id));

export function createCourse(req, res) {
  const c = service.createCourse(req.body);
  audit(req, 'course.create', 'course', c.id, { title: c.title });
  return created(res, c);
}

export function updateCourse(req, res) {
  const c = service.updateCourse(req.valid.params.id, req.body);
  audit(req, 'course.update', 'course', c.id, { changes: req.body });
  return ok(res, c);
}

export function deleteCourse(req, res) {
  const c = service.deleteCourse(req.valid.params.id);
  audit(req, 'course.delete', 'course', c.id, { title: c.title });
  return ok(res, { id: c.id, deleted: true });
}

export function addSubject(req, res) {
  const s = service.addSubject(req.valid.params.id, req.body.name);
  audit(req, 'course.subject.create', 'subject', s.id, { course_id: s.course_id, name: s.name });
  return created(res, s);
}

export function deleteSubject(req, res) {
  const s = service.deleteSubject(req.valid.params.id);
  audit(req, 'course.subject.delete', 'subject', s.id, { course_id: s.course_id, name: s.name });
  return ok(res, { id: s.id, deleted: true });
}
