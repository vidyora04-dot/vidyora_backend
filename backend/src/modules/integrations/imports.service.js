// §38.5 cloud-recording import: after a provider class ends, find the recording at Zoom / Google (Meet → Drive) /
// Teams, stream it into <UPLOADS_DIR>/recordings (size + quota limits, Range resume, stall watchdog, magic bytes),
// create a normal recording (processing → ready), link it to the class, notify students, optionally queue YouTube.
// Idempotent: recordings(import_provider, import_ref) is UNIQUE, so one provider file is never imported twice.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { enqueue } from '../../utils/jobs.js';
import { isPrimary } from '../../utils/instance.js';
import { nowIso } from '../../utils/sql.js';
import { audit } from '../../utils/audit.js';
import { logger } from '../../utils/logger.js';
import { recordingRetentionDays } from '../../utils/appSettings.js';
import { classMeetingRow, PROVIDER_NAMES } from '../../utils/meeting.js';
import { storage, notifyReady, findRaw, playerPath } from '../recordings/recordings.service.js';
import { recordingsDir, ensureRecordingsDir, uploadMaxBytes, readHead, formatBytes } from '../recordings/recordings.storage.js';
import { isConnected as youtubeConnected, queueUpload } from '../youtube/youtube.service.js';
import { PROVIDERS, connected, context, settings } from './integrations.service.js';
import { classData } from './meetings.service.js';
import { call, ProviderError } from './providers/http.js';

const name = (p) => PROVIDER_NAMES[p] || p;
const byId = (id) => db.prepare('SELECT * FROM class_meetings WHERE id = ?').get(id) || null;

export const importDelayMin = () => {
  const v = Number(process.env.INTEGRATIONS_IMPORT_DELAY_MIN);
  return Number.isFinite(v) && v >= 0 ? v : 5;
};
const pollBaseMs = () => Number(process.env.INTEGRATIONS_POLL_BASE_MS) || 5 * 60_000;
const pollDelayMs = (attempt) => Math.min(pollBaseMs() * 2 ** Math.max(0, attempt - 1), 60 * 60_000);
export const stallMs = () => Number(process.env.INTEGRATIONS_STALL_MS) || 120_000;
const GIVE_UP_MS = 48 * 3600_000;
const STALE_IMPORT_MS = 30 * 60_000;

export const queueImport = (rowId) => (isPrimary() ? enqueue('recording.import', () => runImport(rowId), { key: `imp:${rowId}`, lane: 'imports' }) : false);

const classEnd = (cls) => Date.parse(cls.starts_at) + cls.duration_min * 60_000;

