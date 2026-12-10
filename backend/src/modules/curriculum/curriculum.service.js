// §39.3 Course builder: builder course list, curriculum tree, modules, lessons, ordering, pickers, publish, duplicate, cover.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm } from '../../utils/pagination.js';
import { inList } from '../../utils/scope.js';
import { slugify } from '../../utils/sql.js';
import { removeStored, resolveStored, uploadsRoot } from '../../utils/uploads.js';
import { renderMarkdown } from '../../utils/markdown.js';
import { staffCanSee, youtubeIdFrom } from '../recordings/recordings.service.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { assertEditor, editableCourseIds, managesAllCourses, ownsBatch, findCourse } from './curriculum.access.js';
import { shapeCourseRow, staffCoverUrl } from './course-fields.js';

const now = () => new Date().toISOString();
const touchCourse = (courseId) => db.prepare('UPDATE courses SET updated_at = ? WHERE id = ?').run(now(), courseId);

// ---------- shapes ----------
const LESSON_SELECT = `
  SELECT l.*, mo.title AS module_title,
         r.title AS recording_title, r.status AS recording_status, r.source AS recording_source, r.deleted_at AS recording_deleted,
         m.title AS material_title, m.type AS material_type, (m.file_path IS NOT NULL) AS material_has_file,
         lc.title AS class_title, lc.starts_at AS class_starts_at, lc.status AS class_status,
         t.title AS test_title, t.status AS test_status,
         a.title AS assignment_title, a.status AS assignment_status
  FROM course_lessons l
  JOIN course_modules mo ON mo.id = l.module_id
  LEFT JOIN recordings r ON r.id = l.recording_id
  LEFT JOIN materials m ON m.id = l.material_id
  LEFT JOIN live_classes lc ON lc.id = l.class_id
  LEFT JOIN tests t ON t.id = l.test_id
  LEFT JOIN assignments a ON a.id = l.assignment_id`;

/** Content present for the lesson's type (a published lesson must be complete). */
export function lessonComplete(l) {
  switch (l.type) {
    case 'video':
      return (l.video_source === 'recording' && l.recording_id != null)
        || (l.video_source === 'youtube' && !!l.youtube_id)
        || (l.video_source === 'upload' && !!l.video_path);
    case 'notes': return l.material_id != null;
    case 'live_class': return l.class_id != null;
    case 'test': return l.test_id != null;
    case 'assignment': return l.assignment_id != null;
    case 'text': return typeof l.body === 'string' && l.body.trim().length > 0;
    default: return false;
  }
}

function refOf(l) {
  if (l.type === 'video' && l.video_source === 'recording' && l.recording_id) {
    return { kind: 'recording', id: l.recording_id, title: l.recording_title, status: l.recording_deleted ? 'deleted' : l.recording_status, source: l.recording_source };
  }
  if (l.type === 'video' && l.video_source === 'youtube' && l.youtube_id) return { kind: 'youtube', id: l.youtube_id, title: `YouTube video ${l.youtube_id}` };
  if (l.type === 'video' && l.video_source === 'upload' && l.video_path) return { kind: 'upload', title: l.video_name, size: l.video_size };
  if (l.type === 'notes' && l.material_id) return { kind: 'material', id: l.material_id, title: l.material_title, material_type: l.material_type, has_file: !!l.material_has_file };
  if (l.type === 'live_class' && l.class_id) return { kind: 'class', id: l.class_id, title: l.class_title, starts_at: l.class_starts_at, status: l.class_status };
  if (l.type === 'test' && l.test_id) return { kind: 'test', id: l.test_id, title: l.test_title, status: l.test_status };
  if (l.type === 'assignment' && l.assignment_id) return { kind: 'assignment', id: l.assignment_id, title: l.assignment_title, status: l.assignment_status };
  return null;
}

/** Staff lesson JSON (video_path never returned). */
export function shapeLesson(l) {
  return {
    id: l.id, module_id: l.module_id, course_id: l.course_id, module_title: l.module_title, title: l.title, type: l.type,
    status: l.status, is_preview: !!l.is_preview, duration_min: l.duration_min, position: l.position,
    video_source: l.video_source, recording_id: l.recording_id, youtube_id: l.youtube_id, has_video_file: !!l.video_path,
    video_name: l.video_name, video_size: l.video_size, material_id: l.material_id, class_id: l.class_id, test_id: l.test_id,
    assignment_id: l.assignment_id, body: l.body, body_html: l.type === 'text' && l.body ? renderMarkdown(l.body) : null,
    public_file: !!l.public_file, ref: refOf(l), complete: lessonComplete(l), created_at: l.created_at, updated_at: l.updated_at,
  };
}

