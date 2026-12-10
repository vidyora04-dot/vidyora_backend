// §39.4–39.6 course player (students + staff preview), lesson progress, staff progress view, public outline/previews.
import fs from 'node:fs';
import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { assertBatchAccess, inList, studentBatchIds, studentCourseIds } from '../../utils/scope.js';
import { resolveStored } from '../../utils/uploads.js';
import { renderMarkdown } from '../../utils/markdown.js';
import { resolveRecording } from '../recordings/recordings.storage.js';
import { canEditCurriculum } from './curriculum.access.js';
import { LEARNABLE_STATUSES, PUBLIC_COURSE_SQL, staffCoverUrl } from './course-fields.js';

const now = () => new Date().toISOString();
const pct = (done, total) => (total > 0 ? Math.round((100 * done) / total) : 0);
const fileUrl = (lessonId) => `/api/v1/learn/lessons/${lessonId}/file`;

// ---------- shared reads ----------
/** Published lessons of a course in player order (modules by position, then lessons by position). */
function visibleLessons(courseId) {
  return db.prepare(`
    SELECT l.id, l.module_id, l.title, l.type, l.duration_min, l.is_preview, l.position
    FROM course_lessons l JOIN course_modules mo ON mo.id = l.module_id
    WHERE l.course_id = ? AND l.status = 'published'
    ORDER BY mo.position, mo.id, l.position, l.id`).all(courseId);
}

function progressMap(studentId, courseId) {
  const rows = db.prepare(`SELECT p.lesson_id, p.status, p.percent, p.position_seconds, p.watched_seconds, p.completed_at, p.last_viewed_at
    FROM lesson_progress p JOIN course_lessons l ON l.id = p.lesson_id WHERE p.student_id = ? AND l.course_id = ?`).all(studentId, courseId);
  return new Map(rows.map((r) => [r.lesson_id, r]));
}

function summarise(lessons, prog) {
  const done = lessons.filter((l) => prog.get(l.id)?.status === 'completed').length;
  return { completed: done, total: lessons.length, percent: pct(done, lessons.length) };
}

/** §39.4 resume rule. */
function resumeLesson(lessons, prog) {
  if (!lessons.length) return null;
  const viewed = lessons.filter((l) => prog.get(l.id)).sort((a, b) => String(prog.get(b.id).last_viewed_at).localeCompare(String(prog.get(a.id).last_viewed_at)));
  const recentOpen = viewed.find((l) => prog.get(l.id).status !== 'completed');
  if (recentOpen) return recentOpen.id;
  const firstOpen = lessons.find((l) => prog.get(l.id)?.status !== 'completed');
  if (firstOpen) return firstOpen.id;
  return viewed[0]?.id ?? lessons[0].id;
}

/**
 * Who is asking about this course: { mode:'student'|'preview', course }. Enrolled students see learnable courses
 * (draft → 404); editors preview any course; everyone else 403.
 */
function learnAccess(user, courseId) {
  const c = db.prepare('SELECT id, slug, title, overview, status, cover_path, is_active FROM courses WHERE id = ?').get(courseId);
  if (!c) throw ApiError.notFound('Course');
  if (studentCourseIds(user.id).includes(c.id)) {
    if (!LEARNABLE_STATUSES.includes(c.status)) {
      if (canEditCurriculum(user, c.id)) return { mode: 'preview', course: c };
      throw ApiError.notFound('Course');
    }
    return { mode: 'student', course: c };
  }
  if (canEditCurriculum(user, c.id)) return { mode: 'preview', course: c };
  throw ApiError.forbidden('You are not enrolled in this course');
}

