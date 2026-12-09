import { db } from '../../db/connection.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';

const parseMeta = (m) => { if (m == null) return null; try { return JSON.parse(m); } catch { return m; } };
const FROM = 'FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id';

/** WHERE clause for the shared filters: action prefix, entity, user, date range (inclusive, UTC ISO), free-text search. */
function filters({ action, entity, user_id, from, to }, search) {
  const where = [];
  const params = [];
  if (action) { where.push("a.action LIKE ? ESCAPE '\\'"); params.push(`${String(action).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`); }
  if (entity) { where.push('a.entity = ?'); params.push(entity); }
  if (user_id) { where.push('a.user_id = ?'); params.push(user_id); }
  // created_at is stored as strftime('%Y-%m-%dT%H:%M:%fZ') — same shape as toISOString(), so string order = time order
  // (and idx_audit_created serves the range).
  if (from) { where.push('a.created_at >= ?'); params.push(from); }
  if (to) { where.push('a.created_at <= ?'); params.push(to); }
  if (search) { where.push("(a.action LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')"); const t = likeTerm(search); params.push(t, t, t); }
  return { w: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

export function list(query, { search, limit, offset, page }) {
  const { w, params } = filters(query, search);
  const total = db.prepare(`SELECT COUNT(*) AS n ${FROM} ${w}`).get(...params).n;
  const rows = db.prepare(`SELECT a.id, a.user_id, u.name AS user_name, u.email AS user_email, a.action, a.entity, a.entity_id, a.meta, a.ip, a.created_at
                           ${FROM} ${w} ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map((r) => ({ ...r, meta: parseMeta(r.meta) })), meta: pageMeta({ page, limit }, total) };
}

/** §36 GET /audit-logs/facets → distinct actions / entities of the last 365 days (filter suggestions; index range scan). */
export function facets(now = Date.now()) {
  const since = new Date(now - 365 * 86_400_000).toISOString();
  const actions = db.prepare('SELECT action AS k, COUNT(*) AS n FROM audit_logs WHERE created_at >= ? GROUP BY action ORDER BY action LIMIT 500').all(since);
  const entities = db.prepare('SELECT entity AS k, COUNT(*) AS n FROM audit_logs WHERE created_at >= ? AND entity IS NOT NULL GROUP BY entity ORDER BY entity LIMIT 200').all(since);
  return {
    actions: actions.map((r) => ({ value: r.k, count: r.n })),
    entities: entities.map((r) => ({ value: r.k, count: r.n })),
  };
}

/** Max rows in one CSV export (newest first); `truncated` tells the caller to narrow the filters. */
export const EXPORT_MAX_ROWS = 50_000;

/** §36 rows for GET /exports/audit-logs.csv (same filters as the list, newest first, capped). */
export function exportRows(query, search = '') {
  const { w, params } = filters(query, search);
  const rows = db.prepare(`SELECT a.id, a.created_at, u.name AS user_name, u.email AS user_email, a.user_id, a.action, a.entity, a.entity_id, a.ip, a.meta
                           ${FROM} ${w} ORDER BY a.id DESC LIMIT ?`).all(...params, EXPORT_MAX_ROWS + 1);
  return { rows: rows.slice(0, EXPORT_MAX_ROWS), truncated: rows.length > EXPORT_MAX_ROWS };
}