const findLessonRaw = (id) => db.prepare(`${LESSON_SELECT} WHERE l.id = ?`).get(id);
function findModule(id) {
  const m = db.prepare('SELECT * FROM course_modules WHERE id = ?').get(id);
  if (!m) throw ApiError.notFound('Module');
  return m;
}

// ---------- builder course list ----------
export function builderCourses(user, { search, status }) {
  const ids = editableCourseIds(user);
  const where = [];
  const params = [];
  if (ids) { where.push(`c.id IN (${inList(ids)})`); params.push(...ids); }
  if (status) { where.push('c.status = ?'); params.push(status); }
  if (search) { where.push("(c.title LIKE ? ESCAPE '\\' OR c.slug LIKE ? ESCAPE '\\')"); params.push(likeTerm(search), likeTerm(search)); }
  const rows = db.prepare(`
    SELECT c.id, c.slug, c.title, c.status, c.is_active, c.cover_path, c.updated_at, c.created_at, c.category_id,
           cat.name AS category_name,
           (SELECT COUNT(*) FROM course_modules mo WHERE mo.course_id = c.id) AS module_count,
           (SELECT COUNT(*) FROM course_lessons l WHERE l.course_id = c.id) AS lesson_count,
           (SELECT COUNT(*) FROM course_lessons l WHERE l.course_id = c.id AND l.status = 'published') AS published_lesson_count
    FROM courses c JOIN categories cat ON cat.id = c.category_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY COALESCE(c.updated_at, c.created_at) DESC, c.id DESC`).all(...params);
  const manage = managesAllCourses(user);
  return rows.map((r) => ({ ...shapeCourseRow(r), can_manage_course: manage }));
}

// ---------- curriculum tree ----------
export function publishIssues(courseId) {
  const modules = db.prepare('SELECT COUNT(*) AS n FROM course_modules WHERE course_id = ?').get(courseId).n;
  const issues = [];
  if (!modules) issues.push('Add at least one module');
  const ok = db.prepare(`SELECT 1 FROM course_modules mo WHERE mo.course_id = ?
      AND EXISTS (SELECT 1 FROM course_lessons l WHERE l.module_id = mo.id AND l.status = 'published') LIMIT 1`).get(courseId);
  if (!ok) issues.push('Publish at least one lesson in a module');
  return issues;
}

export function curriculum(user, courseId) {
  const c = assertEditor(user, courseId);
  const course = db.prepare(`SELECT c.*, cat.name AS category_name, cat.slug AS category_slug
    FROM courses c JOIN categories cat ON cat.id = c.category_id WHERE c.id = ?`).get(c.id);
  const modules = db.prepare(`SELECT mo.*, s.name AS subject_name FROM course_modules mo LEFT JOIN subjects s ON s.id = mo.subject_id
    WHERE mo.course_id = ? ORDER BY mo.position, mo.id`).all(c.id);
  const lessons = db.prepare(`${LESSON_SELECT} WHERE l.course_id = ? ORDER BY l.position, l.id`).all(c.id).map(shapeLesson);
  const byModule = new Map(modules.map((m) => [m.id, []]));
  for (const l of lessons) byModule.get(l.module_id)?.push(l);
  const outModules = modules.map((m) => {
    const ls = byModule.get(m.id);
    return {
      id: m.id, course_id: m.course_id, title: m.title, description: m.description, subject_id: m.subject_id, subject_name: m.subject_name,
      position: m.position, lesson_count: ls.length, duration_min: ls.reduce((s, l) => s + (l.duration_min || 0), 0), lessons: ls,
      created_at: m.created_at, updated_at: m.updated_at,
    };
  });
  const subjects = db.prepare('SELECT id, name FROM subjects WHERE course_id = ? ORDER BY id').all(c.id).map((s) => ({ ...s }));
  return {
    course: { ...shapeCourseRow(course), subjects },
    modules: outModules,
    totals: {
      modules: modules.length,
      lessons: lessons.length,
      published_lessons: lessons.filter((l) => l.status === 'published').length,
      duration_min: lessons.reduce((s, l) => s + (l.duration_min || 0), 0),
    },
    can_manage_course: managesAllCourses(user),
    publish_issues: publishIssues(c.id),
  };
}

