// Upgrading an existing v1 database in place: data kept, role customisations kept,
// new permissions granted only when first inserted, idempotent on re-run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// v1 permission matrix (ARCHITECTURE.md §3)
const V1 = [
  ['dashboard.admin', ['admin']], ['dashboard.teacher', ['teacher']], ['dashboard.student', ['student']],
  ['users.read', ['admin']], ['users.create', ['admin']], ['users.update', ['admin']], ['users.delete', []],
  ['roles.read', ['admin']], ['roles.manage', []], ['courses.read', ['admin', 'teacher']], ['courses.manage', ['admin']],
  ['batches.read', ['admin', 'teacher']], ['batches.manage', ['admin']], ['enrollments.manage', ['admin']],
  ['classes.read', ['admin', 'teacher']], ['classes.manage', ['admin', 'teacher']], ['materials.read', ['admin', 'teacher']],
  ['materials.manage', ['admin', 'teacher']], ['doubts.answer', ['admin', 'teacher']], ['doubts.ask', ['student']],
  ['enquiries.read', ['admin']], ['enquiries.manage', ['admin']], ['audit.read', []], ['student.self', ['student']],
];

function buildV1(dbPath) {
  const d = new DatabaseSync(dbPath);
  d.exec('PRAGMA foreign_keys = ON;');
  d.exec(fs.readFileSync(path.join(__dirname, 'fixtures', 'v1-schema.sql'), 'utf8'));
  for (const [k, n] of [['super_admin', 'Super Admin'], ['admin', 'Admin'], ['teacher', 'Teacher'], ['student', 'Student']]) {
    d.prepare('INSERT INTO roles (key, name, is_system) VALUES (?, ?, 1)').run(k, n);
  }
  const role = Object.fromEntries(d.prepare('SELECT key, id FROM roles').all().map((r) => [r.key, r.id]));
  for (const [key, roles] of V1) {
    const pid = Number(d.prepare('INSERT INTO permissions (key, module) VALUES (?, ?)').run(key, key.split('.')[0]).lastInsertRowid);
    d.prepare('INSERT INTO role_permissions VALUES (?, ?)').run(role.super_admin, pid);
    // customisation made by an admin in v1: teachers lost classes.manage
    for (const r of roles) if (!(r === 'teacher' && key === 'classes.manage')) d.prepare('INSERT INTO role_permissions VALUES (?, ?)').run(role[r], pid);
  }
  d.exec(`
    INSERT INTO users (name, email, phone, password_hash, role_id) VALUES ('Old Teacher', 'old.teacher@example.in', '+91 90000 00000', 'x', ${role.teacher});
    INSERT INTO categories (slug, name) VALUES ('school', 'School');
    INSERT INTO courses (category_id, slug, title) VALUES (1, 'c1', 'Course 1');
    INSERT INTO batches (course_id, name, teacher_id, status) VALUES (1, 'B1', 1, 'active');
    INSERT INTO live_classes (batch_id, title, starts_at, meeting_url, status) VALUES (1, 'Upcoming v1 class', '2099-01-01T10:00:00.000Z', '#', 'scheduled');
    INSERT INTO live_classes (batch_id, title, starts_at, meeting_url, status) VALUES (1, 'Past v1 class', '2020-01-01T10:00:00.000Z', '#', 'completed');
    INSERT INTO materials (course_id, title, type, url) VALUES (1, 'Old link', 'link', 'https://example.com');
    INSERT INTO enquiries (name, phone, type, status, notes) VALUES ('Old Lead', '+91 91111 11111', 'demo', 'contacted', 'called once');
    INSERT INTO enquiries (name, phone, type) VALUES ('Second Lead', '+91 92222 22222', 'contact');
  `);
  d.close();
}

let s;
before(async () => { s = await startServer({ seed: false, beforeBoot: buildV1 }); });
after(async () => { await s.close(); });

