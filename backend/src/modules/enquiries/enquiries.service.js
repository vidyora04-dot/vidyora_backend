import crypto from 'node:crypto';
import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';
import { notify, roleUserIds } from '../notifications/notifications.service.js';
import * as users from '../users/users.service.js';

// Free-session enquiries carry their class (QA §31): class_title / class_starts_at (null when none or deleted).
const WITH_CLASS = (inner) => `SELECT e.*, lc.title AS class_title, lc.starts_at AS class_starts_at
  FROM (${inner}) e LEFT JOIN live_classes lc ON lc.id = e.class_id`;

const get = (id) => db.prepare(WITH_CLASS('SELECT * FROM enquiries WHERE id = ?')).get(id);

/** GET /enquiries/:id */
export function getOne(id) {
  const e = get(id);
  if (!e) throw ApiError.notFound('Enquiry');
  return { ...e };
}

export function create(d) {
  let classId = null;
  if (d.class_id !== undefined) {
    const c = db.prepare(`SELECT id, is_free, status, starts_at, duration_min FROM live_classes WHERE id = ?`).get(d.class_id);
    const upcoming = c && c.is_free && ['scheduled', 'live'].includes(c.status) && Date.parse(c.starts_at) + c.duration_min * 60_000 > Date.now();
    if (!upcoming) throw ApiError.validation('This free session is not available', [{ field: 'class_id', message: 'Not an upcoming free session' }]);
    classId = c.id;
  }
  const res = db.prepare('INSERT INTO enquiries (name, phone, email, course_interest, message, type, class_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(d.name, d.phone, d.email ?? null, d.course_interest ?? null, d.message ?? null, d.type, classId);
  const e = get(Number(res.lastInsertRowid));
  const label = { demo: 'Demo request', contact: 'New enquiry', free_session: 'Free session booking' }[e.type];
  notify(roleUserIds('admin', 'super_admin'), {
    type: 'enquiry_new', title: `${label}: ${e.name}`,
    body: [e.course_interest, e.phone].filter(Boolean).join(' · '), link: '/portal/admin/enquiries.html',
  });
  // Public response: echo only what the visitor submitted (no internal notes).
  return { id: e.id, name: e.name, type: e.type, status: e.status, created_at: e.created_at };
}

export function list({ status, type }, { search, limit, offset, page }) {
  const where = [];
  const params = [];
  if (status) { where.push('status = ?'); params.push(status); }
  if (type) { where.push('type = ?'); params.push(type); }
  if (search) {
    where.push("(name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR course_interest LIKE ? ESCAPE '\\')");
    const t = likeTerm(search);
    params.push(t, t, t, t);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM enquiries ${w}`).get(...params).n;
  const rows = db.prepare(`${WITH_CLASS(`SELECT * FROM enquiries ${w} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)}
    ORDER BY e.created_at DESC, e.id DESC`).all(...params, limit, offset);
  return { rows: rows.map((r) => ({ ...r })), meta: pageMeta({ page, limit }, total) };
}

export function update(id, d) {
  const before = get(id);
  if (!before) throw ApiError.notFound('Enquiry');
  const cols = ['status', 'notes'].filter((k) => d[k] !== undefined);
  db.prepare(`UPDATE enquiries SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((k) => d[k]), id);
  return { enquiry: { ...get(id) }, before: { status: before.status } };
}

// Always satisfies the password policy (letter + digit): random base64url alone lacks a digit ~13% of the time.
const tempPassword = () => `Vid-${crypto.randomBytes(9).toString('base64url')}-${crypto.randomInt(10, 100)}`;

/** Create a student account from an enquiry and mark it converted. */
export function convert(actor, id, d) {
  const e = get(id);
  if (!e) throw ApiError.notFound('Enquiry');
  if (e.converted_user_id != null) {
    throw ApiError.conflict('This enquiry has already been converted to a student account');
  }
  const generated = d.password ? null : tempPassword();
  return transaction(() => {
    const user = users.create(actor, {
      name: d.name ?? e.name, email: d.email, phone: d.phone ?? e.phone, password: d.password ?? generated, role: 'student',
    });
    const note = `Converted to student account #${user.id} (${user.email})`;
    db.prepare("UPDATE enquiries SET status = 'converted', converted_user_id = ?, notes = CASE WHEN notes IS NULL OR notes = '' THEN ? ELSE notes || char(10) || ? END WHERE id = ?")
      .run(user.id, note, note, id);
    const out = { user, enquiry: { ...get(id) } };
    if (generated) out.temp_password = generated;
    return out;
  });
}
