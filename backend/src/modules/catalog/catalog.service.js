import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';
import { slugify } from '../../utils/sql.js';
import { removeStored } from '../../utils/uploads.js';

const shapeCourse = (c) => (c ? { ...c, is_active: !!c.is_active } : c);
const subjectsOf = (courseId) => db.prepare('SELECT id, name FROM subjects WHERE course_id = ? ORDER BY id').all(courseId).map((s) => ({ ...s }));

// ---------- public ----------
export const publicCategories = () =>
  db.prepare('SELECT id, slug, name, description FROM categories ORDER BY sort_order, id').all().map((c) => ({ ...c }));

export function publicCourses({ category, search }) {
  const where = ['c.is_active = 1'];
  const params = [];
  if (category) { where.push('cat.slug = ?'); params.push(category); }
  if (search) { where.push("(c.title LIKE ? ESCAPE '\\' OR c.short_description LIKE ? ESCAPE '\\')"); params.push(likeTerm(search), likeTerm(search)); }
  return db.prepare(`
    SELECT c.id, c.slug, c.title, c.short_description, c.level, cat.slug AS category_slug, cat.name AS category_name, c.fee
    FROM courses c JOIN categories cat ON cat.id = c.category_id
    WHERE ${where.join(' AND ')} ORDER BY cat.sort_order, c.id`).all(...params).map((c) => ({ ...c }));
}

export function publicCourseBySlug(slug) {
  const c = db.prepare(`
    SELECT c.id, c.slug, c.title, c.short_description, c.description, c.level, c.fee,
           cat.id AS category_id, cat.slug AS category_slug, cat.name AS category_name
    FROM courses c JOIN categories cat ON cat.id = c.category_id
    WHERE c.slug = ? AND c.is_active = 1`).get(slug);
  if (!c) throw ApiError.notFound('Course');
  return { ...c, subjects: subjectsOf(c.id) };
}

// ---------- admin ----------
export const listCategories = () => db.prepare(`
  SELECT cat.id, cat.slug, cat.name, cat.description, cat.sort_order,
         (SELECT COUNT(*) FROM courses c WHERE c.category_id = cat.id) AS course_count
  FROM categories cat ORDER BY cat.sort_order, cat.id`).all().map((c) => ({ ...c }));

