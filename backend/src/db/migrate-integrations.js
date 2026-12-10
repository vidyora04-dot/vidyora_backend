// §38 meeting integrations (Zoom, Google Meet, Microsoft Teams): provider credentials (secrets encrypted at rest),
// one provider meeting per class, recording-import bookkeeping on recordings. Idempotent; called from migrate().
import { db } from './connection.js';

const DDL = `
CREATE TABLE IF NOT EXISTS meeting_integrations (
  provider                TEXT PRIMARY KEY CHECK (provider IN ('zoom','google_meet','teams')),
  enabled                 INTEGER NOT NULL DEFAULT 0,
  account_id              TEXT,
  tenant_id               TEXT,
  client_id               TEXT,
  host_user               TEXT,
  client_secret_enc       TEXT,
  webhook_secret_enc      TEXT,
  refresh_token_enc       TEXT,
  access_token_enc        TEXT,
  access_token_expires_at TEXT,
  scope                   TEXT,
  connected_account       TEXT,
  connected_at            TEXT,
  connected_by            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  last_test_at            TEXT,
  last_test_ok            INTEGER,
  last_error              TEXT,
  updated_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS class_meetings (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id           INTEGER UNIQUE REFERENCES live_classes(id) ON DELETE SET NULL,
  detached_class_id  INTEGER,
  provider           TEXT NOT NULL CHECK (provider IN ('zoom','google_meet','teams')),
  external_id        TEXT,
  join_url           TEXT,
  meeting_code       TEXT,
  extra              TEXT,
  sync_status        TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','failed','deleted')),
  sync_action        TEXT NOT NULL DEFAULT 'create' CHECK (sync_action IN ('create','update','delete')),
  sync_version       INTEGER NOT NULL DEFAULT 1,
  sync_attempts      INTEGER NOT NULL DEFAULT 0,
  next_sync_at       TEXT,
  sync_error         TEXT,
  recording_status   TEXT NOT NULL DEFAULT 'none' CHECK (recording_status IN ('none','waiting','importing','imported','not_found','failed')),
  recording_attempts INTEGER NOT NULL DEFAULT 0,
  next_recording_at  TEXT,
  recording_error    TEXT,
  recording_id       INTEGER REFERENCES recordings(id) ON DELETE SET NULL,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_class_meetings_sync ON class_meetings(sync_status, next_sync_at);
CREATE INDEX IF NOT EXISTS idx_class_meetings_rec ON class_meetings(recording_status, next_recording_at);
CREATE INDEX IF NOT EXISTS idx_class_meetings_ext ON class_meetings(provider, external_id);
`;

const columnsOf = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

export function migrateIntegrations() {
  db.exec(DDL);
  const cols = columnsOf('recordings');
  if (!cols.includes('import_provider')) db.exec('ALTER TABLE recordings ADD COLUMN import_provider TEXT');
  if (!cols.includes('import_ref')) db.exec('ALTER TABLE recordings ADD COLUMN import_ref TEXT');
  // Never import the same provider file twice — also not after an admin deleted the imported recording.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_recordings_import ON recordings(import_provider, import_ref)
           WHERE import_ref IS NOT NULL`);
  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  ins.run('integrations_auto_import', '1');
  ins.run('integrations_auto_youtube', 'off');
}
