import * as svc from './curriculum.service.js';
import * as learn from './learn.service.js';
import { ok, created } from '../../utils/response.js';
import { audit } from '../../utils/audit.js';
import { sendCsv } from '../../utils/csv.js';
import { contentDisposition, INLINE_MIME } from '../../utils/uploads.js';
import { sendStored, discardUpload } from '../../utils/fileUpload.js';

const pid = (req) => req.valid.params.id;
/** Wrap a handler that may have received an upload: any thrown error also deletes the uploaded file. */
const cleanup = (fn) => (req, res, next) => {
  try { return fn(req, res, next); } catch (err) { discardUpload(req); throw err; }
};

// ---------- builder ----------
export const builderCourses = (req, res) => ok(res, svc.builderCourses(req.user, req.valid.query));
export const curriculum = (req, res) => ok(res, svc.curriculum(req.user, pid(req)));

export function publish(req, res) {
  const c = svc.publishCourse(pid(req));
  audit(req, 'course.publish', 'course', c.id, { title: c.title });
  return ok(res, svc.curriculum(req.user, c.id).course);
}
export const setStatus = (status) => (req, res) => {
  const c = svc.setCourseStatus(pid(req), status);
  audit(req, status === 'archived' ? 'course.archive' : 'course.unpublish', 'course', c.id, { title: c.title });
  return ok(res, svc.curriculum(req.user, c.id).course);
};

export function duplicate(req, res) {
  const out = svc.duplicateCourse(req.user, pid(req), req.body);
  audit(req, 'course.duplicate', 'course', out.course.id, { from: pid(req), ...out.copied, unlinked: out.unlinked });
  return created(res, out);
}

export const putCover = cleanup((req, res) => {
  const out = svc.setCover(pid(req), req.upload);
  audit(req, 'course.cover.update', 'course', pid(req));
  return ok(res, out);
});
export function deleteCover(req, res) {
  const out = svc.removeCover(pid(req));
  audit(req, 'course.cover.delete', 'course', pid(req));
  return ok(res, out);
}
export function getCover(req, res, next) {
  sendStored(res, next, { ...svc.coverForStaff(req.user, pid(req)), cache: 'private, max-age=300' });
}
export function getPublicCover(req, res, next) {
  sendStored(res, next, { ...svc.coverForPublic(req.valid.params.slug), cache: 'public, max-age=300' });
}

export function createModule(req, res) {
  const m = svc.createModule(req.user, pid(req), req.body);
  audit(req, 'curriculum.module.create', 'course_module', m.id, { course_id: m.course_id, title: m.title });
  return created(res, m);
}
export function updateModule(req, res) {
  const m = svc.updateModule(req.user, pid(req), req.body);
  audit(req, 'curriculum.module.update', 'course_module', m.id, { course_id: m.course_id, changes: req.body });
  return ok(res, m);
}
export function deleteModule(req, res) {
  const m = svc.deleteModule(req.user, pid(req));
  audit(req, 'curriculum.module.delete', 'course_module', m.id, { course_id: m.course_id, title: m.title, lessons: m.deleted_lessons });
  return ok(res, { id: m.id, deleted: true, deleted_lessons: m.deleted_lessons });
}

export function reorder(req, res) {
  const out = svc.reorder(req.user, pid(req), req.body);
  audit(req, 'curriculum.reorder', 'course', pid(req));
  return ok(res, out);
}

const lessonAuditMeta = (l, extra = {}) => ({ course_id: l.course_id, module_id: l.module_id, title: l.title, type: l.type, status: l.status, ...extra });

export const createLesson = cleanup((req, res) => {
  const l = svc.createLesson(req.user, pid(req), req.body, req.upload);
  audit(req, 'curriculum.lesson.create', 'course_lesson', l.id, lessonAuditMeta(l));
  return created(res, l);
});
export const getLesson = (req, res) => ok(res, svc.getLesson(req.user, pid(req)));
export const updateLesson = cleanup((req, res) => {
  const l = svc.updateLesson(req.user, pid(req), req.body, req.upload);
  const { body, ...changes } = req.body;
  audit(req, 'curriculum.lesson.update', 'course_lesson', l.id, lessonAuditMeta(l, { changes: { ...changes, ...(body !== undefined ? { body: '(changed)' } : {}), ...(req.upload ? { video: 'uploaded' } : {}) } }));
  return ok(res, l);
});
export function deleteLesson(req, res) {
  const l = svc.deleteLesson(req.user, pid(req));
  audit(req, 'curriculum.lesson.delete', 'course_lesson', l.id, { course_id: l.course_id, module_id: l.module_id, title: l.title, type: l.type });
  return ok(res, { id: l.id, deleted: true });
}

export const sources = (req, res) => ok(res, svc.sources(req.user, pid(req), req.valid.query));

// ---------- learning ----------
export const myLearning = (req, res) => ok(res, learn.myLearning(req.user));
export const learnCourse = (req, res) => ok(res, learn.learnCourse(req.user, pid(req)));
export const learnLesson = (req, res) => ok(res, learn.learnLesson(req.user, pid(req)));
export const progress = (req, res) => ok(res, learn.recordProgress(req.user, pid(req), req.body));

/** Range-capable streaming of a lesson's video / notes file with the same strict headers as recordings. */
export function lessonFile(req, res, next) {
  const download = !!req.valid.query?.download;
  const f = learn.lessonFile(req.user, pid(req), download);
  const inline = !download && (f.kind === 'video' || INLINE_MIME.has(f.mime));
  res.sendFile(f.abs, {
    dotfiles: 'deny',
    acceptRanges: true,
    cacheControl: false,
    lastModified: false,
    etag: true,
    headers: {
      'Content-Type': f.mime === 'text/plain' ? 'text/plain; charset=utf-8' : f.mime,
      'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', f.name),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  }, (err) => {
    if (!err || res.headersSent) return;
    if (err.status === 416 || err.statusCode === 416) {
      res.status(416);
      if (err.headers?.['Content-Range']) res.set('Content-Range', err.headers['Content-Range']);
      res.json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Requested range not satisfiable' } });
      return;
    }
    next(err);
  });
}

// ---------- staff progress ----------
export const batchProgress = (req, res) => ok(res, learn.batchProgress(req.user, pid(req)));
export function progressCsv(req, res) {
  const out = learn.batchProgressCsv(req.user, req.valid.query.batch_id);
  audit(req, 'export.curriculum-progress', 'export', null, { query: req.valid.query, rows: out.rows.length });
  sendCsv(res, `vidyora-curriculum-progress-${out.batch.id}-${new Date().toISOString().slice(0, 10)}.csv`, out.header, out.rows);
}

// ---------- public ----------
export const publicOutline = (req, res) => ok(res, learn.publicOutline(req.valid.params.slug));
export const publicLesson = (req, res) => ok(res, learn.publicLesson(pid(req)));
export function publicLessonFile(req, res, next) {
  sendStored(res, next, { ...learn.publicLessonFile(pid(req)), cache: 'public, max-age=300' });
}
