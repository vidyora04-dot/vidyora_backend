import { db } from '../../db/connection.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';

const parseMeta = (m) => { if (m == null) return null; try { return JSON.parse(m); } catch { return m; } };

export function list({ action, entity, user_id }, { search, limit, offset, page }) {
  const where = [];
  const params = [];
  if (action) { where.push("a.action LIKE ? ESCAPE '\\'"); params.push(`${String(action).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`); }
  if (entity) { where.push('a.entity = ?'); params.push(entity); }
  if (user_id) { where.push('a.user_id = ?'); params.push(user_id); }
  if (search) { where.push("(a.action LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')"); const t = likeTerm(search); params.push(t, t, t); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const from = 'FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id';
  const total = db.prepare(`SELECT COUNT(*) AS n ${from} ${w}`).get(...params).n;
  const rows = db.prepare(`SELECT a.id, a.user_id, u.name AS user_name, u.email AS user_email, a.action, a.entity, a.entity_id, a.meta, a.ip, a.created_at
                           ${from} ${w} ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map((r) => ({ ...r, meta: parseMeta(r.meta) })), meta: pageMeta({ page, limit }, total) };
}
