// §39 course detail fields shared by the catalog (staff + public course JSON) and the curriculum module.
// cover_path is never returned: only a cover_url pointing at a permission-checked route.

export const PUBLIC_COURSE_SQL = "c.is_active = 1 AND c.status = 'published'";
/** Statuses in which enrolled students can still learn (archived = no longer offered publicly). */
export const LEARNABLE_STATUSES = ['published', 'archived'];

export function parseList(v) {
  if (v == null || v === '') return [];
  try {
    const a = JSON.parse(v);
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : [];
  } catch { return []; }
}

export const listToDb = (v) => (v == null ? null : JSON.stringify(v));

/** Cache-busting token: the (random) stored file name's first 8 chars — not a path, changes with every upload. */
const coverVersion = (rel) => String(rel).split('/').pop().slice(0, 8).replace(/[^a-z0-9]/gi, '');

export const staffCoverUrl = (c) => (c?.cover_path ? `/api/v1/courses/${c.id}/cover?v=${coverVersion(c.cover_path)}` : null);
export const publicCoverUrl = (c) => (c?.cover_path ? `/api/v1/public/courses/${encodeURIComponent(c.slug)}/cover?v=${coverVersion(c.cover_path)}` : null);

/** Staff course JSON: booleans, parsed lists, cover_url; drops cover_path. */
export function shapeCourseRow(c) {
  if (!c) return c;
  const { cover_path: coverPath, ...rest } = c;
  const out = { ...rest };
  if ('is_active' in c) out.is_active = !!c.is_active;
  if ('outcomes' in c) out.outcomes = parseList(c.outcomes);
  if ('requirements' in c) out.requirements = parseList(c.requirements);
  if ('cover_path' in c) out.cover_url = staffCoverUrl({ id: c.id, cover_path: coverPath });
  return out;
}

export const COVER_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
