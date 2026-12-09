// §35 account security tables: TOTP 2FA (secret encrypted at rest), hashed recovery codes, login challenges and
// tracked sessions. Idempotent; called from migrate() after v6. Does not bump PRAGMA user_version (shared counter
// owned by the platform migrations) — every statement is CREATE … IF NOT EXISTS.
import { db } from './connection.js';

const DDL = `
CREATE TABLE IF NOT EXISTS user_totp (
  user_id             INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc          TEXT,
  pending_secret_enc  TEXT,
  pending_created_at  TEXT,
  enabled_at          TEXT,
  last_used_step      INTEGER NOT NULL DEFAULT 0,
  failed_count        INTEGER NOT NULL DEFAULT 0,
  failed_window_start TEXT,
  locked_until        TEXT
);
CREATE TABLE IF NOT EXISTS user_recovery_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  used_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON user_recovery_codes(user_id);
CREATE TABLE IF NOT EXISTS twofa_challenges (
  jti        TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  used_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_twofa_challenges_user ON twofa_challenges(user_id);
CREATE TABLE IF NOT EXISTS sessions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_version  INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  ip             TEXT,
  user_agent     TEXT,
  auth_method    TEXT NOT NULL DEFAULT 'password',
  revoked_at     TEXT,
  revoked_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, revoked_at);
`;

export function migrateSecurity() {
  db.exec(DDL);
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('require_2fa_roles', '[]')").run();
}