// ---------- positions ----------
function renumberModules(courseId) {
  const ids = db.prepare('SELECT id FROM course_modules WHERE course_id = ? ORDER BY position, id').all(courseId);
  const upd = db.prepare('UPDATE course_modules SET position = ? WHERE id = ?');
  ids.forEach((r, i) => upd.run(i + 1, r.id));
}
function renumberLessons(moduleId) {
  const ids = db.prepare('SELECT id FROM course_lessons WHERE module_id = ? ORDER BY position, id').all(moduleId);
  const upd = db.prepare('UPDATE course_lessons SET position = ? WHERE id = ?');
  ids.forEach((r, i) => upd.run(i + 1, r.id));
}

// ---------- modules ----------
function assertSubject(courseId, subjectId) {
  if (subjectId == null) return;
  if (!db.prepare('SELECT 1 FROM subjects WHERE id = ? AND course_id = ?').get(subjectId, courseId)) {
    throw ApiError.validation('Subject does not belong to this course', [{ field: 'subject_id', message: 'Unknown subject for this course' }]);
  }
}

const moduleOut = (id) => {
  const m = db.prepare('SELECT mo.*, s.name AS subject_name FROM course_modules mo LEFT JOIN subjects s ON s.id = mo.subject_id WHERE mo.id = ?').get(id);
  return { ...m };
};

export function createModule(user, courseId, d) {
  const c = assertEditor(user, courseId);
  assertSubject(c.id, d.subject_id);
  const id = transaction(() => {
    const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM course_modules WHERE course_id = ?').get(c.id).p;
    const res = db.prepare('INSERT INTO course_modules (course_id, subject_id, title, description, position) VALUES (?, ?, ?, ?, ?)')
      .run(c.id, d.subject_id ?? null, d.title, d.description ?? null, pos);
    touchCourse(c.id);
    return Number(res.lastInsertRowid);
  });
  return moduleOut(id);
}