// ---------- student course list ----------
export function myLearning(user) {
  const ids = studentCourseIds(user.id);
  if (!ids.length) return [];
  const courses = db.prepare(`SELECT c.id, c.slug, c.title, c.status, c.cover_path, cat.name AS category_name FROM courses c
    JOIN categories cat ON cat.id = c.category_id
    WHERE c.id IN (${inList(ids)}) AND c.status IN (${inList(LEARNABLE_STATUSES)}) ORDER BY c.title`).all(...ids, ...LEARNABLE_STATUSES);
  const out = [];
  for (const c of courses) {
    const lessons = visibleLessons(c.id);
    if (!lessons.length) continue;
    const prog = progressMap(user.id, c.id);
    const last = [...prog.values()].map((p) => p.last_viewed_at).sort().pop() ?? null;
    out.push({
      course_id: c.id, slug: c.slug, title: c.title, category_name: c.category_name, status: c.status,
      cover_url: staffCoverUrl(c), module_count: new Set(lessons.map((l) => l.module_id)).size, lesson_count: lessons.length,
      duration_min: lessons.reduce((s, l) => s + (l.duration_min || 0), 0), progress: summarise(lessons, prog),
      resume_lesson_id: resumeLesson(lessons, prog), last_activity_at: last,
    });
  }
  return out;
}

// ---------- course player ----------
export function learnCourse(user, courseId) {
  const { mode, course } = learnAccess(user, courseId);
  const lessons = visibleLessons(course.id);
  const prog = mode === 'student' ? progressMap(user.id, course.id) : new Map();
  const modules = db.prepare('SELECT id, title, description, position FROM course_modules WHERE course_id = ? ORDER BY position, id').all(course.id);
  const outModules = modules.map((m) => {
    const ls = lessons.filter((l) => l.module_id === m.id);
    return {
      id: m.id, title: m.title, description: m.description, position: m.position, progress: summarise(ls, prog),
      duration_min: ls.reduce((s, l) => s + (l.duration_min || 0), 0),
      lessons: ls.map((l) => ({
        id: l.id, title: l.title, type: l.type, duration_min: l.duration_min, is_preview: !!l.is_preview, position: l.position,
        status: prog.get(l.id)?.status === 'completed' ? 'completed' : prog.get(l.id) ? 'in_progress' : 'not_started',
      })),
    };
  }).filter((m) => m.lessons.length);
  return {
    course: { id: course.id, slug: course.slug, title: course.title, overview: course.overview, status: course.status, cover_url: staffCoverUrl(course) },
    modules: outModules,
    progress: summarise(lessons, prog),
    resume_lesson_id: resumeLesson(lessons, prog),
    preview: mode === 'preview',
  };
}

function lessonRow(lessonId) {
  const l = db.prepare(`SELECT l.*, mo.title AS module_title FROM course_lessons l JOIN course_modules mo ON mo.id = l.module_id WHERE l.id = ?`).get(lessonId);
  if (!l) throw ApiError.notFound('Lesson');
  return l;
}

/** Lesson + access mode. Students: published lessons only (draft → 404). Editors (preview) may open drafts. */
function lessonAccess(user, lessonId) {
  const l = lessonRow(lessonId);
  const { mode, course } = learnAccess(user, l.course_id);
  if (mode === 'student' && l.status !== 'published') throw ApiError.notFound('Lesson');
  return { l, mode, course };
}

function testState(user, t, staff) {
  if (staff) return t.status === 'draft' ? 'draft' : 'staff_preview';
  if (t.status === 'draft' || (t.batch_id != null && !studentBatchIds(user.id).includes(t.batch_id))) return 'unavailable';
  const a = db.prepare('SELECT status FROM test_attempts WHERE test_id = ? AND student_id = ?').get(t.id, user.id);
  if (a?.status === 'submitted') return 'submitted';
  if (a?.status === 'in_progress') return 'in_progress';
  const n = now();
  if (t.status === 'closed' || (t.available_until && t.available_until < n)) return 'missed';
  if (t.available_from && t.available_from > n) return 'upcoming';
  return 'available';
}

function assignmentState(user, a, staff) {
  if (staff) return a.status === 'draft' ? 'draft' : 'staff_preview';
  if (a.status === 'draft' || (a.batch_id != null && !studentBatchIds(user.id).includes(a.batch_id))) return 'unavailable';
  const s = db.prepare('SELECT status FROM assignment_submissions WHERE assignment_id = ? AND student_id = ?').get(a.id, user.id);
  if (s) return s.status; // submitted | graded | returned
  if (a.status === 'closed') return 'closed';
  return a.due_at && a.due_at < now() ? 'overdue' : 'pending';
}