function setRow(rowId, cols) {
  const c = { ...cols, updated_at: nowIso() };
  db.prepare(`UPDATE class_meetings SET ${Object.keys(c).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(c), rowId);
}

/** POST /classes/:id/meeting/recording/check (and the webhook): look now. */
export function checkNow(classId) {
  const m = classMeetingRow(classId);
  if (!m) throw ApiError.notFound('Provider meeting');
  if (m.sync_status !== 'synced' || !m.external_id) throw ApiError.conflict(`The ${name(m.provider)} meeting has not been created yet`);
  if (m.recording_status !== 'imported' && m.recording_status !== 'importing') {
    setRow(m.id, { recording_status: 'waiting', next_recording_at: nowIso(), recording_error: null, recording_attempts: m.recording_status === 'not_found' || m.recording_status === 'failed' ? 0 : m.recording_attempts });
  }
  queueImport(m.id);
  return { recording_status: classMeetingRow(classId).recording_status };
}

/** Sweep: meetings whose class ended and whose next check is due; stale 'importing' rows (crash) resume. */
export function queueDueImports(now = Date.now()) {
  const iso = new Date(now).toISOString();
  let n = 0;
  if (settings().auto_import_recordings) {
    const rows = db.prepare(`
      SELECT cm.id FROM class_meetings cm JOIN live_classes lc ON lc.id = cm.class_id
      WHERE cm.sync_status = 'synced' AND cm.sync_action <> 'delete' AND cm.external_id IS NOT NULL AND lc.status <> 'cancelled'
        AND cm.recording_status IN ('none','waiting') AND (cm.next_recording_at IS NULL OR cm.next_recording_at <= ?)
        AND (lc.status = 'completed' OR datetime(lc.starts_at, '+' || (lc.duration_min + ?) || ' minutes') <= datetime(?))
        AND datetime(lc.starts_at, '+' || lc.duration_min || ' minutes') >= datetime(?, '-7 days')`).all(iso, importDelayMin(), iso, iso);
    for (const r of rows) if (queueImport(r.id)) n += 1;
  }
  const stale = db.prepare("SELECT id FROM class_meetings WHERE recording_status = 'importing' AND updated_at < ?").all(new Date(now - STALE_IMPORT_MS).toISOString());
  for (const r of stale) if (queueImport(r.id)) n += 1;
  return n;
}

/** At boot (primary): imports interrupted by a stop resume (the .part file is continued with Range). */
export function resumeImports() {
  const rows = db.prepare("SELECT id FROM class_meetings WHERE recording_status = 'importing'").all();
  for (const r of rows) queueImport(r.id);
  return rows.length;
}

const partPath = (recId) => path.join(recordingsDir(), `import-${recId}.part`);

function detectType(abs) {
  const b = readHead(abs, 16);
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { ext: 'webm', mime: 'video/webm' };
  if (b.length >= 8 && b.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = b.subarray(8, 12).toString('latin1');
    return brand.startsWith('M4A') ? { ext: 'm4a', mime: 'audio/mp4' } : { ext: 'mp4', mime: 'video/mp4' };
  }
  return null;
}

class FinalError extends Error {}

/** Recording row for this provider file: reuse (processing/failed → resume) or create it. Returns {rec, done}. */
function recordingRowFor(m, cls, file) {
  const ref = String(file.ref).slice(0, 300);
  const existing = db.prepare('SELECT * FROM recordings WHERE import_provider = ? AND import_ref = ?').get(m.provider, ref);
  if (existing) {
    if (existing.deleted_at || existing.status === 'ready') return { rec: existing, done: true };
    if (existing.status === 'failed') db.prepare("UPDATE recordings SET status = 'processing', updated_at = ? WHERE id = ?").run(nowIso(), existing.id);
    return { rec: existing, done: false };
  }
  const now = nowIso();
  const day = new Date(cls.starts_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
  const days = recordingRetentionDays();
  const res = db.prepare(`INSERT INTO recordings (class_id, batch_id, course_id, subject_id, title, description, source, status, size_bytes,
                          duration_sec, visibility, consent_confirmed, created_by, recorded_at, created_at, updated_at, retention_until,
                          import_provider, import_ref)
                          VALUES (?, ?, ?, ?, ?, ?, 'upload', 'processing', 0, ?, 'enrolled', 1, ?, ?, ?, ?, ?, ?, ?)
                          ON CONFLICT DO NOTHING`)
    .run(cls.id, cls.batch_id, cls.course_id, cls.subject_id ?? null, `${cls.title} (${day})`.slice(0, 200),
      `Recorded on ${name(m.provider)}; imported automatically.`, file.duration_sec ?? null, cls.teacher_id || cls.created_by || null,
      file.recorded_at || cls.starts_at, now, now, days ? new Date(Date.now() + days * 86_400_000).toISOString() : null, m.provider, ref);
  const rec = db.prepare('SELECT * FROM recordings WHERE import_provider = ? AND import_ref = ?').get(m.provider, ref);
  return { rec, done: !res.changes && (rec.status === 'ready' || !!rec.deleted_at) };
}

/** Stream the provider file into <recId>.part (resuming with Range). Enforces size, quota and the stall watchdog. */
async function download(p, file, recId) {
  if (!PROVIDERS[p].downloadAllowed(file.url)) throw new FinalError(`Refused to download from an unexpected address (${new URL(file.url).host})`);
  ensureRecordingsDir();
  const part = partPath(recId);
  const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
  const max = uploadMaxBytes();
  const free = storage().free_bytes;
  const limit = Math.min(max, free + have);
  if (file.size && file.size > max) throw new FinalError(`The recording is too large (${formatBytes(file.size)}; max ${formatBytes(max)})`);
  if (file.size && file.size - have > free) throw new FinalError('Recording storage quota exceeded. Delete old recordings or raise the quota in Settings.');

  const stall = new AbortController();
  let timer = null;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), stallMs()); };
  const headers = { ...file.headers };
  if (have > 0) headers.range = `bytes=${have}-`;
  arm();
  try {
    const res = await call(p, file.url, { headers }, { timeout: 6 * 3600_000, signal: stall.signal, redirect: 'follow' });
    if (res.status === 416 && have > 0) { await res.body?.cancel().catch(() => {}); return part; } // already complete
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ProviderError(`${name(p)}: download failed (HTTP ${res.status})`, { status: res.status, retryable: res.status >= 500 || res.status === 429 || res.status === 401 });
    }
    const append = res.status === 206 && have > 0;
    const start = append ? have : 0;
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > 0 && start + len > limit) {
      await res.body?.cancel().catch(() => {});
      throw new FinalError(start + len > max ? `The recording is too large (max ${formatBytes(max)})` : 'Recording storage quota exceeded. Delete old recordings or raise the quota in Settings.');
    }
    let written = start;
    const guard = new Transform({
      transform(chunk, enc, cb) {
        arm();
        written += chunk.length;
        if (written > limit) return cb(new FinalError(written > max ? `The recording is too large (max ${formatBytes(max)})` : 'Recording storage quota exceeded. Delete old recordings or raise the quota in Settings.'));
        return cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), guard, fs.createWriteStream(part, { flags: append ? 'a' : 'w' }));
    return part;
  } catch (err) {
    if (stall.signal.aborted && !(err instanceof FinalError)) throw new ProviderError('Download stalled (no progress); will resume', { retryable: true, code: 'stalled' });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function autoYoutube(recId, title, teacherId) {
  const mode = settings().auto_youtube_privacy;
  if (mode === 'off' || !youtubeConnected()) return false;
  db.prepare(`UPDATE recordings SET youtube_status = 'queued', youtube_privacy = ?, youtube_title = ?, youtube_description = ?,
              youtube_requested_by = ?, youtube_error = NULL, updated_at = ? WHERE id = ? AND youtube_status IS NULL`)
    .run(mode, title.slice(0, 100), 'Class recording — VIDYORA', teacherId, nowIso(), recId);
  if (isPrimary()) queueUpload(recId);
  return true;
}

/** The job. Never throws. */
export async function runImport(rowId) {
  const m = byId(rowId);
  if (!m || m.recording_status === 'imported' || !m.class_id || m.sync_status !== 'synced') return;
  const cls = classData(m.class_id);
  if (!cls || cls.status === 'cancelled') return;
  if (!connected(m.provider)) {
    setRow(m.id, { recording_status: 'failed', recording_error: `${name(m.provider)} is not connected` });
    return;
  }
  setRow(m.id, { recording_status: 'importing' });
  let rec = null;
  try {
    const files = await PROVIDERS[m.provider].findRecordings(context(m.provider), m, cls);
    if (!files.length) {
      const attempts = m.recording_attempts + 1;
      const giveUp = Date.now() - classEnd(cls) > GIVE_UP_MS;
      setRow(m.id, {
        recording_status: giveUp ? 'not_found' : 'waiting', recording_attempts: attempts,
        next_recording_at: giveUp ? null : new Date(Date.now() + pollDelayMs(attempts)).toISOString(),
        recording_error: giveUp ? `No cloud recording found on ${name(m.provider)} (was the class recorded?)` : null,
      });
      return;
    }
    const file = files[0];
    const got = recordingRowFor(m, cls, file);
    rec = got.rec;
    if (got.done) {
      setRow(m.id, { recording_status: 'imported', recording_id: rec.deleted_at ? null : rec.id, recording_error: null, next_recording_at: null });
      return;
    }
    const part = await download(m.provider, file, rec.id);
    const type = detectType(part);
    if (!type) throw new FinalError('The downloaded file is not an MP4/WebM video');
    const size = fs.statSync(part).size;
    if (!size) throw new FinalError('The downloaded file is empty');
    const s = storage();
    if (s.bytes + size > s.quota_bytes) throw new FinalError('Recording storage quota exceeded. Delete old recordings or raise the quota in Settings.');
    const rel = `recordings/${crypto.randomUUID()}.${type.ext}`;
    fs.renameSync(part, path.join(recordingsDir(), path.basename(rel)));
    const now = nowIso();
    const fileName = `${String(cls.title).replace(/[^\w\- ]+/g, '').trim().slice(0, 80) || 'recording'}.${type.ext}`;
    db.prepare(`UPDATE recordings SET status = 'ready', file_path = ?, file_name = ?, mime = ?, size_bytes = ?, duration_sec = COALESCE(duration_sec, ?),
                updated_at = ? WHERE id = ?`).run(rel, fileName, type.mime, size, file.duration_sec ?? null, now, rec.id);
    db.prepare("UPDATE live_classes SET recording_url = ? WHERE id = ? AND (recording_url IS NULL OR TRIM(recording_url) IN ('', '#'))").run(playerPath(rec.id), cls.id);
    setRow(m.id, { recording_status: 'imported', recording_id: rec.id, recording_error: null, next_recording_at: null });
    const ready = findRaw(rec.id);
    notifyReady(ready);
    audit(null, 'recording.import', 'recording', rec.id, { provider: m.provider, class_id: cls.id, size_bytes: size });
    autoYoutube(rec.id, ready.title, cls.teacher_id || cls.created_by);
  } catch (err) {
    const final = err instanceof FinalError || (err instanceof ProviderError && !err.retryable && err.status !== 401);
    const msg = String(err?.message || 'Import failed').slice(0, 300);
    const attempts = m.recording_attempts + 1;
    if (final || attempts >= 10) {
      if (rec) {
        db.prepare("UPDATE recordings SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'processing'").run(nowIso(), rec.id);
        fs.rm(partPath(rec.id), { force: true }, () => {});
      }
      setRow(m.id, { recording_status: 'failed', recording_attempts: attempts, recording_error: msg, next_recording_at: null });
      audit(null, 'recording.import_failed', 'class', cls.id, { provider: m.provider, error: msg });
    } else {
      if (err?.status === 401) db.prepare('UPDATE meeting_integrations SET access_token_enc = NULL, access_token_expires_at = NULL WHERE provider = ?').run(m.provider);
      setRow(m.id, { recording_status: 'waiting', recording_attempts: attempts, recording_error: msg, next_recording_at: new Date(Date.now() + Math.min(pollDelayMs(1), 5 * 60_000) * attempts).toISOString() });
    }
    logger.warn('recording import failed', { provider: m.provider, meeting_row: m.id, final, error: { message: msg, status: err?.status } });
  }
}

// ---------- Zoom webhook (§38.6) ----------
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const tolerance = () => Number(process.env.ZOOM_WEBHOOK_TOLERANCE_S) || 300;

/** Returns {status, body}. rawBody is the exact request bytes. */
export function zoomWebhook(secret, headers, rawBody, body) {
  if (!secret) return { status: 404, body: null };
  const ts = String(headers['x-zm-request-timestamp'] || '');
  const sig = String(headers['x-zm-signature'] || '');
  const tsNum = Number(ts);
  if (!rawBody || !/^\d{9,13}$/.test(ts) || Math.abs(Date.now() / 1000 - (tsNum > 1e11 ? tsNum / 1000 : tsNum)) > tolerance()) return { status: 401, body: null };
  const expected = `v0=${hmac(secret, `v0:${ts}:${rawBody.toString('utf8')}`)}`;
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { status: 401, body: null };

  const event = body?.event;
  if (event === 'endpoint.url_validation') {
    const plain = String(body?.payload?.plainToken || '').slice(0, 200);
    return { status: 200, body: { plainToken: plain, encryptedToken: hmac(secret, plain) }, raw: true };
  }
  if (event === 'recording.completed') {
    const id = body?.payload?.object?.id;
    if (id != null) {
      const m = db.prepare("SELECT * FROM class_meetings WHERE provider = 'zoom' AND external_id = ? AND class_id IS NOT NULL").get(String(id));
      if (m && m.recording_status !== 'imported' && m.sync_status === 'synced') {
        if (m.recording_status !== 'importing') setRow(m.id, { recording_status: 'waiting', next_recording_at: nowIso() });
        queueImport(m.id); // worker instances: the primary's sweep picks it up (next_recording_at = now)
        return { status: 200, body: { received: true, matched: true } };
      }
    }
  }
  return { status: 200, body: { received: true } };
}