export function updateModule(user, moduleId, d) {
  const m = findModule(moduleId);
  assertEditor(user, m.course_id);
  if (d.subject_id !== undefined) assertSubject(m.course_id, d.subject_id);
  const cols = ['title', 'description', 'subject_id'].filter((k) => d[k] !== undefined);
  db.prepare(`UPDATE course_modules SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...cols.map((k) => d[k]), now(), m.id);
  touchCourse(m.course_id);
  return moduleOut(m.id);
}

export function deleteModule(user, moduleId) {
  const m = findModule(moduleId);
  assertEditor(user, m.course_id);
  const files = db.prepare('SELECT video_path FROM course_lessons WHERE module_id = ? AND video_path IS NOT NULL').all(m.id).map((r) => r.video_path);
  const lessons = db.prepare('SELECT COUNT(*) AS n FROM course_lessons WHERE module_id = ?').get(m.id).n;
  transaction(() => {
    db.prepare('DELETE FROM course_modules WHERE id = ?').run(m.id);
    renumberModules(m.course_id);
    touchCourse(m.course_id);
  });
  for (const f of files) removeStored(f);
  return { ...m, deleted_lessons: lessons };
}

// ---------- ordering ----------
export function reorder(user, courseId, { modules }) {
  const c = assertEditor(user, courseId);
  const haveModules = db.prepare('SELECT id FROM course_modules WHERE course_id = ?').all(c.id).map((r) => r.id);
  const haveLessons = db.prepare('SELECT id FROM course_lessons WHERE course_id = ?').all(c.id).map((r) => r.id);
  const gotModules = modules.map((m) => m.id);
  const gotLessons = modules.flatMap((m) => m.lessons);
  const sameSet = (a, b) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));
  if (!sameSet(gotModules, haveModules)) {
    throw ApiError.validation('The order must list every module of the course exactly once', [{ field: 'modules', message: 'Module list does not match the course' }]);
  }
  if (!sameSet(gotLessons, haveLessons)) {
    throw ApiError.validation('The order must list every lesson of the course exactly once', [{ field: 'modules.lessons', message: 'Lesson list does not match the course' }]);
  }
  transaction(() => {
    const updM = db.prepare('UPDATE course_modules SET position = ? WHERE id = ?');
    const updL = db.prepare('UPDATE course_lessons SET module_id = ?, position = ? WHERE id = ?');
    modules.forEach((m, i) => {
      updM.run(i + 1, m.id);
      m.lessons.forEach((lid, j) => updL.run(m.id, j + 1, lid));
    });
    touchCourse(c.id);
  });
  return curriculum(user, c.id);
}

// ---------- lessons ----------
const TYPE_FIELDS = {
  video: ['video_source', 'recording_id', 'youtube_id', 'video_path', 'video_name', 'video_mime', 'video_size'],
  notes: ['material_id', 'public_file'],
  live_class: ['class_id'],
  test: ['test_id'],
  assignment: ['assignment_id'],
  text: ['body'],
};
const ALL_CONTENT_FIELDS = Object.values(TYPE_FIELDS).flat();
const blank = (k) => (k === 'public_file' ? 0 : null);

const bad = (field, message) => ApiError.validation(message, [{ field, message }]);

/** Validate a referenced item: exists, same course, in the editor's scope. Returns nothing; throws 400/403. */
function checkRef(user, courseId, field, refId) {
  if (refId == null) return;
  if (field === 'recording_id') {
    const r = db.prepare(`SELECT r.*, b.teacher_id FROM recordings r LEFT JOIN batches b ON b.id = r.batch_id
      WHERE r.id = ? AND r.deleted_at IS NULL`).get(refId);
    if (!r || r.course_id !== courseId) throw bad(field, 'Recording not found in this course');
    if (r.visibility === 'staff') throw bad(field, 'Staff-only recordings cannot be used in lessons');
    if (r.status !== 'ready') throw bad(field, `This recording is ${r.status}`);
    if (!managesAllCourses(user) && !staffCanSee(user, r)) throw ApiError.forbidden('You can only use recordings of your own batches');
  } else if (field === 'material_id') {
    const m = db.prepare('SELECT course_id FROM materials WHERE id = ?').get(refId);
    if (!m || m.course_id !== courseId) throw bad(field, 'Material not found in this course');
  } else if (field === 'class_id') {
    const k = db.prepare('SELECT b.course_id, b.id AS batch_id FROM live_classes lc JOIN batches b ON b.id = lc.batch_id WHERE lc.id = ?').get(refId);
    if (!k || k.course_id !== courseId) throw bad(field, 'Live class not found in this course');
    if (!ownsBatch(user, k.batch_id)) throw ApiError.forbidden('You can only link classes of your own batches');
  } else if (field === 'test_id' || field === 'assignment_id') {
    const table = field === 'test_id' ? 'tests' : 'assignments';
    const t = db.prepare(`SELECT course_id, batch_id FROM ${table} WHERE id = ?`).get(refId);
    const label = field === 'test_id' ? 'Test' : 'Assignment';
    if (!t || t.course_id !== courseId) throw bad(field, `${label} not found in this course`);
    if (!ownsBatch(user, t.batch_id)) throw ApiError.forbidden(`You can only link ${label.toLowerCase()}s of your own batches`);
  }
}

function youtubeId(input) {
  const v = String(input).trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(v)) return v;
  const id = youtubeIdFrom(v);
  if (!id) throw bad('youtube_url', 'Enter a YouTube link (watch, youtu.be, embed or shorts) or an 11-character video id');
  return id;
}

/**
 * Build the column changes for a create (existing = null) or update. Returns { set, removeFiles }.
 * upload = req.upload for a new mp4 (video lessons only).
 */
function lessonChanges(user, courseId, d, existing, upload) {
  const set = {};
  const removeFiles = [];
  const type = d.type ?? existing?.type;
  if (upload && type !== 'video') throw bad('video', 'A video file can only be uploaded for a video lesson');
  if (d.public_file !== undefined && !managesAllCourses(user)) {
    throw ApiError.forbidden('Only course managers can make a material public on the website');
  }
  for (const k of ['title', 'status']) if (d[k] !== undefined) set[k] = d[k];
  if (d.is_preview !== undefined) set.is_preview = d.is_preview ? 1 : 0;
  if (d.duration_min !== undefined) set.duration_min = d.duration_min;
  if (!existing || (d.type !== undefined && d.type !== existing.type)) {
    set.type = type;
    // Type change: every content column of other types is cleared.
    if (existing) {
      for (const k of ALL_CONTENT_FIELDS) if (!TYPE_FIELDS[type].includes(k)) set[k] = blank(k);
      if (existing.video_path && type !== 'video') removeFiles.push(existing.video_path);
    }
  }
  // Fields that do not belong to the (new) type are refused, so a request cannot silently drop data.
  const foreign = {
    recording_id: 'video', youtube_url: 'video', material_id: 'notes', public_file: 'notes', class_id: 'live_class',
    test_id: 'test', assignment_id: 'assignment', body: 'text', remove_video: 'video',
  };
  for (const [k, t] of Object.entries(foreign)) {
    if (d[k] !== undefined && d[k] !== null && d[k] !== false && t !== type) throw bad(k, `"${k}" does not apply to a ${type} lesson`);
  }

  if (type === 'video') {
    const sources = [d.recording_id != null && 'recording', d.youtube_url != null && 'youtube', upload && 'upload'].filter(Boolean);
    if (sources.length > 1) throw bad('video', 'Choose one video source: a recording, a YouTube link or an uploaded file');
    const oldPath = existing?.video_path;
    const dropUpload = () => {
      if (oldPath) removeFiles.push(oldPath);
      Object.assign(set, { video_path: null, video_name: null, video_mime: null, video_size: null });
    };
    if (sources[0] === 'recording') {
      checkRef(user, courseId, 'recording_id', d.recording_id);
      Object.assign(set, { video_source: 'recording', recording_id: d.recording_id, youtube_id: null });
      dropUpload();
    } else if (sources[0] === 'youtube') {
      Object.assign(set, { video_source: 'youtube', youtube_id: youtubeId(d.youtube_url), recording_id: null });
      dropUpload();
    } else if (sources[0] === 'upload') {
      if (oldPath) removeFiles.push(oldPath);
      Object.assign(set, {
        video_source: 'upload', recording_id: null, youtube_id: null,
        video_path: upload.rel, video_name: upload.name, video_mime: upload.mime, video_size: upload.size,
      });
    } else {
      // Explicit clears (null) of the current source.
      const cur = existing?.video_source;
      if ((d.recording_id === null && cur === 'recording') || (d.youtube_url === null && cur === 'youtube')
        || (d.remove_video && cur === 'upload')) {
        Object.assign(set, { video_source: null, recording_id: null, youtube_id: null });
        if (cur === 'upload') dropUpload();
      }
    }
  } else if (type === 'notes') {
    if (d.material_id !== undefined) { checkRef(user, courseId, 'material_id', d.material_id); set.material_id = d.material_id; }
    if (d.public_file !== undefined) set.public_file = d.public_file ? 1 : 0;
  } else if (type === 'live_class') {
    if (d.class_id !== undefined) { checkRef(user, courseId, 'class_id', d.class_id); set.class_id = d.class_id; }
  } else if (type === 'test') {
    if (d.test_id !== undefined) { checkRef(user, courseId, 'test_id', d.test_id); set.test_id = d.test_id; }
  } else if (type === 'assignment') {
    if (d.assignment_id !== undefined) { checkRef(user, courseId, 'assignment_id', d.assignment_id); set.assignment_id = d.assignment_id; }
  } else if (type === 'text') {
    if (d.body !== undefined) set.body = d.body;
  }

  const merged = { ...(existing || {}), ...set };
  if ((merged.status ?? 'draft') === 'published' && !lessonComplete(merged)) {
    throw bad('status', 'Add the lesson content before publishing it (or save it as a draft)');
  }
  return { set, removeFiles };
}

export function getLesson(user, lessonId) {
  const l = findLessonRaw(lessonId);
  if (!l) throw ApiError.notFound('Lesson');
  assertEditor(user, l.course_id);
  return shapeLesson(l);
}

export function createLesson(user, moduleId, d, upload) {
  const m = findModule(moduleId);
  assertEditor(user, m.course_id);
  const { set } = lessonChanges(user, m.course_id, d, null, upload);
  const id = transaction(() => {
    const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM course_lessons WHERE module_id = ?').get(m.id).p;
    const cols = { ...set, module_id: m.id, course_id: m.course_id, position: pos, created_by: user.id, status: set.status ?? 'draft' };
    const keys = Object.keys(cols);
    const res = db.prepare(`INSERT INTO course_lessons (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => cols[k]));
    touchCourse(m.course_id);
    return Number(res.lastInsertRowid);
  });
  return shapeLesson(findLessonRaw(id));
}

