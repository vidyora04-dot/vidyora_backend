// Recordings (§23): live capture (chunked), uploads, external links, management, access checks, views, retention.
import fs from 'node:fs';
import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';
import { inList, isTeacherScoped, studentBatchIds, studentCourseIds, teacherBatchIds, teacherCourseIds } from '../../utils/scope.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { nowIso } from '../../utils/sql.js';
import { recordingQuotaBytes, recordingRetentionDays } from '../../utils/appSettings.js';
import { notify, batchStudentIds, courseStudentIds } from '../notifications/notifications.service.js';
import { findClass } from '../classes/classes.service.js';
import {
  captureType, ensureRecordingsDir, newRelPath, removeRecordingFile, resolveRecording, readHead, RECORDING_TYPES,
} from './recordings.storage.js';
import { extOf, safeFileName } from '../../utils/uploads.js';

export const STALE_RECORDING_MS = 2 * 60 * 60 * 1000;
export const playerPath = (id) => `/portal/recording?id=${id}`;
export const streamPath = (id) => `/api/v1/recordings/${id}/stream`;

const SELECT = `
  SELECT r.*, c.title AS course_title, cat.slug AS category_slug, s.name AS subject_name, b.name AS batch_name, b.teacher_id,
         lc.title AS class_title, lc.starts_at AS class_starts_at, u.name AS created_by_name,
         (SELECT COUNT(*) FROM recording_views v WHERE v.recording_id = r.id) AS view_count
  FROM recordings r
  JOIN courses c ON c.id = r.course_id
  JOIN categories cat ON cat.id = c.category_id
  LEFT JOIN subjects s ON s.id = r.subject_id
  LEFT JOIN batches b ON b.id = r.batch_id
  LEFT JOIN live_classes lc ON lc.id = r.class_id
  LEFT JOIN users u ON u.id = r.created_by`;

const STAFF_FIELDS = ['id', 'class_id', 'batch_id', 'course_id', 'subject_id', 'title', 'description', 'source', 'status', 'file_name', 'mime',
  'size_bytes', 'duration_sec', 'external_url', 'visibility', 'consent_confirmed', 'chunk_count', 'created_by', 'created_by_name', 'recorded_at',
  'created_at', 'updated_at', 'retention_until', 'youtube_video_id', 'youtube_url', 'youtube_privacy', 'youtube_status', 'youtube_error',
  'youtube_published_at', 'course_title', 'category_slug', 'subject_name', 'batch_name', 'class_title', 'class_starts_at', 'view_count', 'import_provider']; // §38 import_provider

const STUDENT_FIELDS = ['id', 'class_id', 'batch_id', 'course_id', 'subject_id', 'title', 'description', 'source', 'status', 'mime',
  'size_bytes', 'duration_sec', 'external_url', 'recorded_at', 'created_at', 'youtube_url', 'course_title', 'subject_name', 'batch_name',
  'class_title', 'class_starts_at', 'created_by_name'];

/** API shape — file_path is never exposed. */
export function shape(r, { staff = true } = {}) {
  const out = {};
  for (const k of staff ? STAFF_FIELDS : STUDENT_FIELDS) out[k] = r[k] ?? null;
  if (staff) out.consent_confirmed = !!r.consent_confirmed;
  out.has_file = !!r.file_path;
  out.stream_url = r.file_path && r.status === 'ready' ? streamPath(r.id) : null;
  out.player_url = playerPath(r.id);
  // For students a YouTube link is only shown when the video is publicly reachable.
  if (!staff && r.youtube_privacy === 'private') out.youtube_url = null;
  return out;
}

const raw = (id) => db.prepare(`${SELECT} WHERE r.id = ? AND r.deleted_at IS NULL`).get(id);
export function findRaw(id) {
  const r = raw(id);
  if (!r) throw ApiError.notFound('Recording');
  return r;
}

