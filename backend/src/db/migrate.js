import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, transaction } from './connection.js';
import { ROLES, PERMISSIONS } from './rbac.js';
import { jitsiRoomUrl } from '../utils/jitsi.js';
import { migrateV3 } from './migrate-v3.js';
import { migrateV4 } from './migrate-v4.js';
import { migrateV5 } from './migrate-v5.js';
import { migrateV6 } from './migrate-v6.js';
import { migrateCleanUrls } from './migrate-clean-urls.js';
import { migrateSecurity } from './migrate-security.js';
import { migrateIntegrations } from './migrate-integrations.js';
import { migrateCurriculum } from './migrate-curriculum.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Enquiries table (v2: type also allows 'free_session', optional class_id). */
const ENQUIRIES_DDL = (name) => `CREATE TABLE IF NOT EXISTS ${name} (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  phone           TEXT NOT NULL,
  email           TEXT,
  course_interest TEXT,
  message         TEXT,
  type            TEXT NOT NULL DEFAULT 'contact' CHECK (type IN ('demo','contact','free_session')),
  status          TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','converted','closed')),
  notes           TEXT,
  class_id        INTEGER REFERENCES live_classes(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
)`;

/** Columns added to v1 tables (applied only when missing). */
const ADDED_COLUMNS = [
  ['materials', 'file_path', 'TEXT'],
  ['materials', 'file_name', 'TEXT'],
  ['materials', 'file_size', 'INTEGER'],
  ['materials', 'mime_type', 'TEXT'],
  ['materials', 'is_downloadable', 'INTEGER NOT NULL DEFAULT 1'],
];

export const SETTINGS_DEFAULTS = {
  org_name: 'VIDYORA',
  tagline: 'Learn. Grow. Achieve.',
  contact_phone: '',
  contact_email: '',
  contact_address: '',
  whatsapp: '',
  youtube_url: '',
  instagram_url: '',
  support_hours: '',
};

const columnsOf = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

/** v1 enquiries had CHECK(type IN ('demo','contact')) and no class_id: rebuild the table, keeping every row. */
function upgradeEnquiries() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'enquiries'").get();
  if (!row) {
    db.exec(ENQUIRIES_DDL('enquiries'));
    return;
  }
  if (row.sql.includes('free_session') && columnsOf('enquiries').includes('class_id')) return;

  const keep = columnsOf('enquiries').filter((c) => c !== 'class_id').join(', ');
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    transaction(() => {
      db.exec('DROP TABLE IF EXISTS enquiries_v2');
      db.exec(ENQUIRIES_DDL('enquiries_v2'));
      db.exec(`INSERT INTO enquiries_v2 (${keep}) SELECT ${keep} FROM enquiries`);
      db.exec('DROP TABLE enquiries');
      db.exec('ALTER TABLE enquiries_v2 RENAME TO enquiries');
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/**
 * Idempotent migration: creates tables, upgrades v1 tables in place and makes
 * sure all system roles and permissions exist. Default role→permission grants
 * are only inserted when a permission is new, so admin edits made through the
 * Roles screen survive restarts and upgrades.
 */
export function migrate() {
  db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  upgradeEnquiries();
  db.exec('CREATE INDEX IF NOT EXISTS idx_enquiries_created ON enquiries(created_at)');

  for (const [table, col, def] of ADDED_COLUMNS) {
    if (!columnsOf(table).includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
  migrateV3(); // v3 tables/columns/settings + §25 security columns (src/db/migrate-v3.js)
  migrateV4(); // v4 live/recordings/youtube tables (src/db/migrate-v4.js)
  migrateV5(); // v5 email_outbox (src/db/migrate-v5.js)
  migrateSecurity(); // §35 2FA + sessions tables (src/db/migrate-security.js)
  migrateV6(); // v6 §34 performance indexes, health probe, shared rate limits, user_version (src/db/migrate-v6.js)
  migrateCleanUrls(); // §37 stored /portal/….html links → clean URLs (src/db/migrate-clean-urls.js)
  migrateIntegrations(); // §38 meeting integrations: provider credentials, class meetings, recording imports
  migrateCurriculum(); // §39 course builder: course fields, modules, lessons, lesson progress (src/db/migrate-curriculum.js)

  transaction(() => {
    const insRole = db.prepare('INSERT OR IGNORE INTO roles (key, name, description, is_system) VALUES (?, ?, ?, 1)');
    for (const r of ROLES) insRole.run(r.key, r.name, r.description);

    const roleId = Object.fromEntries(db.prepare('SELECT key, id FROM roles').all().map((r) => [r.key, r.id]));
    const insPerm = db.prepare('INSERT OR IGNORE INTO permissions (key, module, description) VALUES (?, ?, ?)');
    const grant = db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)');

    for (const [key, module, description, roles] of PERMISSIONS) {
      const res = insPerm.run(key, module, description);
      const permId = db.prepare('SELECT id FROM permissions WHERE key = ?').get(key).id;
      // super_admin always gets every row (also enforced in code).
      grant.run(roleId.super_admin, permId);
      if (res.changes > 0) for (const rk of roles) grant.run(roleId[rk], permId);
    }

    const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(SETTINGS_DEFAULTS)) insSetting.run(k, v);

    // Give upcoming classes that have no usable meeting link a free Jitsi room (v1 data used '#').
    const noLink = db.prepare(`SELECT id FROM live_classes WHERE status IN ('scheduled','live')
                               AND (meeting_url IS NULL OR TRIM(meeting_url) IN ('', '#'))`).all();
    const setLink = db.prepare('UPDATE live_classes SET meeting_url = ? WHERE id = ?');
    for (const c of noLink) setLink.run(jitsiRoomUrl(), c.id);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  migrate();
  console.log('Migration complete.');
}