export function listCourses({ category_id, category, is_active }, { search, limit, offset, page }) {
  const where = [];
  const params = [];
  if (category_id) { where.push('c.category_id = ?'); params.push(category_id); }
  if (category) { where.push('cat.slug = ?'); params.push(category); }
  if (is_active !== undefined) { where.push('c.is_active = ?'); params.push(is_active ? 1 : 0); }
  if (search) { where.push("(c.title LIKE ? ESCAPE '\\' OR c.slug LIKE ? ESCAPE '\\')"); params.push(likeTerm(search), likeTerm(search)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const from = 'FROM courses c JOIN categories cat ON cat.id = c.category_id';
  const total = db.prepare(`SELECT COUNT(*) AS n ${from} ${w}`).get(...params).n;
  const rows = db.prepare(`
    SELECT c.id, c.category_id, c.slug, c.title, c.short_description, c.description, c.level, c.fee, c.is_active, c.created_at,
           cat.slug AS category_slug, cat.name AS category_name,
           (SELECT COUNT(*) FROM subjects s WHERE s.course_id = c.id) AS subject_count,
           (SELECT COUNT(*) FROM batches b WHERE b.course_id = c.id) AS batch_count
    ${from} ${w} ORDER BY cat.sort_order, c.id LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map(shapeCourse), meta: pageMeta({ page, limit }, total) };
}

export function getCourse(id) {
  const c = db.prepare(`
    SELECT c.*, cat.slug AS category_slug, cat.name AS category_name
    FROM courses c JOIN categories cat ON cat.id = c.category_id WHERE c.id = ?`).get(id);
  if (!c) throw ApiError.notFound('Course');
  return { ...shapeCourse(c), subjects: subjectsOf(id) };
}

function assertCategory(categoryId) {
  if (!db.prepare('SELECT 1 FROM categories WHERE id = ?').get(categoryId)) {
    throw ApiError.validation('Category does not exist', [{ field: 'category_id', message: 'Unknown category' }]);
  }
}

function uniqueSlug(rawBase, excludeId = 0) {
  const base = rawBase || 'course'; // titles without Latin letters (e.g. Hindi) slugify to '' (used to give "-2")
  let slug = base;
  let i = 2;
  while (db.prepare('SELECT 1 FROM courses WHERE slug = ? AND id <> ?').get(slug, excludeId)) slug = `${base}-${i++}`;
  return slug;
}

export function createCourse(d) {
  assertCategory(d.category_id);
  let slug;
  if (d.slug) {
    if (db.prepare('SELECT 1 FROM courses WHERE slug = ?').get(d.slug)) throw ApiError.conflict('A course with this slug already exists');
    slug = d.slug;
  } else {
    slug = uniqueSlug(slugify(d.title));
  }
  const res = db.prepare(`INSERT INTO courses (category_id, slug, title, short_description, description, level, fee, is_active)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(d.category_id, slug, d.title, d.short_description ?? null, d.description ?? null, d.level ?? null, d.fee, d.is_active ? 1 : 0);
  return getCourse(Number(res.lastInsertRowid));
}

export function updateCourse(id, d) {
  getCourse(id);
  if (d.category_id !== undefined) assertCategory(d.category_id);
  if (d.slug !== undefined && db.prepare('SELECT 1 FROM courses WHERE slug = ? AND id <> ?').get(d.slug, id)) {
    throw ApiError.conflict('A course with this slug already exists');
  }
  const cols = ['category_id', 'title', 'slug', 'short_description', 'description', 'level', 'fee', 'is_active'].filter((k) => d[k] !== undefined);
  const vals = cols.map((k) => (typeof d[k] === 'boolean' ? (d[k] ? 1 : 0) : d[k]));
  db.prepare(`UPDATE courses SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...vals, id);
  return getCourse(id);
}

export function deleteCourse(id) {
  const c = getCourse(id);
  const batches = db.prepare('SELECT COUNT(*) AS n FROM batches WHERE course_id = ?').get(id).n;
  if (batches > 0) throw ApiError.conflict(`This course has ${batches} batch(es). Delete them first, or deactivate the course instead.`);
  // Recordings (v4) are never cascaded away silently.
  const hasRecordings = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recordings'").get()
    && db.prepare('SELECT 1 FROM recordings WHERE course_id = ? LIMIT 1').get(id);
  if (hasRecordings) throw ApiError.conflict('This course has recordings. Delete or move them first, or deactivate the course instead.');
  // Files of rows the cascade will delete (review LOW 10): removed from disk after the delete commits.
  const files = db.prepare(`
    SELECT file_path AS p FROM materials WHERE course_id = ? AND file_path IS NOT NULL
    UNION ALL SELECT attachment_path FROM assignments WHERE course_id = ? AND attachment_path IS NOT NULL
    UNION ALL SELECT s.file_path FROM assignment_submissions s JOIN assignments a ON a.id = s.assignment_id
              WHERE a.course_id = ? AND s.file_path IS NOT NULL
    UNION ALL SELECT attachment_path FROM doubts WHERE course_id = ? AND attachment_path IS NOT NULL
    UNION ALL SELECT answer_attachment_path FROM doubts WHERE course_id = ? AND answer_attachment_path IS NOT NULL`)
    .all(id, id, id, id, id).map((r) => r.p);
  transaction(() => {
    db.prepare('DELETE FROM courses WHERE id = ?').run(id);
  });
  for (const f of files) removeStored(f);
  return c;
}

export function addSubject(courseId, name) {
  getCourse(courseId);
  if (db.prepare('SELECT 1 FROM subjects WHERE course_id = ? AND name = ? COLLATE NOCASE').get(courseId, name)) {
    throw ApiError.conflict('This course already has a subject with that name');
  }
  const res = db.prepare('INSERT INTO subjects (course_id, name) VALUES (?, ?)').run(courseId, name);
  return { id: Number(res.lastInsertRowid), course_id: courseId, name };
}

export function deleteSubject(id) {
  const s = db.prepare('SELECT id, course_id, name FROM subjects WHERE id = ?').get(id);
  if (!s) throw ApiError.notFound('Subject');
  db.prepare('DELETE FROM subjects WHERE id = ?').run(id);
  return { ...s };
}
