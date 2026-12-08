// Upgrading a v2 database to v3 in place: tables/columns added, data kept, new permissions granted only when
// first inserted, answers_visibility + converted_user_id backfilled, idempotent on re-run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let srv; let usersBefore;

before(async () => {
  srv = await startServer({
    seed: false,
    beforeBoot: (dbPath) => {
      execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'test/fixtures/make-v2-db.mjs'], {
        cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...process.env, DB_PATH: dbPath, UPLOADS_DIR: path.join(path.dirname(dbPath), 'uploads'), NODE_ENV: 'test' },
      });
    },
  });
  usersBefore = srv.q.one('SELECT COUNT(*) AS n FROM users').n;
});
after(() => srv.close());

const cols = (t) => srv.q.all(`PRAGMA table_info(${t})`).map((c) => c.name);
const roleHas = (role, perm) => !!srv.q.one(`SELECT 1 FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
  JOIN permissions p ON p.id = rp.permission_id WHERE r.key = ? AND p.key = ?`, role, perm);

test('v2 → v3: schema, data, permissions and backfills', async () => {
  assert.ok(usersBefore > 20, 'v2 data kept');
  for (const t of ['assignments', 'assignment_submissions', 'teacher_profiles', 'ai_conversations', 'ai_messages', 'ai_usage']) {
    assert.ok(srv.q.one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", t), t);
  }
  assert.ok(cols('users').includes('token_version'));
  assert.ok(cols('doubts').includes('answer_attachment_path'));
  assert.ok(cols('enquiries').includes('converted_user_id'));
  assert.ok(cols('live_classes').includes('reminder_sent_at'));

  assert.ok(roleHas('teacher', 'assignments.manage'));
  assert.ok(roleHas('student', 'assignments.submit'));
  assert.ok(roleHas('student', 'ai.use'));
  assert.ok(roleHas('admin', 'reports.export'));
  assert.ok(!roleHas('admin', 'ai.manage'));
  assert.equal(srv.q.one("SELECT value FROM settings WHERE key = 'ai_daily_limit_student'").value, '20');

  assert.equal(srv.q.one("SELECT answers_visibility FROM tests WHERE title LIKE 'Quadratic%'").answers_visibility, 'never');
  assert.equal(srv.q.one("SELECT answers_visibility FROM tests WHERE title LIKE 'Laws of Motion%'").answers_visibility, 'after_close');
  assert.equal(srv.q.one("SELECT converted_user_id FROM enquiries WHERE name = 'Aisha Khan'").converted_user_id, srv.q.userId('kabir.malhotra@example.in'));
  assert.equal(srv.q.one('SELECT COUNT(*) AS n FROM users WHERE token_version <> 0').n, 0);

  // existing sessions/logins keep working on the upgraded DB; v3 endpoints answer
  const st = await srv.as('student@vidyora.local');
  assert.equal((await st.get('/student/assignments')).status, 200);
  assert.equal((await st.get('/ai/status')).status, 200);
});

test('re-running the migration keeps admin customisations (permissions inserted only once)', async () => {
  srv.q.run("DELETE FROM role_permissions WHERE role_id = (SELECT id FROM roles WHERE key = 'student') AND permission_id = (SELECT id FROM permissions WHERE key = 'ai.use')");
  srv.q.run("UPDATE settings SET value = '5' WHERE key = 'ai_daily_limit_student'");
  srv.q.run("UPDATE tests SET answers_visibility = 'immediately' WHERE title LIKE 'Quadratic%'");
  const { migrate } = await import('../src/db/migrate.js');
  migrate();
  migrate();
  assert.ok(!roleHas('student', 'ai.use'), 'revoked permission stays revoked');
  assert.equal(srv.q.one("SELECT value FROM settings WHERE key = 'ai_daily_limit_student'").value, '5');
  assert.equal(srv.q.one("SELECT answers_visibility FROM tests WHERE title LIKE 'Quadratic%'").answers_visibility, 'immediately');
});