export function updateLesson(user, lessonId, d, upload) {
  const l = db.prepare('SELECT * FROM course_lessons WHERE id = ?').get(lessonId);
  if (!l) throw ApiError.notFound('Lesson');
  assertEditor(user, l.course_id);
  const { set, removeFiles } = lessonChanges(user, l.course_id, d, l, upload);
  const keys = Object.keys(set);
  if (!keys.length && !upload) throw ApiError.validation('Nothing to update');
  transaction(() => {
    db.prepare(`UPDATE course_lessons SET ${[...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => set[k]), now(), l.id);
    touchCourse(l.course_id);
  });
  for (const f of removeFiles) if (f !== set.video_path) removeStored(f);
  return shapeLesson(findLessonRaw(l.id));
}

export function deleteLesson(user, lessonId) {
  const l = db.prepare('SELECT * FROM course_lessons WHERE id = ?').get(lessonId);
  if (!l) throw ApiError.notFound('Lesson');
  assertEditor(user, l.course_id);
  transaction(() => {
    db.prepare('DELETE FROM course_lessons WHERE id = ?').run(l.id);
    renumberLessons(l.module_id);
    touchCourse(l.course_id);
  });
  if (l.video_path) removeStored(l.video_path);
  return { id: l.id, course_id: l.course_id, module_id: l.module_id, title: l.title, type: l.type };
}

// ---------- pickers ----------
export function sources(user, courseId, { type, search }) {
  const c = assertEditor(user, courseId);
  const scoped = !managesAllCourses(user);
  const like = search ? likeTerm(search) : null;
  const s = (col) => (like ? ` AND ${col} LIKE ? ESCAPE '\\'` : '');
  const sp = like ? [like] : [];
  const mine = scoped ? db.prepare('SELECT id FROM batches WHERE teacher_id = ?').all(user.id).map((r) => r.id) : [];
  const batchScope = (col) => (scoped ? ` AND (${col} IS NULL OR ${col} IN (${inList(mine)}))` : '');
  const fmt = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : '');

  if (type === 'recording') {
    const rows = db.prepare(`SELECT r.*, b.name AS batch_name, b.teacher_id FROM recordings r LEFT JOIN batches b ON b.id = r.batch_id
      WHERE r.course_id = ? AND r.deleted_at IS NULL AND r.status = 'ready' AND r.visibility <> 'staff'${s('r.title')}
      ORDER BY COALESCE(r.recorded_at, r.created_at) DESC LIMIT 200`).all(c.id, ...sp);
    return rows.filter((r) => !scoped || staffCanSee(user, r)).slice(0, 50).map((r) => ({
      id: r.id, title: r.title, status: r.status,
      subtitle: [r.source === 'external' ? (r.youtube_video_id ? 'YouTube' : 'External link') : r.source === 'upload' ? 'Uploaded video' : 'Live capture',
        r.batch_name, r.duration_sec ? `${Math.round(r.duration_sec / 60)} min` : null, fmt(r.recorded_at)].filter(Boolean).join(' · '),
      duration_min: r.duration_sec ? Math.max(1, Math.round(r.duration_sec / 60)) : null,
    }));
  }
  if (type === 'material') {
    return db.prepare(`SELECT m.id, m.title, m.type, m.file_name, (m.file_path IS NOT NULL) AS has_file, s.name AS subject_name
      FROM materials m LEFT JOIN subjects s ON s.id = m.subject_id WHERE m.course_id = ?${s('m.title')}
      ORDER BY m.created_at DESC LIMIT 50`).all(c.id, ...sp)
      .map((m) => ({ id: m.id, title: m.title, subtitle: [m.type.toUpperCase(), m.subject_name, m.has_file ? m.file_name : 'Link'].filter(Boolean).join(' · ') }));
  }
  if (type === 'test') {
    return db.prepare(`SELECT t.id, t.title, t.type, t.status, t.duration_min, b.name AS batch_name FROM tests t LEFT JOIN batches b ON b.id = t.batch_id
      WHERE t.course_id = ?${batchScope('t.batch_id')}${s('t.title')} ORDER BY t.created_at DESC LIMIT 50`).all(c.id, ...mine.filter(() => scoped), ...sp)
      .map((t) => ({ id: t.id, title: t.title, status: t.status, subtitle: [t.type, `${t.duration_min} min`, t.batch_name || 'All batches', t.status].join(' · '), duration_min: t.duration_min }));
  }
  if (type === 'assignment') {
    return db.prepare(`SELECT a.id, a.title, a.status, a.due_at, b.name AS batch_name FROM assignments a LEFT JOIN batches b ON b.id = a.batch_id
      WHERE a.course_id = ?${batchScope('a.batch_id')}${s('a.title')} ORDER BY a.created_at DESC LIMIT 50`).all(c.id, ...mine.filter(() => scoped), ...sp)
      .map((a) => ({ id: a.id, title: a.title, status: a.status, subtitle: [`Due ${fmt(a.due_at)}`, a.batch_name || 'All batches', a.status].join(' · ') }));
  }
  // class
  return db.prepare(`SELECT lc.id, lc.title, lc.starts_at, lc.duration_min, lc.status, b.name AS batch_name FROM live_classes lc
    JOIN batches b ON b.id = lc.batch_id WHERE b.course_id = ?${scoped ? ` AND b.teacher_id = ?` : ''}${s('lc.title')}
    ORDER BY lc.starts_at DESC LIMIT 50`).all(c.id, ...(scoped ? [user.id] : []), ...sp)
    .map((k) => ({ id: k.id, title: k.title, status: k.status, subtitle: [k.batch_name, fmt(k.starts_at), k.status].join(' · '), duration_min: k.duration_min }));
}

// ---------- course status ----------
export function publishCourse(courseId) {
  const c = findCourse(courseId);
  const issues = publishIssues(c.id);
  if (issues.length) {
    throw new ApiError('CONFLICT', `The course cannot be published yet: ${issues.join('; ')}`, issues.map((m) => ({ field: null, message: m })));
  }
  const t = now();
  db.prepare("UPDATE courses SET status = 'published', is_active = 1, published_at = COALESCE(published_at, ?), updated_at = ? WHERE id = ?").run(t, t, c.id);
  return c;
}

export function setCourseStatus(courseId, status) {
  const c = findCourse(courseId);
  db.prepare('UPDATE courses SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), c.id);
  return c;
}

// ---------- cover ----------
export function setCover(courseId, upload) {
  const c = findCourse(courseId);
  db.prepare('UPDATE courses SET cover_path = ?, updated_at = ? WHERE id = ?').run(upload.rel, now(), c.id);
  if (c.cover_path) removeStored(c.cover_path);
  return { cover_url: staffCoverUrl({ id: c.id, cover_path: upload.rel }) };
}

export function removeCover(courseId) {
  const c = findCourse(courseId);
  db.prepare('UPDATE courses SET cover_path = NULL, updated_at = ? WHERE id = ?').run(now(), c.id);
  if (c.cover_path) removeStored(c.cover_path);
  return { cover_url: null };
}

/** Staff cover: courses.read, editor scope, or a publicly visible course. */
export function coverForStaff(user, courseId) {
  const c = findCourse(courseId);
  const publicCourse = c.is_active === 1 && c.status === 'published';
  const staff = hasPermission(user, 'courses.read') || hasPermission(user, 'courses.manage');
  if (!publicCourse && !staff && !(hasPermission(user, 'curriculum.edit') && editableCourseIds(user)?.includes(c.id))) {
    throw ApiError.forbidden('You do not have access to this course');
  }
  return coverFile(c);
}

export function coverForPublic(slug) {
  const c = db.prepare("SELECT * FROM courses WHERE slug = ? AND is_active = 1 AND status = 'published'").get(slug);
  if (!c) throw ApiError.notFound('Course');
  return coverFile(c);
}

function coverFile(c) {
  if (!c.cover_path) throw ApiError.notFound('Cover image');
  const ext = c.cover_path.split('.').pop().toLowerCase();
  const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }[ext] || 'application/octet-stream';
  return { rel: c.cover_path, mime, name: `${c.slug}-cover.${ext}` };
}

// ---------- duplicate ----------
function copyStored(rel, subdir) {
  const abs = rel ? resolveStored(rel) : null;
  if (!abs || !fs.existsSync(abs)) return null;
  const ext = path.extname(abs).slice(1).toLowerCase();
  const dir = path.join(uploadsRoot(), subdir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const next = `${subdir}/${crypto.randomUUID()}.${ext}`;
  fs.copyFileSync(abs, path.join(uploadsRoot(), next));
  return next;
}

function uniqueSlug(base) {
  const b = base || 'course';
  let slug = b;
  let i = 2;
  while (db.prepare('SELECT 1 FROM courses WHERE slug = ?').get(slug)) slug = `${b}-${i++}`;
  return slug;
}

export function duplicateCourse(user, courseId, { title }) {
  const src = findCourse(courseId);
  const newTitle = title || `${src.title} (copy)`.slice(0, 150);
  const lessons = db.prepare('SELECT * FROM course_lessons WHERE course_id = ? ORDER BY position, id').all(src.id);
  // Files first (outside the transaction); removed again if the insert fails.
  const copied = [];
  const coverCopy = copyStored(src.cover_path, 'covers');
  if (coverCopy) copied.push(coverCopy);
  const videoCopies = new Map();
  for (const l of lessons) {
    if (l.video_path) {
      const v = copyStored(l.video_path, 'lessons');
      if (v) { videoCopies.set(l.id, v); copied.push(v); }
    }
  }
  try {
    return transaction(() => {
      const t = now();
      const slug = uniqueSlug(slugify(newTitle));
      const res = db.prepare(`INSERT INTO courses (category_id, slug, title, short_description, description, level, fee, is_active,
          overview, outcomes, requirements, language, fee_text, cover_path, status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'draft', ?)`)
        .run(src.category_id, slug, newTitle, src.short_description, src.description, src.level, src.fee,
          src.overview, src.outcomes, src.requirements, src.language, src.fee_text, coverCopy, t);
      const newId = Number(res.lastInsertRowid);
      const subjMap = new Map();
      for (const s of db.prepare('SELECT id, name FROM subjects WHERE course_id = ? ORDER BY id').all(src.id)) {
        subjMap.set(s.id, Number(db.prepare('INSERT INTO subjects (course_id, name) VALUES (?, ?)').run(newId, s.name).lastInsertRowid));
      }
      const modMap = new Map();
      for (const m of db.prepare('SELECT * FROM course_modules WHERE course_id = ? ORDER BY position, id').all(src.id)) {
        modMap.set(m.id, Number(db.prepare('INSERT INTO course_modules (course_id, subject_id, title, description, position) VALUES (?, ?, ?, ?, ?)')
          .run(newId, m.subject_id ? subjMap.get(m.subject_id) ?? null : null, m.title, m.description, m.position).lastInsertRowid));
      }
      let unlinked = 0;
      const cols = ['module_id', 'course_id', 'title', 'type', 'status', 'is_preview', 'duration_min', 'position', 'video_source',
        'recording_id', 'youtube_id', 'video_path', 'video_name', 'video_mime', 'video_size', 'material_id', 'class_id', 'test_id',
        'assignment_id', 'body', 'public_file', 'created_by'];
      const ins = db.prepare(`INSERT INTO course_lessons (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
      for (const l of lessons) {
        const row = { ...l, module_id: modMap.get(l.module_id), course_id: newId, created_by: user.id };
        if (l.video_path) row.video_path = videoCopies.get(l.id) ?? null;
        if (l.video_source === 'upload' && !row.video_path) { row.video_source = null; row.status = 'draft'; }
        // Batch-bound items belong to the source course's batches: copied as drafts without the link.
        if (['test', 'assignment', 'live_class'].includes(l.type)) {
          row.test_id = null; row.assignment_id = null; row.class_id = null; row.status = 'draft';
          unlinked += 1;
        }
        ins.run(...cols.map((k) => row[k] ?? (k === 'public_file' || k === 'is_preview' ? 0 : null)));
      }
      return { course: shapeCourseRow(db.prepare('SELECT * FROM courses WHERE id = ?').get(newId)), copied: { modules: modMap.size, lessons: lessons.length }, unlinked };
    });
  } catch (err) {
    for (const f of copied) removeStored(f);
    throw err;
  }
}