/** Type-specific content for the player (never a storage path). */
function contentFor(user, l, staff) {
  switch (l.type) {
    case 'video': {
      if (l.video_source === 'youtube' && l.youtube_id) return { source: 'youtube', youtube_id: l.youtube_id };
      if (l.video_source === 'upload' && l.video_path) return { source: 'file', media_url: fileUrl(l.id), mime: l.video_mime };
      if (l.video_source === 'recording' && l.recording_id) {
        const r = db.prepare('SELECT * FROM recordings WHERE id = ? AND deleted_at IS NULL').get(l.recording_id);
        if (!r || r.status !== 'ready' || r.visibility === 'staff') return null;
        if (r.file_path) return { source: 'file', media_url: fileUrl(l.id), mime: r.mime };
        if (r.youtube_video_id && r.youtube_privacy !== 'private') return { source: 'youtube', youtube_id: r.youtube_video_id };
        if (r.external_url) return { source: 'external', url: r.external_url };
      }
      return null;
    }
    case 'notes': {
      if (!l.material_id) return null;
      const m = db.prepare('SELECT id, title, description, url, file_path, file_name, mime_type, is_downloadable FROM materials WHERE id = ?').get(l.material_id);
      if (!m) return null;
      const hasFile = !!m.file_path;
      return {
        title: m.title, description: m.description, has_file: hasFile, file_url: hasFile ? fileUrl(l.id) : null,
        download_url: hasFile && (staff || m.is_downloadable) ? `${fileUrl(l.id)}?download=1` : null,
        file_name: hasFile ? m.file_name : null, mime_type: hasFile ? m.mime_type : null, link_url: hasFile ? null : m.url,
      };
    }
    case 'live_class': {
      if (!l.class_id) return null;
      const k = db.prepare('SELECT id, batch_id, title, starts_at, duration_min, status FROM live_classes WHERE id = ?').get(l.class_id);
      if (!k) return null;
      return {
        class_id: k.id, title: k.title, starts_at: k.starts_at,
        ends_at: new Date(Date.parse(k.starts_at) + k.duration_min * 60_000).toISOString(), status: k.status,
        in_your_batch: staff || studentBatchIds(user.id).includes(k.batch_id), timetable_url: '/portal/student/timetable',
      };
    }
    case 'test': {
      if (!l.test_id) return null;
      const t = db.prepare('SELECT id, title, duration_min, status, batch_id, available_from, available_until FROM tests WHERE id = ?').get(l.test_id);
      if (!t) return null;
      const state = testState(user, t, staff);
      const url = ['available', 'in_progress'].includes(state) ? `/portal/student/test?id=${t.id}`
        : state === 'submitted' ? `/portal/student/result?id=${t.id}` : null;
      return { test_id: t.id, title: t.title, duration_min: t.duration_min, state, url };
    }
    case 'assignment': {
      if (!l.assignment_id) return null;
      const a = db.prepare('SELECT id, title, due_at, status, batch_id FROM assignments WHERE id = ?').get(l.assignment_id);
      if (!a) return null;
      const state = assignmentState(user, a, staff);
      return { assignment_id: a.id, title: a.title, due_at: a.due_at, state, url: state === 'unavailable' ? null : '/portal/student/assignments' };
    }
    case 'text':
      return l.body ? { body_html: renderMarkdown(l.body) } : null;
    default:
      return null;
  }
}

const UPSERT_VIEW = `INSERT INTO lesson_progress (lesson_id, student_id, last_viewed_at) VALUES (?, ?, ?)
  ON CONFLICT(lesson_id, student_id) DO UPDATE SET last_viewed_at = excluded.last_viewed_at`;

function complete(lessonId, studentId) {
  const t = now();
  db.prepare(`INSERT INTO lesson_progress (lesson_id, student_id, status, percent, completed_at, last_viewed_at) VALUES (?, ?, 'completed', 100, ?, ?)
    ON CONFLICT(lesson_id, student_id) DO UPDATE SET status = 'completed', completed_at = COALESCE(lesson_progress.completed_at, excluded.completed_at),
      percent = CASE WHEN lesson_progress.percent < 100 AND excluded.percent = 100 THEN 100 ELSE lesson_progress.percent END`).run(lessonId, studentId, t, t);
}