// ---------- access ----------
/** Staff in scope: recordings.read, teachers only for their batches / courses or their own recordings. */
export function staffCanSee(user, r) {
  if (!hasPermission(user, 'recordings.read') && !hasPermission(user, 'recordings.manage')) return false;
  if (!isTeacherScoped(user)) return true;
  if (r.created_by === user.id) return true;
  if (r.batch_id != null) return r.teacher_id === user.id;
  return teacherCourseIds(user.id).includes(r.course_id);
}

export function staffCanManage(user, r) {
  if (!hasPermission(user, 'recordings.manage')) return false;
  if (!isTeacherScoped(user)) return true;
  if (r.created_by === user.id) return true;
  return r.batch_id != null && r.teacher_id === user.id;
}

/** Students: active enrolment in the batch (or course when the recording has no batch), visibility enrolled/public, ready. */
export function studentCanSee(user, r) {
  if (r.status !== 'ready' || r.visibility === 'staff') return false;
  if (r.batch_id != null) return studentBatchIds(user.id).includes(r.batch_id);
  return studentCourseIds(user.id).includes(r.course_id);
}

function assertManage(user, r) {
  if (!staffCanManage(user, r)) throw ApiError.forbidden('You can only manage recordings of your own batches');
}

/** GET /recordings/:id for staff or an eligible student (players). */
export function get(user, id) {
  const r = findRaw(id);
  if (staffCanSee(user, r)) return shape(r);
  if (studentCanSee(user, r)) return shape(r, { staff: false });
  throw ApiError.forbidden('You do not have access to this recording');
}

// ---------- listing ----------
export function list(user, f, { search, limit, offset, page }) {
  const where = ['r.deleted_at IS NULL'];
  const params = [];
  if (isTeacherScoped(user)) {
    const bIds = teacherBatchIds(user.id);
    const cIds = teacherCourseIds(user.id);
    where.push(`(r.created_by = ? OR r.batch_id IN (${inList(bIds)}) OR (r.batch_id IS NULL AND r.course_id IN (${inList(cIds)})))`);
    params.push(user.id, ...bIds, ...cIds);
  }
  for (const k of ['course_id', 'batch_id', 'class_id', 'status', 'source', 'visibility']) {
    if (f[k] !== undefined) { where.push(`r.${k} = ?`); params.push(f[k]); }
  }
  if (f.youtube_status) { where.push('r.youtube_status = ?'); params.push(f.youtube_status); }
  if (search) { where.push("(r.title LIKE ? ESCAPE '\\' OR r.description LIKE ? ESCAPE '\\')"); params.push(likeTerm(search), likeTerm(search)); }
  const w = `WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM recordings r ${w}`).get(...params).n;
  const rows = db.prepare(`${SELECT} ${w} ORDER BY COALESCE(r.recorded_at, r.created_at) DESC, r.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map((r) => shape(r)), meta: pageMeta({ page, limit }, total) };
}

export function studentList(user, f, { search, limit, offset, page }) {
  const bIds = studentBatchIds(user.id);
  const cIds = studentCourseIds(user.id);
  const where = ["r.deleted_at IS NULL", "r.status = 'ready'", "r.visibility IN ('enrolled','public')",
    `(r.batch_id IN (${inList(bIds)}) OR (r.batch_id IS NULL AND r.course_id IN (${inList(cIds)})))`];
  const params = [...bIds, ...cIds];
  if (f.course_id) { where.push('r.course_id = ?'); params.push(f.course_id); }
  if (f.subject_id) { where.push('r.subject_id = ?'); params.push(f.subject_id); }
  if (search) { where.push("(r.title LIKE ? ESCAPE '\\' OR r.description LIKE ? ESCAPE '\\')"); params.push(likeTerm(search), likeTerm(search)); }
  const w = `WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM recordings r ${w}`).get(...params).n;
  const rows = db.prepare(`${SELECT} ${w} ORDER BY COALESCE(r.recorded_at, r.created_at) DESC, r.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map((r) => shape(r, { staff: false })), meta: pageMeta({ page, limit }, total) };
}

