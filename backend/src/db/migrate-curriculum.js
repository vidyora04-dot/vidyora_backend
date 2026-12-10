// §39 Course builder & curriculum: course detail columns, modules → lessons, per-student lesson progress.
// Idempotent; called from migrate() on every start (works on a fresh and on an existing database).
import { db } from './connection.js';

const COURSE_COLUMNS = [
  ['overview', 'TEXT'],
  ['outcomes', 'TEXT'],
  ['requirements', 'TEXT'],
  ['language', 'TEXT'],
  ['fee_text', 'TEXT'],
  ['cover_path', 'TEXT'],
  // Existing courses stay visible on the website: they are 'published' (the builder creates drafts explicitly).
  ['status', "TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft','published','archived'))"],
  ['published_at', 'TEXT'],
  ['updated_at', 'TEXT'],
];

const DDL = `
CREATE TABLE IF NOT EXISTS course_modules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id   INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  subject_id  INTEGER REFERENCES subjects(id) ON DELETE SET NULL,
  title       TEXT NOT NULL,
  description TEXT,
  position    INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_course_modules_course ON course_modules(course_id, position);

CREATE TABLE IF NOT EXISTS course_lessons (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  module_id     INTEGER NOT NULL REFERENCES course_modules(id) ON DELETE CASCADE,
  course_id     INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  type          TEXT NOT NULL CHECK (type IN ('video','notes','live_class','test','assignment','text')),
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  is_preview    INTEGER NOT NULL DEFAULT 0,
  duration_min  INTEGER,
  position      INTEGER NOT NULL DEFAULT 1,
  video_source  TEXT CHECK (video_source IN ('recording','youtube','upload')),
  recording_id  INTEGER REFERENCES recordings(id) ON DELETE SET NULL,
  youtube_id    TEXT,
  video_path    TEXT,
  video_name    TEXT,
  video_mime    TEXT,
  video_size    INTEGER,
  material_id   INTEGER REFERENCES materials(id) ON DELETE SET NULL,
  class_id      INTEGER REFERENCES live_classes(id) ON DELETE SET NULL,
  test_id       INTEGER REFERENCES tests(id) ON DELETE SET NULL,
  assignment_id INTEGER REFERENCES assignments(id) ON DELETE SET NULL,
  body          TEXT,
  public_file   INTEGER NOT NULL DEFAULT 0,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_course_lessons_module ON course_lessons(module_id, position);
CREATE INDEX IF NOT EXISTS idx_course_lessons_course ON course_lessons(course_id, status);

CREATE TABLE IF NOT EXISTS lesson_progress (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  lesson_id        INTEGER NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
  student_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status           TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','completed')),
  watched_seconds  INTEGER NOT NULL DEFAULT 0,
  position_seconds INTEGER NOT NULL DEFAULT 0,
  percent          INTEGER NOT NULL DEFAULT 0,
  completed_at     TEXT,
  last_viewed_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (lesson_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_lesson_progress_student ON lesson_progress(student_id, last_viewed_at);
`;

export function migrateCurriculum() {
  const have = new Set(db.prepare('PRAGMA table_info(courses)').all().map((c) => c.name));
  for (const [col, def] of COURSE_COLUMNS) {
    if (!have.has(col)) db.exec(`ALTER TABLE courses ADD COLUMN ${col} ${def}`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_courses_status ON courses(status, is_active)');
  db.exec(DDL);
}
