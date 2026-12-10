// §38.4/38.5 provider meetings of classes: create / update / delete at Zoom, Google Meet or Teams through the job
// queue (lane 'meetings', primary only) with retries + backoff; host links; participants for attendance assist.
// Called from classes.service (create/update/delete) — the class always saves, the meeting follows asynchronously.
import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { enqueue } from '../../utils/jobs.js';
import { isPrimary } from '../../utils/instance.js';
import { nowIso } from '../../utils/sql.js';
import { logger } from '../../utils/logger.js';
import { classMeetingRow, meetingShape, providerJoinUrl, INTEGRATION_PROVIDERS, PROVIDER_NAMES } from '../../utils/meeting.js';
import { notify } from '../notifications/notifications.service.js';
import { PROVIDERS, connected, context } from './integrations.service.js';

export const MAX_SYNC_ATTEMPTS = 8;
export const isIntegration = (p) => INTEGRATION_PROVIDERS.includes(p);
const name = (p) => PROVIDER_NAMES[p] || p;

const byId = (id) => db.prepare('SELECT * FROM class_meetings WHERE id = ?').get(id) || null;

/** Class data needed by the providers (title, times, batch). */
export function classData(classId) {
  if (classId == null) return null;
  return db.prepare(`SELECT lc.id, lc.batch_id, lc.subject_id, lc.title, lc.starts_at, lc.duration_min, lc.status, lc.created_by,
                            lc.recording_url, b.name AS batch_name, b.teacher_id, b.course_id
                     FROM live_classes lc JOIN batches b ON b.id = lc.batch_id WHERE lc.id = ?`).get(classId) || null;
}

/** 409 unless the provider is connected (class form choice). */
export function assertUsable(p) {
  if (!connected(p)) throw ApiError.conflict(`${name(p)} is not connected. Ask the super admin to connect it under Meeting integrations, or choose VIDYORA Live.`);
}

// ---------- scheduling (synchronous, inside the class request) ----------
export const queueSync = (rowId) => (isPrimary() ? enqueue('meeting.sync', () => runSync(rowId), { key: `meet:${rowId}`, lane: 'meetings' }) : false);

function bump(rowId, action) {
  db.prepare(`UPDATE class_meetings SET sync_action = ?, sync_status = 'pending', sync_version = sync_version + 1, sync_attempts = 0,
              next_sync_at = ?, sync_error = NULL, updated_at = ? WHERE id = ?`).run(action, nowIso(), nowIso(), rowId);
  queueSync(rowId);
}

/** New class / provider switch: a pending 'create' row for the class. */
export function attach(classId, provider) {
  const now = nowIso();
  const res = db.prepare(`INSERT INTO class_meetings (class_id, provider, sync_status, sync_action, next_sync_at, created_at, updated_at)
                          VALUES (?, ?, 'pending', 'create', ?, ?, ?)`).run(classId, provider, now, now, now);
  queueSync(Number(res.lastInsertRowid));
}

/** Class deleted or moved to another provider: detach the row and delete the meeting at the provider. */
export function detach(classId) {
  const m = classMeetingRow(classId);
  if (!m) return;
  db.prepare('UPDATE class_meetings SET class_id = NULL, detached_class_id = ?, updated_at = ? WHERE id = ?').run(classId, nowIso(), m.id);
  if (m.sync_status === 'deleted') return;
  bump(m.id, 'delete');
}

/** Title / time / duration changed → update the meeting (a not-yet-created meeting simply picks up the new data). */
export function changed(classId) {
  const m = classMeetingRow(classId);
  if (!m || m.sync_action === 'delete' || m.sync_status === 'deleted') return;
  bump(m.id, m.external_id ? 'update' : 'create');
}

export function cancelled(classId) {
  const m = classMeetingRow(classId);
  if (!m || m.sync_status === 'deleted' || m.sync_action === 'delete') return;
  bump(m.id, 'delete');
}

/** Un-cancelled class: re-create (or keep, if the delete has not happened yet). */
export function uncancelled(classId) {
  const m = classMeetingRow(classId);
  if (!m || m.sync_action !== 'delete') return;
  if (m.sync_status === 'deleted' || !m.external_id) {
    db.prepare(`UPDATE class_meetings SET external_id = NULL, join_url = NULL, meeting_code = NULL, extra = NULL, recording_status = 'none',
                recording_attempts = 0, next_recording_at = NULL, recording_error = NULL WHERE id = ?`).run(m.id);
    bump(m.id, 'create');
  } else bump(m.id, 'update');
}