// ---------- storage / quota ----------
export function storage() {
  const r = db.prepare(`SELECT COALESCE(SUM(CASE WHEN file_path IS NOT NULL THEN size_bytes ELSE 0 END), 0) AS bytes, COUNT(*) AS count
                        FROM recordings WHERE deleted_at IS NULL`).get();
  const quota = recordingQuotaBytes();
  return { bytes: r.bytes, count: r.count, quota_bytes: quota, free_bytes: Math.max(0, quota - r.bytes) };
}

export function assertQuota(extraBytes) {
  const s = storage();
  if (s.bytes + extraBytes > s.quota_bytes) {
    throw ApiError.conflict('Recording storage quota exceeded. Delete old recordings or raise the quota in Settings.');
  }
}

const retentionFrom = (startIso) => {
  const days = recordingRetentionDays();
  return days ? new Date(Date.parse(startIso) + days * 86_400_000).toISOString() : null;
};

// ---------- target resolution (class / batch / course) ----------
function resolveTarget(user, d) {
  let classRow = null;
  let batch = null;
  let courseId = d.course_id ?? null;
  if (d.class_id) {
    classRow = findClass(d.class_id);
    batch = { id: classRow.batch_id, teacher_id: classRow.teacher_id, course_id: classRow.course_id };
    courseId = classRow.course_id;
  } else if (d.batch_id) {
    batch = db.prepare('SELECT id, teacher_id, course_id FROM batches WHERE id = ?').get(d.batch_id);
    if (!batch) throw ApiError.validation('Batch does not exist', [{ field: 'batch_id', message: 'Unknown batch' }]);
    courseId = batch.course_id;
  }
  if (!courseId) throw ApiError.validation('class_id, batch_id or course_id is required', [{ field: 'course_id', message: 'Required' }]);
  if (!db.prepare('SELECT 1 FROM courses WHERE id = ?').get(courseId)) throw ApiError.validation('Course does not exist', [{ field: 'course_id', message: 'Unknown course' }]);
  if (isTeacherScoped(user)) {
    if (batch && batch.teacher_id !== user.id) throw ApiError.forbidden('You can only add recordings to your own batches');
    if (!batch && !teacherCourseIds(user.id).includes(courseId)) throw ApiError.forbidden('You can only add recordings to courses you teach');
  }
  let subjectId = d.subject_id ?? classRow?.subject_id ?? null;
  if (subjectId != null) {
    const s = db.prepare('SELECT course_id FROM subjects WHERE id = ?').get(subjectId);
    if (!s || s.course_id !== courseId) throw ApiError.validation('Subject does not belong to this course', [{ field: 'subject_id', message: 'Invalid subject for this course' }]);
  }
  return { classRow, batchId: batch?.id ?? null, courseId, subjectId };
}

function assertVisibility(user, visibility) {
  if (visibility === 'public' && !hasPermission(user, 'recordings.publish')) {
    throw ApiError.forbidden('Only users who can publish recordings may make a recording public');
  }
}