export function learnLesson(user, lessonId) {
  const { l, mode } = lessonAccess(user, lessonId);
  const staff = mode === 'preview';
  const content = contentFor(user, l, staff);
  let progress = null;
  if (!staff) {
    db.prepare(UPSERT_VIEW).run(l.id, user.id, now());
    // A submitted test / assignment completes its lesson automatically.
    if ((l.type === 'test' && content?.state === 'submitted') || (l.type === 'assignment' && ['submitted', 'graded', 'returned'].includes(content?.state))) {
      complete(l.id, user.id);
    }
    const p = db.prepare('SELECT status, percent, position_seconds, watched_seconds, completed_at FROM lesson_progress WHERE lesson_id = ? AND student_id = ?').get(l.id, user.id);
    progress = { ...p };
  }
  const order = visibleLessons(l.course_id);
  const i = order.findIndex((x) => x.id === l.id);
  return {
    id: l.id, title: l.title, type: l.type, duration_min: l.duration_min, is_preview: !!l.is_preview, status: l.status,
    module_id: l.module_id, module_title: l.module_title, course_id: l.course_id, content, progress,
    prev_lesson_id: i > 0 ? order[i - 1].id : null, next_lesson_id: i >= 0 && i < order.length - 1 ? order[i + 1].id : null,
    preview: staff,
  };
}

/** File behind a lesson (video or notes). Returns { abs, mime, name, kind, downloadable }. */
export function lessonFile(user, lessonId, wantDownload) {
  const { l, mode } = lessonAccess(user, lessonId);
  const staff = mode === 'preview';
  if (l.type === 'video' && l.video_source === 'upload' && l.video_path) {
    const abs = resolveStored(l.video_path);
    if (!abs || !fs.existsSync(abs)) throw ApiError.notFound('File');
    return { abs, mime: l.video_mime || 'video/mp4', name: l.video_name || `lesson-${l.id}.mp4`, kind: 'video' };
  }
  if (l.type === 'video' && l.video_source === 'recording' && l.recording_id) {
    const r = db.prepare('SELECT * FROM recordings WHERE id = ? AND deleted_at IS NULL').get(l.recording_id);
    if (!r || r.status !== 'ready' || r.visibility === 'staff' || !r.file_path) throw ApiError.notFound('File');
    const abs = resolveRecording(r.file_path);
    if (!abs || !fs.existsSync(abs)) throw ApiError.notFound('File');
    return { abs, mime: r.mime || 'video/webm', name: r.file_name || `recording-${r.id}`, kind: 'video' };
  }
  if (l.type === 'notes' && l.material_id) {
    const m = db.prepare('SELECT id, file_path, file_name, mime_type, is_downloadable FROM materials WHERE id = ?').get(l.material_id);
    if (!m || !m.file_path) throw ApiError.notFound('File');
    if (wantDownload && !staff && !m.is_downloadable) throw ApiError.forbidden('Downloading is disabled for this material; you can view it online');
    const abs = resolveStored(m.file_path);
    if (!abs || !fs.existsSync(abs)) throw ApiError.notFound('File');
    return { abs, mime: m.mime_type || 'application/octet-stream', name: m.file_name || `material-${m.id}`, kind: 'notes' };
  }
  throw ApiError.notFound('File');
}