/** POST /classes/:id/meeting/retry */
export function retry(classId) {
  const m = classMeetingRow(classId);
  if (!m) throw ApiError.notFound('Provider meeting');
  if (m.sync_status === 'synced' || m.sync_status === 'deleted') return meetingShape(m);
  db.prepare("UPDATE class_meetings SET sync_status = 'pending', sync_attempts = 0, next_sync_at = ?, sync_error = NULL, updated_at = ? WHERE id = ?")
    .run(nowIso(), nowIso(), m.id);
  queueSync(m.id);
  return meetingShape(classMeetingRow(classId));
}

// ---------- the job ----------
export const retryBaseMs = () => Number(process.env.INTEGRATIONS_RETRY_BASE_MS) || 30_000;
const backoffMs = (attempt) => Math.min(retryBaseMs() * 2 ** (attempt - 1), 30 * 60_000);
const safeMsg = (err) => String(err?.message || 'Unknown error').slice(0, 300);

function isRetryable(err, attempt) {
  if (err?.retryable) return true;
  if (err?.status === 401 && attempt <= 1) return true; // stale token: dropped below, one more try
  return false;
}

/** Runs one sync of a row: create / update / delete at the provider. Never throws. */
export async function runSync(rowId) {
  const row = byId(rowId);
  if (!row || row.sync_status !== 'pending') return;
  const version = row.sync_version;
  const cls = row.class_id ? classData(row.class_id) : null;
  let action = row.sync_action;
  if (!cls) action = 'delete';
  if (action === 'update' && !row.external_id) action = 'create';
  const done = (sets, params) => {
    // Only settle when nobody changed the class meanwhile (sync_version); otherwise stay pending and run again.
    db.prepare(`UPDATE class_meetings SET ${sets ? `${sets}, ` : ''}
                sync_status = CASE WHEN sync_version = ? THEN ? ELSE 'pending' END,
                sync_action = CASE WHEN sync_version = ? THEN sync_action WHEN sync_action = 'create' AND ? = 'create' THEN 'update' ELSE sync_action END,
                sync_attempts = 0, sync_error = NULL, next_sync_at = ?, updated_at = ? WHERE id = ?`)
      .run(...params, version, action === 'delete' ? 'deleted' : 'synced', version, action, nowIso(), nowIso(), rowId);
    const after = byId(rowId);
    if (after?.sync_status === 'pending') queueSync(rowId);
  };
  if (action === 'delete' && !row.external_id) return done('', []);
  if (!connected(row.provider)) return fail(row, new Error(`${name(row.provider)} is not connected`), true);
  try {
    const ctx = context(row.provider);
    const api = PROVIDERS[row.provider];
    if (action === 'create') {
      const out = await api.createMeeting(ctx, cls, row);
      done('external_id = ?, join_url = ?, meeting_code = ?, extra = ?', [out.external_id, out.join_url, out.meeting_code ?? null, out.extra ? JSON.stringify(out.extra) : null]);
      // Staff lists / teacher calendars keep working off meeting_url: it now holds the attendee link.
      db.prepare('UPDATE live_classes SET meeting_url = ? WHERE id = ?').run(out.join_url, cls.id);
    } else if (action === 'update') {
      const out = await api.updateMeeting(ctx, row, cls);
      if (out?.join_url && out.join_url !== row.join_url) {
        done('join_url = ?', [out.join_url]);
        db.prepare('UPDATE live_classes SET meeting_url = ? WHERE id = ?').run(out.join_url, cls.id);
      } else done('', []);
    } else {
      await api.deleteMeeting(ctx, row);
      done('', []);
    }
  } catch (err) {
    if (err?.status === 401) db.prepare('UPDATE meeting_integrations SET access_token_enc = NULL, access_token_expires_at = NULL WHERE provider = ?').run(row.provider);
    fail(row, err, false);
  }
  return undefined;
}

function fail(row, err, final) {
  const attempts = row.sync_attempts + 1;
  const retry = !final && isRetryable(err, attempts) && attempts < MAX_SYNC_ATTEMPTS;
  const msg = safeMsg(err);
  db.prepare(`UPDATE class_meetings SET sync_status = ?, sync_attempts = ?, next_sync_at = ?, sync_error = ?, updated_at = ? WHERE id = ?`)
    .run(retry ? 'pending' : 'failed', attempts, retry ? new Date(Date.now() + backoffMs(attempts)).toISOString() : null, msg, nowIso(), row.id);
  logger.warn('meeting sync failed', { provider: row.provider, meeting_row: row.id, action: row.sync_action, attempts, final: !retry, error: { message: msg, status: err?.status } });
  if (retry) {
    // Re-queued by the sweep once next_sync_at is due (keeps the lane free for other classes meanwhile).
    return;
  }
  const cls = row.class_id ? classData(row.class_id) : null;
  if (cls && row.sync_action !== 'delete') {
    const to = [cls.teacher_id || cls.created_by].filter(Boolean);
    notify(to, { type: 'meeting_sync_failed', title: `${name(row.provider)} meeting could not be ${row.sync_action === 'create' ? 'created' : 'updated'}: ${cls.title}`,
      body: `${msg.slice(0, 160)} — open Classes and press Retry, or switch the class to VIDYORA Live.`, link: '/portal/teacher/classes' });
  }
}

