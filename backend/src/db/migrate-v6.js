// v6 schema (§34 platform): performance indexes justified by the query audit, the readiness probe table, the shared
// rate-limit table (multi-instance) and the schema version (PRAGMA user_version) checked by GET /health/ready.
// Idempotent; called from migrate() on every start, after v3–v5 (enquiries/recordings/ai tables must exist).
import { db } from './connection.js';

/** Bump when a new migrate-vN is added; /health/ready reports not_ready while user_version < SCHEMA_VERSION. */
export const SCHEMA_VERSION = 6;

// Each index cites the query it serves (file:line at the time of the audit, 2026-12).
export const V6_INDEXES = [
  // notifications.service.js list/unread: user_id = ? ORDER BY created_at DESC (was TEMP B-TREE sort)
  ['idx_notifications_user_created', 'notifications(user_id, created_at)'],
  // auth/users password reset: user_id = ? AND used_at IS NULL (was SCAN)
  ['idx_password_resets_user', 'password_resets(user_id)'],
  // audit.service.js / profiles export / users anonymize: user_id = ?, entity = ? (AND entity_id = ?)
  ['idx_audit_logs_user', 'audit_logs(user_id)'],
  ['idx_audit_logs_entity', 'audit_logs(entity, entity_id)'],
  // §36 audit.service.js facets(): created_at >= ? GROUP BY action / entity (365 days) and the audit list filters
  // (action prefix + date range): covering indexes → index-only scans in group order, no table reads, no temp B-tree
  ['idx_audit_logs_action_created', 'audit_logs(action, created_at)'],
  ['idx_audit_logs_entity_created', 'audit_logs(entity, created_at)'],
  // classes/student/calendar: batch_id = ? / IN (…) ORDER BY starts_at; scheduler + dashboards: status, starts_at
  ['idx_live_classes_batch_starts', 'live_classes(batch_id, starts_at)'],
  ['idx_live_classes_status_starts', 'live_classes(status, starts_at)'],
  // scheduler auto-close (every 60 s): status = 'published' AND available_until < ?; batch delete/detail: batch_id
  ['idx_tests_status_until', 'tests(status, available_until)'],
  ['idx_tests_batch', 'tests(batch_id)'],
  ['idx_assignments_batch', 'assignments(batch_id)'],
  // student doubts: student_id = ? ORDER BY created_at DESC; dashboards: status = 'open' [AND course_id IN …]
  ['idx_doubts_student_created', 'doubts(student_id, created_at)'],
  ['idx_doubts_status_course', 'doubts(status, course_id)'],
  // materials list: course_id IN (…) ORDER BY created_at DESC
  ['idx_materials_course_created', 'materials(course_id, created_at)'],
  // enquiries list/dashboard: status = ? ORDER BY created_at DESC; FK class_id (ON DELETE SET NULL on class delete)
  ['idx_enquiries_status_created', 'enquiries(status, created_at)'],
  ['idx_enquiries_class', 'enquiries(class_id)'],
  // ai conversations list: user_id = ? ORDER BY updated_at DESC; admin usage: day >= ? GROUP BY day
  ['idx_ai_conversations_user_updated', 'ai_conversations(user_id, updated_at)'],
  ['idx_ai_usage_day', 'ai_usage(day)'],
  // recordings retention sweep (scheduler): retention_until <= ?
  ['idx_recordings_retention', 'recordings(retention_until)'],
  // reports: status = 'submitted' AND submitted_at >= ?
  ['idx_test_attempts_status_submitted', 'test_attempts(status, submitted_at)'],
];

const DDL = `
CREATE TABLE IF NOT EXISTS health_probe (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rate_limits (
  key      TEXT PRIMARY KEY,
  hits     INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at);
`;

// PERF_SKIP_V6_INDEXES=1 exists only for the perf/load.mjs before/after comparison — never set it in production.
export function migrateV6({ indexes = process.env.PERF_SKIP_V6_INDEXES !== '1' } = {}) {
  db.exec(DDL);
  if (indexes) for (const [name, on] of V6_INDEXES) db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${on}`);
  db.exec('PRAGMA optimize=0x10002'); // planner statistics where missing/stale (bounded work; also run on shutdown)
  if (db.prepare('PRAGMA user_version').get().user_version < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

/** Perf A/B only (perf/README): drop the v6 indexes again. */
export function dropV6Indexes() {
  for (const [name] of V6_INDEXES) db.exec(`DROP INDEX IF EXISTS ${name}`);
}
