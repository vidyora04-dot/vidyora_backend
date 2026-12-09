import fs from 'node:fs';
import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';
import { assertCourseAccess, inList, isTeacherScoped, studentCourseIds, teacherCourseIds } from '../../utils/scope.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { removeStored, resolveStored, safeFileName } from '../../utils/uploads.js';
import { notify, courseStudentIds } from '../notifications/notifications.service.js';

export const MATERIAL_SELECT = `
  SELECT m.id, m.course_id, m.subject_id, m.title, m.type, m.url, m.description, m.created_by, m.created_at,
         (m.file_path IS NOT NULL) AS has_file, m.file_name, m.file_size, m.mime_type, m.is_downloadable,
         c.title AS course_title, s.name AS subject_name, u.name AS created_by_name
  FROM materials m
  JOIN courses c ON c.id = m.course_id
  LEFT JOIN subjects s ON s.id = m.subject_id
  LEFT JOIN users u ON u.id = m.created_by`;

export const fileUrl = (id) => `/api/v1/materials/${id}/file`;

/** API shape: booleans + file_url (the stored file_path is never exposed). */
export const shapeMaterial = (r) => ({
  ...r,
  has_file: !!r.has_file,
  is_downloadable: r.is_downloadable == null ? true : !!r.is_downloadable,
  file_url: r.has_file ? fileUrl(r.id) : null,
});

const findMaterial = (id) => shapeMaterial(db.prepare(`${MATERIAL_SELECT} WHERE m.id = ?`).get(id));

function notifyNewMaterial(m) {
  notify(courseStudentIds(m.course_id), {
    type: 'material_added', title: `New study material: ${m.title}`,
    body: `${m.course_title}${m.subject_name ? ` · ${m.subject_name}` : ''}`, link: '/portal/student/materials.html',
  });
}

/** Shared list query. courseIds (array) restricts to those courses when provided. */
export function queryMaterials({ courseIds, course_id, subject_id, type }, { search, limit, offset, page }) {
  const where = [];
  const params = [];
  if (courseIds) { where.push(`m.course_id IN (${inList(courseIds)})`); params.push(...courseIds); }
  if (course_id) { where.push('m.course_id = ?'); params.push(course_id); }
  if (subject_id) { where.push('m.subject_id = ?'); params.push(subject_id); }
  if (type) { where.push('m.type = ?'); params.push(type); }
  if (search) { where.push("(m.title LIKE ? ESCAPE '\\' OR m.description LIKE ? ESCAPE '\\')"); params.push(likeTerm(search), likeTerm(search)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM materials m ${w}`).get(...params).n;
  const rows = db.prepare(`${MATERIAL_SELECT} ${w} ORDER BY m.created_at DESC, m.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map(shapeMaterial), meta: pageMeta({ page, limit }, total) };
}

export function list(user, filters, pg) {
  const courseIds = isTeacherScoped(user) ? teacherCourseIds(user.id) : undefined;
  return queryMaterials({ ...filters, courseIds }, pg);
}

function assertCourseAndSubject(user, d) {
  if (!db.prepare('SELECT 1 FROM courses WHERE id = ?').get(d.course_id)) {
    throw ApiError.validation('Course does not exist', [{ field: 'course_id', message: 'Unknown course' }]);
  }
  assertCourseAccess(user, d.course_id);
  if (d.subject_id != null) {
    const s = db.prepare('SELECT course_id FROM subjects WHERE id = ?').get(d.subject_id);
    if (!s || s.course_id !== d.course_id) throw ApiError.validation('Subject does not belong to this course', [{ field: 'subject_id', message: 'Invalid subject for this course' }]);
  }
}

export function create(user, d) {
  assertCourseAndSubject(user, d);
  const res = db.prepare(`INSERT INTO materials (course_id, subject_id, title, type, url, description, is_downloadable, created_by)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(d.course_id, d.subject_id ?? null, d.title, d.type, d.url, d.description ?? null, d.is_downloadable === false ? 0 : 1, user.id);
  const m = findMaterial(Number(res.lastInsertRowid));
  notifyNewMaterial(m);
  return m;
}

const TYPE_BY_EXT = { pdf: 'pdf', ppt: 'ppt', pptx: 'ppt', mp4: 'recording' };

/** Create a material from an uploaded file (file already validated + stored by the upload middleware). */
export function createFromUpload(user, d, file, ext, mime) {
  assertCourseAndSubject(user, d);
  const rel = `materials/${file.filename}`;
  const type = d.type ?? TYPE_BY_EXT[ext] ?? 'worksheet';
  const id = transaction(() => {
    const res = db.prepare(`INSERT INTO materials (course_id, subject_id, title, type, url, description, file_path, file_name, file_size, mime_type, is_downloadable, created_by)
                            VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`)
      .run(d.course_id, d.subject_id ?? null, d.title, type, d.description ?? null, rel, safeFileName(file.originalname), file.size, mime,
        d.is_downloadable === false ? 0 : 1, user.id);
    const newId = Number(res.lastInsertRowid);
    // url column is NOT NULL (v1); for uploaded files it points at the protected download endpoint.
    db.prepare('UPDATE materials SET url = ? WHERE id = ?').run(fileUrl(newId), newId);
    return newId;
  });
  const m = findMaterial(id);
  notifyNewMaterial(m);
  return m;
}

export function remove(user, id) {
  const m = db.prepare('SELECT id, course_id, title, created_by, file_path FROM materials WHERE id = ?').get(id);
  if (!m) throw ApiError.notFound('Material');
  assertCourseAccess(user, m.course_id);
  db.prepare('DELETE FROM materials WHERE id = ?').run(id);
  if (m.file_path) removeStored(m.file_path);
  const { file_path, ...rest } = m;
  return { ...rest };
}

/**
 * Access check + file location for GET /materials/:id/file.
 * Staff with materials.read (teachers: own courses) or students enrolled in the course.
 */
export function fileFor(user, id, wantDownload) {
  const m = db.prepare('SELECT id, course_id, file_path, file_name, mime_type, is_downloadable FROM materials WHERE id = ?').get(id);
  if (!m) throw ApiError.notFound('Material');
  let staff = false;
  if (hasPermission(user, 'materials.read') && (!isTeacherScoped(user) || teacherCourseIds(user.id).includes(m.course_id))) staff = true;
  const student = !staff && studentCourseIds(user.id).includes(m.course_id);
  if (!staff && !student) throw ApiError.forbidden('You do not have access to this material');
  if (!m.file_path) throw ApiError.notFound('File');
  if (wantDownload && !staff && !m.is_downloadable) throw ApiError.forbidden('Downloading is disabled for this material; you can view it online');
  const abs = resolveStored(m.file_path);
  if (!abs || !fs.existsSync(abs)) throw ApiError.notFound('File');
  return { abs, name: m.file_name || `material-${m.id}`, mime: m.mime_type || 'application/octet-stream' };
}