/** Sweep: pending rows whose retry time has come (also rows left by a worker instance or a restart). */
export function queueDueSyncs(now = Date.now()) {
  const rows = db.prepare("SELECT id FROM class_meetings WHERE sync_status = 'pending' AND (next_sync_at IS NULL OR next_sync_at <= ?)").all(new Date(now).toISOString());
  let n = 0;
  for (const r of rows) if (queueSync(r.id)) n += 1;
  return n;
}

// ---------- read endpoints ----------
export function meetingFor(classId) {
  const m = classMeetingRow(classId);
  if (!m) throw ApiError.notFound('Provider meeting');
  return { ...meetingShape(m), join_url: providerJoinUrl(m), can_host: !!providerJoinUrl(m) };
}

const providerFailure = (p, err) => {
  if (err instanceof ApiError) return err;
  return new ApiError('SERVICE_UNAVAILABLE', `${name(p)} did not answer: ${safeMsg(err)}`);
};

/** Fresh host link. Zoom start_url is fetched on demand and never stored. */
export async function hostLink(classId) {
  const m = classMeetingRow(classId);
  if (!m) throw ApiError.notFound('Provider meeting');
  if (!providerJoinUrl(m)) throw ApiError.conflict(`The ${name(m.provider)} meeting is not ready yet`);
  if (!connected(m.provider)) throw ApiError.conflict(`${name(m.provider)} is not connected any more`);
  try {
    const url = await PROVIDERS[m.provider].hostUrl(context(m.provider), m);
    return { provider: m.provider, host_url: url };
  } catch (err) {
    throw providerFailure(m.provider, err);
  }
}

const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** Provider participants matched to the batch's active students (email first, then unique exact name). */
export async function participantsFor(classId, batchId) {
  const m = classMeetingRow(classId);
  if (!m) throw ApiError.notFound('Provider meeting');
  const base = { provider: m.provider, provider_name: name(m.provider) };
  if (!m.external_id || m.sync_status !== 'synced') return { ...base, available: false, reason: 'The meeting has not been created yet.', participants: [] };
  if (!connected(m.provider)) return { ...base, available: false, reason: `${name(m.provider)} is not connected.`, participants: [] };
  let list;
  try {
    list = await PROVIDERS[m.provider].participants(context(m.provider), m);
  } catch (err) {
    const reason = err?.status === 404 ? 'No participant report yet — reports appear a few minutes after the meeting ends.'
      : err?.status === 403 || err?.status === 400 ? `${name(m.provider)} does not allow the participant report for this account (plan or permission). ${safeMsg(err)}`
        : `Could not load the report: ${safeMsg(err)}`;
    return { ...base, available: false, reason, participants: [] };
  }
  const students = db.prepare(`SELECT u.id, u.name, u.email FROM enrollments e JOIN users u ON u.id = e.student_id
                               WHERE e.batch_id = ? AND e.status = 'active'`).all(batchId);
  const byEmail = new Map(students.filter((s) => s.email).map((s) => [norm(s.email), s]));
  const byName = new Map();
  for (const s of students) byName.set(norm(s.name), byName.has(norm(s.name)) ? null : s); // ambiguous names never match
  // Merge repeated sessions of one person (reconnects) by email or name.
  const merged = new Map();
  for (const p of list) {
    const key = p.email ? `e:${norm(p.email)}` : `n:${norm(p.name)}`;
    const cur = merged.get(key);
    if (!cur) { merged.set(key, { ...p }); continue; }
    cur.seconds += p.seconds || 0;
    if (p.joined_at && (!cur.joined_at || p.joined_at < cur.joined_at)) cur.joined_at = p.joined_at;
    if (p.left_at && (!cur.left_at || p.left_at > cur.left_at)) cur.left_at = p.left_at;
  }
  const participants = [...merged.values()].map((p) => {
    let s = p.email ? byEmail.get(norm(p.email)) : null;
    let match = s ? 'email' : null;
    if (!s) { s = byName.get(norm(p.name)) || null; match = s ? 'name' : null; }
    return { name: p.name, email: p.email, joined_at: p.joined_at, left_at: p.left_at, seconds: p.seconds || 0, student_id: s?.id ?? null, match };
  });
  return { ...base, available: true, participants };
}
