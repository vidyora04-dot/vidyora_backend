// v5 schema (§28.1): email_outbox — every mail the platform sends (or would send) is recorded here.
// Idempotent; called from migrate() on every start.
import { db } from './connection.js';

const DDL = `
CREATE TABLE IF NOT EXISTS email_outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  to_email   TEXT NOT NULL,
  subject    TEXT NOT NULL,
  kind       TEXT NOT NULL,
  body_text  TEXT,
  body_html  TEXT,
  status     TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','outbox')),
  error      TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  sent_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_email_outbox_created ON email_outbox(created_at);
CREATE INDEX IF NOT EXISTS idx_email_outbox_kind ON email_outbox(kind, id);
`;

export function migrateV5() {
  db.exec(DDL);
  // A process that stopped mid-send leaves 'queued' rows behind; they are never retried (links may have expired).
  // §34: only the primary — a worker (re)starting must not fail mails another running instance is still sending.
  if ((process.env.INSTANCE_ROLE || 'primary') === 'worker') return;
  db.prepare("UPDATE email_outbox SET status = 'failed', error = 'Interrupted by a server restart' WHERE status = 'queued'").run();
}
