// v3 (+ §25 security fixes) migration steps. Idempotent; called at the end of migrate().
// Kept in its own file so other migration work can evolve migrate.js independently.
import { db, transaction } from './connection.js';

export const V3_SETTINGS_DEFAULTS = {
  ai_enabled: '1',
  ai_daily_limit_student: '20',
  ai_daily_limit_staff: '50',
  reminder_minutes_before: '30',
};

const columnsOf = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/** Columns added to existing tables (only when missing). */
const V3_COLUMNS = [
  ['doubts', 'attachment_path', 'TEXT'],
  ['doubts', 'attachment_name', 'TEXT'],
  ['doubts', 'attachment_mime', 'TEXT'],
  ['doubts', 'answer_attachment_path', 'TEXT'],
  ['doubts', 'answer_attachment_name', 'TEXT'],
  ['doubts', 'answer_attachment_mime', 'TEXT'],
  ['users', 'avatar_path', 'TEXT'],
  ['users', 'token_version', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'failed_logins', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'failed_window_start', 'TEXT'],
  ['users', 'locked_until', 'TEXT'],
  ['users', 'anonymized_at', 'TEXT'],
  ['live_classes', 'reminder_sent_at', 'TEXT'],
  ['enquiries', 'converted_user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
  // show_answers modes (review MED 5): 'after_close' | 'immediately' | 'never'
  ['tests', 'answers_visibility', "TEXT NOT NULL DEFAULT 'after_close'"],
];

const V3_TABLES = `
CREATE TABLE IF NOT EXISTS assignments (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id       INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  batch_id        INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  subject_id      INTEGER REFERENCES subjects(id) ON DELETE SET NULL,
  title           TEXT NOT NULL,
  instructions    TEXT,
  max_marks       REAL NOT NULL DEFAULT 10,
  due_at          TEXT NOT NULL,
  allow_late      INTEGER NOT NULL DEFAULT 1,
  attachment_path TEXT,
  attachment_name TEXT,
  attachment_mime TEXT,
  status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','closed')),
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_assignments_course ON assignments(course_id);

CREATE TABLE IF NOT EXISTS assignment_submissions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  student_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text_answer   TEXT,
  file_path     TEXT,
  file_name     TEXT,
  file_mime     TEXT,
  file_size     INTEGER,
  submitted_at  TEXT NOT NULL,
  is_late       INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','graded','returned')),
  marks         REAL,
  feedback      TEXT,
  graded_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  graded_at     TEXT,
  UNIQUE (assignment_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_submissions_student ON assignment_submissions(student_id);

CREATE TABLE IF NOT EXISTS teacher_profiles (
  user_id          INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  headline         TEXT,
  bio              TEXT,
  qualification    TEXT,
  experience_years INTEGER,
  subjects         TEXT NOT NULL DEFAULT '[]',
  avatar_path      TEXT,
  is_public        INTEGER NOT NULL DEFAULT 0,
  sort_order       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ai_conversations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id  INTEGER REFERENCES courses(id) ON DELETE SET NULL,
  subject_id INTEGER REFERENCES subjects(id) ON DELETE SET NULL,
  title      TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_ai_conversations_user ON ai_conversations(user_id);

CREATE TABLE IF NOT EXISTS ai_messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
  role            TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content         TEXT NOT NULL,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_ai_messages_conv ON ai_messages(conversation_id);

CREATE TABLE IF NOT EXISTS ai_usage (
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day           TEXT NOT NULL,
  requests      INTEGER NOT NULL DEFAULT 0,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
`;

export function migrateV3() {
  db.exec(V3_TABLES);
  const newTestsColumn = !columnsOf('tests').includes('answers_visibility');
  for (const [table, col, def] of V3_COLUMNS) {
    if (hasTable(table) && !columnsOf(table).includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
  transaction(() => {
    // Existing tests: show_answers=0 → never; show_answers=1 → after_close (safe default: no answers while a test is open).
    if (newTestsColumn) db.exec("UPDATE tests SET answers_visibility = CASE WHEN show_answers = 0 THEN 'never' ELSE 'after_close' END");
    // v2 converted enquiries recorded the account only in notes; keep them blocked from a second conversion.
    const setConv = db.prepare('UPDATE enquiries SET converted_user_id = ? WHERE id = ?');
    const userExists = db.prepare('SELECT 1 FROM users WHERE id = ?');
    for (const e of db.prepare("SELECT id, notes FROM enquiries WHERE converted_user_id IS NULL AND status = 'converted' AND notes LIKE '%Converted to student account #%'").all()) {
      const m = /Converted to student account #(\d+)/.exec(e.notes);
      if (m && userExists.get(Number(m[1]))) setConv.run(Number(m[1]), e.id);
    }
    const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(V3_SETTINGS_DEFAULTS)) insSetting.run(k, v);
  });
}