// ---------- progress ----------
export function recordProgress(user, lessonId, d) {
  const { l, mode } = lessonAccess(user, lessonId);
  if (mode !== 'student') throw ApiError.forbidden('Only enrolled students record progress (this is a preview)');
  const cur = db.prepare('SELECT * FROM lesson_progress WHERE lesson_id = ? AND student_id = ?').get(l.id, user.id)
    || { status: 'in_progress', percent: 0, watched_seconds: 0, position_seconds: 0, completed_at: null };
  const t = now();
  let { status, percent, completed_at: completedAt } = cur;
  let watched = cur.watched_seconds;
  let position = cur.position_seconds;
  const dur = d.duration_seconds ?? (l.duration_min ? l.duration_min * 60 : null);
  if (d.position_seconds !== undefined) position = dur ? Math.min(d.position_seconds, dur) : d.position_seconds;
  if (d.watched_seconds !== undefined) watched = Math.max(watched, dur ? Math.min(d.watched_seconds, dur) : d.watched_seconds);
  if (l.type === 'video' && dur) {
    const before = percent;
    percent = Math.max(percent, Math.min(100, Math.floor((100 * watched) / dur)));
    // Auto-complete when the watched share crosses 90 % (a manual "not complete" is not overridden by later pings).
    if (before < 90 && percent >= 90 && status !== 'completed') { status = 'completed'; completedAt = t; }
  }
  if (d.completed === true) {
    status = 'completed';
    completedAt = completedAt || t;
    if (l.type !== 'video') percent = 100;
  } else if (d.completed === false) {
    status = 'in_progress';
    completedAt = null;
    if (l.type !== 'video') percent = 0;
  }
  db.prepare(`INSERT INTO lesson_progress (lesson_id, student_id, status, watched_seconds, position_seconds, percent, completed_at, last_viewed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(lesson_id, student_id) DO UPDATE SET status = excluded.status, watched_seconds = excluded.watched_seconds,
      position_seconds = excluded.position_seconds, percent = excluded.percent, completed_at = excluded.completed_at,
      last_viewed_at = excluded.last_viewed_at`).run(l.id, user.id, status, watched, position, percent, completedAt, t);
  const lessons = visibleLessons(l.course_id);
  const prog = progressMap(user.id, l.course_id);
  return {
    lesson_id: l.id, status, percent, completed_at: completedAt, position_seconds: position, watched_seconds: watched,
    course_progress: summarise(lessons, prog),
    module_progress: { module_id: l.module_id, ...summarise(lessons.filter((x) => x.module_id === l.module_id), prog) },
  };
}

// ---------- staff progress view ----------
export function batchProgress(user, batchId) {
  const b = db.prepare('SELECT b.id, b.name, b.teacher_id, b.course_id, c.title AS course_title FROM batches b JOIN courses c ON c.id = b.course_id WHERE b.id = ?').get(batchId);
  if (!b) throw ApiError.notFound('Batch');
  assertBatchAccess(user, b);
  const lessons = visibleLessons(b.course_id);
  const modules = db.prepare('SELECT id, title FROM course_modules WHERE course_id = ? ORDER BY position, id').all(b.course_id)
    .map((m) => ({ id: m.id, title: m.title, lesson_count: lessons.filter((l) => l.module_id === m.id).length }))
    .filter((m) => m.lesson_count > 0);
  const students = db.prepare(`SELECT u.id, u.name FROM enrollments e JOIN users u ON u.id = e.student_id
    WHERE e.batch_id = ? AND e.status = 'active' ORDER BY u.name`).all(b.id);
  const lessonIds = lessons.map((l) => l.id);
  const rows = students.length && lessonIds.length ? db.prepare(`SELECT student_id, lesson_id, status, last_viewed_at FROM lesson_progress
    WHERE lesson_id IN (${inList(lessonIds)}) AND student_id IN (${inList(students.map((s) => s.id))})`).all(...lessonIds, ...students.map((s) => s.id)) : [];
  const byStudent = new Map(students.map((s) => [s.id, new Map()]));
  for (const r of rows) byStudent.get(r.student_id)?.set(r.lesson_id, r);
  return {
    batch: { id: b.id, name: b.name, course_id: b.course_id, course_title: b.course_title },
    modules,
    total_lessons: lessons.length,
    students: students.map((s) => {
      const prog = byStudent.get(s.id);
      const sum = summarise(lessons, prog);
      const last = [...prog.values()].map((p) => p.last_viewed_at).sort().pop() ?? null;
      return {
        student_id: s.id, name: s.name, completed: sum.completed, percent: sum.percent, last_activity_at: last,
        modules: modules.map((m) => {
          const ms = summarise(lessons.filter((l) => l.module_id === m.id), prog);
          return { module_id: m.id, completed: ms.completed, percent: ms.percent };
        }),
      };
    }),
  };
}

const ist = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : '');

export function batchProgressCsv(user, batchId) {
  const p = batchProgress(user, batchId);
  const header = ['Student', 'Completed lessons', 'Total lessons', 'Progress %', ...p.modules.map((m) => `${m.title} (%)`), 'Last activity (IST)'];
  const rows = p.students.map((s) => [s.name, s.completed, p.total_lessons, s.percent, ...s.modules.map((m) => m.percent), ist(s.last_activity_at)]);
  return { header, rows, batch: p.batch };
}