const teacherPerms = () => s.q.all(`SELECT p.key FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
                                    JOIN roles r ON r.id = rp.role_id WHERE r.key = 'teacher'`).map((r) => r.key);

test('v1 data survives and new tables/columns exist', () => {
  const tables = s.q.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);
  for (const t of ['class_attendance', 'tests', 'test_questions', 'test_attempts', 'notifications', 'password_resets', 'settings']) assert.ok(tables.includes(t), t);
  assert.ok(!tables.includes('enquiries_v2'));
  const matCols = s.q.all('PRAGMA table_info(materials)').map((c) => c.name);
  for (const c of ['file_path', 'file_name', 'file_size', 'mime_type', 'is_downloadable']) assert.ok(matCols.includes(c), c);
  assert.equal(s.q.one('SELECT is_downloadable FROM materials').is_downloadable, 1);

  const enq = s.q.all('SELECT name, type, status, notes, class_id FROM enquiries ORDER BY id');
  assert.equal(enq.length, 2);
  assert.equal(enq[0].name, 'Old Lead');
  assert.equal(enq[0].notes, 'called once');
  assert.equal(enq[0].class_id, null);
  s.q.run("INSERT INTO enquiries (name, phone, type) VALUES ('New', '+91 93333 33333', 'free_session')");
  assert.equal(s.q.all('PRAGMA foreign_key_check').length, 0);

  assert.ok(s.q.one('SELECT COUNT(*) AS n FROM settings').n >= 9);
  assert.equal(s.q.one("SELECT value FROM settings WHERE key = 'org_name'").value, 'VIDYORA');
});

test('upcoming v1 classes with "#" get a working Jitsi link; past ones untouched', () => {
  assert.match(s.q.one("SELECT meeting_url FROM live_classes WHERE title = 'Upcoming v1 class'").meeting_url, /^https:\/\/meet\.jit\.si\/Vidyora-/);
  assert.equal(s.q.one("SELECT meeting_url FROM live_classes WHERE title = 'Past v1 class'").meeting_url, '#');
});

test('new permissions granted by default, customisations kept', () => {
  const tp = teacherPerms();
  for (const k of ['tests.read', 'tests.manage', 'attendance.manage', 'notifications.broadcast']) assert.ok(tp.includes(k), k);
  assert.ok(!tp.includes('classes.manage'), 'v1 customisation must survive the upgrade');
  assert.ok(!tp.includes('settings.manage'));
});

test('re-running migrate is idempotent and does not re-grant revoked permissions', async () => {
  const { migrate } = await import('../src/db/migrate.js');
  s.q.run(`DELETE FROM role_permissions WHERE role_id = (SELECT id FROM roles WHERE key = 'teacher')
           AND permission_id = (SELECT id FROM permissions WHERE key = 'tests.manage')`);
  s.q.run("UPDATE settings SET value = '+91 99999 99999' WHERE key = 'contact_phone'");
  const before = s.q.one('SELECT COUNT(*) AS n FROM enquiries').n;
  migrate();
  migrate();
  const tp = teacherPerms();
  assert.ok(!tp.includes('tests.manage'));
  assert.ok(tp.includes('tests.read'));
  assert.equal(s.q.one('SELECT COUNT(*) AS n FROM enquiries').n, before);
  assert.equal(s.q.one("SELECT value FROM settings WHERE key = 'contact_phone'").value, '+91 99999 99999');
  const { PERMISSIONS } = await import('../src/db/rbac.js');
  assert.equal(s.q.one('SELECT COUNT(*) AS n FROM permissions').n, PERMISSIONS.length);
});

test('upgraded server answers v2 endpoints', async () => {
  const r = await s.client().get('/public/settings');
  assert.equal(r.status, 200);
  assert.equal(r.data.contact_phone, '+91 99999 99999');
  assert.deepEqual((await s.client().get('/public/free-sessions')).data, []);
});
