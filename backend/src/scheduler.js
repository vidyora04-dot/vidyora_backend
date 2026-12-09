// v3 in-process scheduler (every 60 s; not started when NODE_ENV=test — tests call runSchedulerTick directly):
//  - class reminders: `class_reminder` notification to batch students + teacher `reminder_minutes_before` minutes
//    before start, once per class (live_classes.reminder_sent_at)
//  - auto-closes published tests whose available_until has passed
// Assignment "overdue" is computed on read, so it needs no job.
//  - v5: purges email_outbox rows older than 30 days
import { db, transaction } from './db/connection.js';
import { nowIso } from './utils/sql.js';
import { notify, batchStudentIds } from './modules/notifications/notifications.service.js';
import { purgeOldMail } from './utils/mailer.js';
import { purgeRateLimits } from './middleware/rateLimitStore.js';
import { logger } from './utils/logger.js';

const fmtTime = (iso) => new Date(iso).toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
}) + ' IST';

export function reminderMinutes() {
  const v = Number.parseInt(db.prepare("SELECT value FROM settings WHERE key = 'reminder_minutes_before'").get()?.value ?? '30', 10);
  return Number.isFinite(v) && v >= 0 ? Math.min(v, 24 * 60) : 30;
}

/** Sends due class reminders. Returns the number of classes reminded. */
export function sendClassReminders(now = Date.now()) {
  const minutes = reminderMinutes();
  if (minutes === 0) return 0; // 0 = reminders off
  const from = new Date(now).toISOString();
  const until = new Date(now + minutes * 60_000).toISOString();
  const due = db.prepare(`
    SELECT lc.id, lc.title, lc.starts_at, lc.batch_id, b.name AS batch_name, b.teacher_id
    FROM live_classes lc JOIN batches b ON b.id = lc.batch_id
    WHERE lc.status = 'scheduled' AND lc.reminder_sent_at IS NULL AND lc.starts_at > ? AND lc.starts_at <= ?`).all(from, until);
  let sent = 0;
  for (const c of due) {
    // Claim the class first so two processes/ticks never remind twice.
    const claimed = db.prepare('UPDATE live_classes SET reminder_sent_at = ? WHERE id = ? AND reminder_sent_at IS NULL').run(nowIso(), c.id);
    if (!claimed.changes) continue;
    const mins = Math.max(1, Math.round((Date.parse(c.starts_at) - now) / 60_000));
    const base = { type: 'class_reminder', title: `Starting in ${mins} min: ${c.title}`, body: `${c.batch_name} · ${fmtTime(c.starts_at)}` };
    notify(batchStudentIds(c.batch_id), { ...base, link: '/portal/student/timetable.html' });
    if (c.teacher_id) notify([c.teacher_id], { ...base, link: '/portal/teacher/classes.html' });
    sent += 1;
  }
  return sent;
}

/** Closes published tests past available_until. Returns how many were closed. */
export function autoCloseTests(now = Date.now()) {
  const res = db.prepare("UPDATE tests SET status = 'closed', updated_at = ? WHERE status = 'published' AND available_until IS NOT NULL AND available_until < ?")
    .run(nowIso(), new Date(now).toISOString());
  return Number(res.changes);
}

export function runSchedulerTick(now = Date.now()) {
  const out = { reminders: 0, tests_closed: 0, emails_purged: 0 };
  try {
    transaction(() => { out.tests_closed = autoCloseTests(now); });
    out.reminders = sendClassReminders(now);
    out.emails_purged = purgeOldMail(now);
    purgeRateLimits(now); // §34 expired shared rate-limit windows
  } catch (err) {
    logger.error('scheduler tick failed', { error: err });
  }
  return out;
}

let timer = null;

export function startScheduler(intervalMs = 60_000) {
  if (timer) return;
  runSchedulerTick();
  timer = setInterval(() => runSchedulerTick(), intervalMs);
  timer.unref();
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