function insert(fields) {
  const cols = Object.keys(fields);
  const res = db.prepare(`INSERT INTO recordings (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((k) => fields[k]));
  return Number(res.lastInsertRowid);
}

export function notifyReady(r) { // also used by §38 recording imports
  if (r.visibility === 'staff') return 0;
  const ids = r.batch_id != null ? batchStudentIds(r.batch_id) : courseStudentIds(r.course_id);
  return notify(ids, {
    type: 'recording_ready', title: `Recording available: ${r.title}`,
    body: `${r.course_title}${r.subject_name ? ` · ${r.subject_name}` : ''}`, link: playerPath(r.id),
  });
}

// ---------- live capture ----------
export function startCapture(user, d) {
  const t = captureType(d.mime);
  if (!t) throw ApiError.validation('Unsupported recording format (use video/webm or video/mp4)', [{ field: 'mime', message: 'Unsupported MIME type' }]);
  const { classRow, batchId, courseId, subjectId } = resolveTarget(user, { class_id: d.class_id });
  if (classRow.status === 'cancelled' || classRow.status === 'completed') throw ApiError.conflict(`Cannot record a ${classRow.status} class`);
  if (db.prepare("SELECT 1 FROM recordings WHERE class_id = ? AND status = 'recording' AND deleted_at IS NULL").get(classRow.id)) {
    throw ApiError.conflict('This class is already being recorded');
  }
  assertQuota(0);
  ensureRecordingsDir();
  const rel = newRelPath(t.ext);
  fs.writeFileSync(resolveRecording(rel), Buffer.alloc(0), { flag: 'wx' });
  const now = nowIso();
  const day = new Date(classRow.starts_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
  const id = insert({
    class_id: classRow.id, batch_id: batchId, course_id: courseId, subject_id: subjectId,
    title: d.title || `${classRow.title} (${day})`, description: d.description ?? null, source: 'live_capture', status: 'recording',
    file_path: rel, file_name: `${(d.title || classRow.title).replace(/[^\w\- ]+/g, '').trim().slice(0, 80) || 'recording'}.${t.ext}`,
    mime: t.mime, size_bytes: 0, visibility: 'enrolled', consent_confirmed: 1, created_by: user.id, recorded_at: now,
    created_at: now, updated_at: now, last_chunk_at: now, retention_until: retentionFrom(now),
  });
  return shape(findRaw(id));
}

function captureRowFor(user, id) {
  const r = findRaw(id);
  // Permission before state, so outsiders learn nothing about a recording they cannot touch.
  if (r.created_by !== user.id) throw ApiError.forbidden('Only the person who started this recording can upload to it');
  if (r.source !== 'live_capture') throw ApiError.conflict('This recording is not a live capture');
  return r;
}

/**
 * Validate an incoming chunk before reading its body (cheap rejects). A retry of the last accepted chunk
 * (index === chunk_count - 1) is let through so appendChunk can answer it idempotently.
 */
export function precheckChunk(user, id, index) {
  const r = captureRowFor(user, id);
  if (r.status !== 'recording') throw ApiError.conflict(`Recording is ${r.status}; no more chunks accepted`);
  if (index !== r.chunk_count && !(r.chunk_count > 0 && index === r.chunk_count - 1)) {
    throw ApiError.conflict(`Out-of-order chunk: expected index ${r.chunk_count}, got ${index}`);
  }
  return r;
}

/** True when the last `buf.length` committed bytes of the capture file equal buf (a retried chunk). */
function isRetryOfLastChunk(abs, committed, buf) {
  if (buf.length > committed) return false;
  const fd = fs.openSync(abs, 'r');
  try {
    const tail = Buffer.alloc(buf.length);
    const got = fs.readSync(fd, tail, 0, buf.length, committed - buf.length);
    return got === buf.length && tail.equals(buf);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Append a chunk. Synchronous after the body has been read, so concurrent requests cannot interleave.
 * Crash/retry safety: the DB row (size_bytes, chunk_count) is the source of truth. Bytes past size_bytes on disk are
 * left-overs of an interrupted write and are truncated before appending; the append is fsync'ed before the row is
 * updated. A retry of the last accepted chunk with identical bytes is answered 200 without appending again
 * (idempotent); different bytes under an old index → 409.
 */
export function appendChunk(user, id, index, buf) {
  if (!buf.length) throw ApiError.validation('Chunk is empty', [{ field: 'body', message: 'Empty body' }]);
  const r = precheckChunk(user, id, index);
  const abs = resolveRecording(r.file_path);
  if (!abs || !fs.existsSync(abs)) throw ApiError.conflict('Recording file is missing');
  if (index === r.chunk_count - 1) {
    if (isRetryOfLastChunk(abs, r.size_bytes, buf)) return { id: r.id, next_index: r.chunk_count, size_bytes: r.size_bytes, duplicate: true };
    throw ApiError.conflict(`Out-of-order chunk: expected index ${r.chunk_count}, got ${index}`);
  }
  if (index === 0) {
    const t = captureType(r.mime);
    if (!t || !t.magic(buf)) throw ApiError.validation('The first chunk is not a valid WebM/MP4 stream', [{ field: 'body', message: 'Bad container header' }]);
  }
  assertQuota(buf.length);
  const fd = fs.openSync(abs, 'r+');
  try {
    if (fs.fstatSync(fd).size !== r.size_bytes) fs.ftruncateSync(fd, r.size_bytes); // drop a torn previous write
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off, r.size_bytes + off);
    fs.fsyncSync(fd);
  } catch (err) {
    try { fs.ftruncateSync(fd, r.size_bytes); } catch { /* best effort */ }
    throw err;
  } finally {
    fs.closeSync(fd);
  }
  const now = nowIso();
  db.prepare('UPDATE recordings SET chunk_count = chunk_count + 1, size_bytes = size_bytes + ?, last_chunk_at = ?, updated_at = ? WHERE id = ? AND chunk_count = ?')
    .run(buf.length, now, now, r.id, index);
  return { id: r.id, next_index: index + 1, size_bytes: r.size_bytes + buf.length };
}

export function completeCapture(user, id, d) {
  const r = captureRowFor(user, id);
  if (r.status === 'ready') return shape(r); // idempotent: a retried complete (lost response) succeeds again
  if (r.status !== 'recording') throw ApiError.conflict(`Recording is already ${r.status}`);
  if (r.chunk_count < 1) throw ApiError.conflict('No video data was uploaded');
  const abs = resolveRecording(r.file_path);
  // Bytes beyond the committed size are an interrupted chunk write: never publish them.
  if (abs && fs.existsSync(abs) && fs.statSync(abs).size > r.size_bytes) fs.truncateSync(abs, r.size_bytes);
  const size = abs && fs.existsSync(abs) ? fs.statSync(abs).size : 0;
  const t = captureType(r.mime);
  if (!size || !t.magic(readHead(abs))) {
    db.prepare("UPDATE recordings SET status = 'failed', file_path = NULL, size_bytes = 0, updated_at = ? WHERE id = ?").run(nowIso(), r.id);
    if (r.file_path) removeRecordingFile(r.file_path);
    throw ApiError.conflict('The recorded file is not valid');
  }
  const now = nowIso();
  transaction(() => {
    db.prepare("UPDATE recordings SET status = 'ready', size_bytes = ?, duration_sec = ?, updated_at = ? WHERE id = ?")
      .run(size, d.duration_sec ?? null, now, r.id);
    if (r.class_id) db.prepare('UPDATE live_classes SET recording_url = ? WHERE id = ?').run(playerPath(r.id), r.class_id);
  });
  const done = findRaw(r.id);
  notifyReady(done);
  return shape(done);
}

export function abortCapture(user, id) {
  const r = findRaw(id);
  if (r.created_by !== user.id && !staffCanManage(user, r)) throw ApiError.forbidden('You cannot abort this recording');
  if (r.source !== 'live_capture') throw ApiError.conflict('This recording is not a live capture');
  if (r.status !== 'recording') throw ApiError.conflict(`Recording is already ${r.status}`);
  db.prepare("UPDATE recordings SET status = 'failed', file_path = NULL, size_bytes = 0, updated_at = ? WHERE id = ?").run(nowIso(), r.id);
  if (r.file_path) removeRecordingFile(r.file_path);
  return shape(findRaw(r.id));
}

// ---------- upload / external ----------
export function createFromUpload(user, d, file) {
  assertVisibility(user, d.visibility);
  const { batchId, courseId, subjectId, classRow } = resolveTarget(user, d);
  const ext = extOf(file.originalname);
  const t = RECORDING_TYPES[ext];
  const rel = `recordings/${file.filename}`;
  const s = storage();
  if (s.bytes + file.size > s.quota_bytes) throw ApiError.conflict('Recording storage quota exceeded. Delete old recordings or raise the quota in Settings.');
  const now = nowIso();
  const recordedAt = d.recorded_at ?? classRow?.starts_at ?? now;
  const id = insert({
    class_id: classRow?.id ?? null, batch_id: batchId, course_id: courseId, subject_id: subjectId, title: d.title,
    description: d.description ?? null, source: 'upload', status: 'ready', file_path: rel, file_name: safeFileName(file.originalname),
    mime: t.mime, size_bytes: file.size, duration_sec: d.duration_sec ?? null, visibility: d.visibility ?? 'enrolled',
    consent_confirmed: d.consent_confirmed ? 1 : 0, created_by: user.id, recorded_at: recordedAt, created_at: now, updated_at: now,
    retention_until: retentionFrom(now),
  });
  const r = findRaw(id);
  notifyReady(r);
  return shape(r);
}

export function createExternal(user, d) {
  assertVisibility(user, d.visibility);
  const { batchId, courseId, subjectId, classRow } = resolveTarget(user, d);
  const now = nowIso();
  const yt = youtubeIdFrom(d.url);
  const id = insert({
    class_id: classRow?.id ?? null, batch_id: batchId, course_id: courseId, subject_id: subjectId, title: d.title,
    description: d.description ?? null, source: 'external', status: 'ready', external_url: d.url, size_bytes: 0,
    duration_sec: d.duration_sec ?? null, visibility: d.visibility ?? 'enrolled', consent_confirmed: d.consent_confirmed ? 1 : 0,
    created_by: user.id, recorded_at: d.recorded_at ?? classRow?.starts_at ?? now, created_at: now, updated_at: now,
    youtube_video_id: yt, youtube_url: yt ? `https://www.youtube.com/watch?v=${yt}` : null, youtube_status: yt ? 'published' : null,
  });
  const r = findRaw(id);
  notifyReady(r);
  return shape(r);
}

