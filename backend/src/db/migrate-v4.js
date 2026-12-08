// v4 schema (§22–24): VIDYORA Live chat/participation/bans, recordings + views, YouTube connection + OAuth states.
// Idempotent; called from migrate() on every start.
import { db } from './connection.js';

const DDL = `
CREATE TABLE IF NOT EXISTS class_chat_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id   INTEGER NOT NULL REFERENCES live_classes(id) ON DELETE CASCADE,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_class ON class_chat_messages(class_id, id);

CREATE TABLE IF NOT EXISTS class_participation (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id  INTEGER NOT NULL REFERENCES live_classes(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TEXT NOT NULL,
  left_at   TEXT,
  seconds   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_participation_class ON class_participation(class_id, user_id);

CREATE TABLE IF NOT EXISTS class_room_bans (
  class_id   INTEGER NOT NULL REFERENCES live_classes(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  banned_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (class_id, user_id)
);

CREATE TABLE IF NOT EXISTS recordings (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id             INTEGER REFERENCES live_classes(id) ON DELETE SET NULL,
  batch_id             INTEGER REFERENCES batches(id) ON DELETE SET NULL,
  course_id            INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  subject_id           INTEGER REFERENCES subjects(id) ON DELETE SET NULL,
  title                TEXT NOT NULL,
  description          TEXT,
  source               TEXT NOT NULL CHECK (source IN ('live_capture','upload','external')),
  status               TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('recording','processing','ready','failed')),
  file_path            TEXT,
  file_name            TEXT,
  mime                 TEXT,
  size_bytes           INTEGER NOT NULL DEFAULT 0,
  duration_sec         INTEGER,
  external_url         TEXT,
  visibility           TEXT NOT NULL DEFAULT 'enrolled' CHECK (visibility IN ('enrolled','staff','public')),
  consent_confirmed    INTEGER NOT NULL DEFAULT 0,
  chunk_count          INTEGER NOT NULL DEFAULT 0,
  last_chunk_at        TEXT,
  created_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  recorded_at          TEXT,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  retention_until      TEXT,
  deleted_at           TEXT,
  youtube_video_id     TEXT,
  youtube_url          TEXT,
  youtube_privacy      TEXT CHECK (youtube_privacy IS NULL OR youtube_privacy IN ('private','unlisted','public')),
  youtube_status       TEXT CHECK (youtube_status IS NULL OR youtube_status IN ('queued','uploading','published','failed')),
  youtube_error        TEXT,
  youtube_published_at TEXT,
  youtube_title        TEXT,
  youtube_description  TEXT,
  youtube_requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_recordings_course ON recordings(course_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_recordings_class ON recordings(class_id);
CREATE INDEX IF NOT EXISTS idx_recordings_batch ON recordings(batch_id);

CREATE TABLE IF NOT EXISTS recording_views (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  recording_id INTEGER NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  viewed_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_recording_views ON recording_views(recording_id, user_id, viewed_at);

CREATE TABLE IF NOT EXISTS youtube_account (
  id                      INTEGER PRIMARY KEY CHECK (id = 1),
  client_id               TEXT,
  client_secret_enc       TEXT,
  refresh_token_enc       TEXT,
  access_token_enc        TEXT,
  access_token_expires_at TEXT,
  scope                   TEXT,
  channel_id              TEXT,
  channel_title           TEXT,
  channel_thumbnail_url   TEXT,
  connected_at            TEXT,
  connected_by            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS oauth_states (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  provider          TEXT NOT NULL,
  state_hash        TEXT NOT NULL UNIQUE,
  code_verifier_enc TEXT NOT NULL,
  redirect_uri      TEXT NOT NULL,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at        TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`;

export function migrateV4() {
  db.exec(DDL);
  // Expired OAuth states are useless; drop them on every start.
  db.prepare('DELETE FROM oauth_states WHERE expires_at < ?').run(new Date().toISOString());
}