// ---------- public (website) ----------
const PLAYABLE_SQL = `(l.is_preview = 1 AND (
    (l.type = 'video' AND l.video_source = 'youtube' AND l.youtube_id IS NOT NULL)
 OR (l.type = 'text' AND l.body IS NOT NULL AND TRIM(l.body) <> '')
 OR (l.type = 'notes' AND l.public_file = 1 AND l.material_id IS NOT NULL)))`;

function publicCourseBySlug(slug) {
  const c = db.prepare(`SELECT c.id, c.slug, c.title FROM courses c WHERE c.slug = ? AND ${PUBLIC_COURSE_SQL}`).get(slug);
  if (!c) throw ApiError.notFound('Course');
  return c;
}

export function publicOutline(slug) {
  const c = publicCourseBySlug(slug);
  const lessons = db.prepare(`SELECT l.id, l.module_id, l.title, l.type, l.duration_min, l.is_preview, ${PLAYABLE_SQL} AS playable
    FROM course_lessons l JOIN course_modules mo ON mo.id = l.module_id
    WHERE l.course_id = ? AND l.status = 'published' ORDER BY mo.position, mo.id, l.position, l.id`).all(c.id);
  const modules = db.prepare('SELECT id, title, description FROM course_modules WHERE course_id = ? ORDER BY position, id').all(c.id)
    .map((m) => {
      const ls = lessons.filter((l) => l.module_id === m.id);
      return {
        id: m.id, title: m.title, description: m.description, lesson_count: ls.length,
        duration_min: ls.reduce((s, l) => s + (l.duration_min || 0), 0),
        lessons: ls.map((l) => ({ id: l.id, title: l.title, type: l.type, duration_min: l.duration_min, is_preview: !!l.is_preview, playable: !!l.playable })),
      };
    }).filter((m) => m.lessons.length);
  return {
    modules,
    totals: {
      modules: modules.length, lessons: lessons.length, duration_min: lessons.reduce((s, l) => s + (l.duration_min || 0), 0),
      previews: lessons.filter((l) => l.is_preview).length,
    },
  };
}

function publicLessonRow(lessonId) {
  const l = db.prepare(`SELECT l.*, mo.title AS module_title, c.slug AS course_slug FROM course_lessons l
    JOIN course_modules mo ON mo.id = l.module_id JOIN courses c ON c.id = l.course_id
    WHERE l.id = ? AND l.status = 'published' AND ${PUBLIC_COURSE_SQL} AND ${PLAYABLE_SQL}`).get(lessonId);
  if (!l) throw ApiError.notFound('Preview');
  return l;
}

export function publicLesson(lessonId) {
  const l = publicLessonRow(lessonId);
  let content = null;
  if (l.type === 'video') content = { source: 'youtube', youtube_id: l.youtube_id };
  else if (l.type === 'text') content = { body_html: renderMarkdown(l.body) };
  else if (l.type === 'notes') {
    const m = db.prepare('SELECT title, url, file_path, file_name FROM materials WHERE id = ?').get(l.material_id);
    if (!m) throw ApiError.notFound('Preview');
    content = {
      title: m.title, file_url: m.file_path ? `/api/v1/public/lessons/${l.id}/file` : null,
      link_url: m.file_path ? null : (/^https?:\/\//i.test(m.url || '') ? m.url : null), file_name: m.file_path ? m.file_name : null,
    };
  }
  return { id: l.id, title: l.title, type: l.type, duration_min: l.duration_min, course_slug: l.course_slug, module_title: l.module_title, content };
}

export function publicLessonFile(lessonId) {
  const l = publicLessonRow(lessonId);
  if (l.type !== 'notes') throw ApiError.notFound('File');
  const m = db.prepare('SELECT id, file_path, file_name, mime_type FROM materials WHERE id = ?').get(l.material_id);
  if (!m?.file_path) throw ApiError.notFound('File');
  return { rel: m.file_path, mime: m.mime_type, name: m.file_name || `material-${m.id}` };
}