/** Extract an 11-char YouTube video id from common URL shapes; null when not a YouTube URL. */
export function youtubeIdFrom(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.replace(/^www\.|^m\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host === 'music.youtube.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else {
      const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/);
      if (m) id = m[1];
    }
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

// ---------- update / delete ----------
export function update(user, id, d) {
  const r = findRaw(id);
  assertManage(user, r);
  if (d.visibility !== undefined && d.visibility !== r.visibility) assertVisibility(user, d.visibility);
  const set = {};
  for (const k of ['title', 'description', 'visibility', 'retention_until', 'subject_id']) if (d[k] !== undefined) set[k] = d[k];
  if (set.subject_id != null) {
    const s = db.prepare('SELECT course_id FROM subjects WHERE id = ?').get(set.subject_id);
    if (!s || s.course_id !== r.course_id) throw ApiError.validation('Subject does not belong to this course', [{ field: 'subject_id', message: 'Invalid subject for this course' }]);
  }
  if (d.youtube_url !== undefined) {
    if (r.youtube_status === 'queued' || r.youtube_status === 'uploading') throw ApiError.conflict('A YouTube upload is in progress for this recording');
    if (d.youtube_url === null) {
      Object.assign(set, { youtube_url: null, youtube_video_id: null, youtube_status: null, youtube_privacy: null, youtube_error: null, youtube_published_at: null });
    } else {
      const vid = youtubeIdFrom(d.youtube_url);
      if (!vid) throw ApiError.validation('Enter a YouTube video link (youtube.com/watch?v=… or youtu.be/…)', [{ field: 'youtube_url', message: 'Not a YouTube video URL' }]);
      Object.assign(set, {
        youtube_url: `https://www.youtube.com/watch?v=${vid}`, youtube_video_id: vid, youtube_status: 'published', youtube_error: null,
        youtube_privacy: null, youtube_published_at: r.youtube_video_id === vid ? r.youtube_published_at : nowIso(),
      });
    }
  }
  const cols = Object.keys(set);
  if (cols.length) {
    set.updated_at = nowIso();
    db.prepare(`UPDATE recordings SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(set), r.id);
  }
  return shape(findRaw(r.id));
}

/** Soft delete: the row stays for audit (deleted_at), the file is removed from disk. */
export function remove(user, id, { system = false } = {}) {
  const r = findRaw(id);
  if (!system) assertManage(user, r);
  if (r.youtube_status === 'uploading') throw ApiError.conflict('A YouTube upload is in progress; try again when it finishes');
  const now = nowIso();
  transaction(() => {
    db.prepare("UPDATE recordings SET deleted_at = ?, file_path = NULL, status = CASE WHEN status = 'recording' THEN 'failed' ELSE status END, updated_at = ? WHERE id = ?")
      .run(now, now, r.id);
    if (r.class_id) db.prepare('UPDATE live_classes SET recording_url = NULL WHERE id = ? AND recording_url = ?').run(r.class_id, playerPath(r.id));
  });
  if (r.file_path) removeRecordingFile(r.file_path);
  return { id: r.id, title: r.title, size_bytes: r.size_bytes, deleted: true };
}

// ---------- playback ----------
/** Access check + file location for GET /recordings/:id/stream. Records the first view per user per UTC day. */
export function streamFor(user, id) {
  const r = findRaw(id);
  const staff = staffCanSee(user, r);
  if (!staff && !studentCanSee(user, r)) throw ApiError.forbidden('You do not have access to this recording');
  if (r.source === 'external') throw ApiError.conflict('This recording is an external link; open it from external_url');
  if (r.status !== 'ready') throw ApiError.conflict(`Recording is ${r.status}`);
  const abs = r.file_path ? resolveRecording(r.file_path) : null;
  if (!abs || !fs.existsSync(abs)) throw ApiError.notFound('Recording file');
  const day = nowIso().slice(0, 10);
  const seen = db.prepare('SELECT 1 FROM recording_views WHERE recording_id = ? AND user_id = ? AND viewed_at >= ?').get(r.id, user.id, `${day}T00:00:00.000Z`);
  let firstView = false;
  if (!seen) {
    db.prepare('INSERT INTO recording_views (recording_id, user_id) VALUES (?, ?)').run(r.id, user.id);
    firstView = true;
  }
  return { abs, mime: r.mime || 'application/octet-stream', name: r.file_name || `recording-${r.id}`, firstView, recording: r };
}

/** Views for staff: [{user_id, name, role, views, last_viewed_at}] */
export function views(user, id) {
  const r = findRaw(id);
  if (!staffCanSee(user, r)) throw ApiError.forbidden('You do not have access to this recording');
  return db.prepare(`SELECT v.user_id, COALESCE(u.name, 'Former user') AS name, ro.key AS role, COUNT(*) AS views, MAX(v.viewed_at) AS last_viewed_at
                     FROM recording_views v LEFT JOIN users u ON u.id = v.user_id LEFT JOIN roles ro ON ro.id = u.role_id
                     WHERE v.recording_id = ? GROUP BY v.user_id ORDER BY last_viewed_at DESC`).all(r.id).map((x) => ({ ...x }));
}

// ---------- scheduler hooks ----------
/**
 * Maintenance (run by the scheduler every minute; also callable from tests):
 *  - live captures with no chunk for > 2 h → failed (partial file removed)
 *  - recordings past retention_until → soft-deleted (file removed), audit-logged by the caller.
 * Returns { failed:[ids], expired:[{id,title,size_bytes}] }.
 */
export function maintenance(now = Date.now()) {
  const staleBefore = new Date(now - STALE_RECORDING_MS).toISOString();
  const stale = db.prepare(`SELECT id, file_path FROM recordings WHERE status = 'recording' AND deleted_at IS NULL
                            AND COALESCE(last_chunk_at, created_at) < ?`).all(staleBefore);
  for (const r of stale) {
    db.prepare("UPDATE recordings SET status = 'failed', file_path = NULL, size_bytes = 0, updated_at = ? WHERE id = ?").run(nowIso(), r.id);
    if (r.file_path) removeRecordingFile(r.file_path);
  }
  const expired = db.prepare(`SELECT id FROM recordings WHERE deleted_at IS NULL AND retention_until IS NOT NULL AND retention_until <= ?
                              AND (youtube_status IS NULL OR youtube_status NOT IN ('queued','uploading'))`).all(new Date(now).toISOString());
  const removed = expired.map((r) => remove(null, r.id, { system: true }));
  return { failed: stale.map((r) => r.id), expired: removed };
}
