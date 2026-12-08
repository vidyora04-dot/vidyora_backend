// Builds a "v2" database at $DB_PATH for the v3 migration test: a fully seeded current DB with every v3 table,
// column, permission and setting removed again (plus v2-style data: a converted enquiry recorded only in notes,
// a test with show_answers = 0). Run as a child process with DB_PATH / UPLOADS_DIR / JWT_SECRET set.
const { seed } = await import('../../src/db/seed.js');
const { db } = await import('../../src/db/connection.js');
console.log = () => {};
seed();

db.exec('PRAGMA foreign_keys = OFF');
for (const t of ['ai_usage', 'ai_messages', 'ai_conversations', 'teacher_profiles', 'assignment_submissions', 'assignments']) db.exec(`DROP TABLE IF EXISTS ${t}`);
const drop = {
  doubts: ['attachment_path', 'attachment_name', 'attachment_mime', 'answer_attachment_path', 'answer_attachment_name', 'answer_attachment_mime'],
  users: ['avatar_path', 'token_version', 'failed_logins', 'failed_window_start', 'locked_until', 'anonymized_at'],
  live_classes: ['reminder_sent_at'],
  tests: ['answers_visibility'],
};
for (const [table, cols] of Object.entries(drop)) for (const c of cols) db.exec(`ALTER TABLE ${table} DROP COLUMN ${c}`);

// enquiries.converted_user_id has a FK, so DROP COLUMN is not allowed: rebuild the table without it.
const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'enquiries'").get().sql;
const stripped = sql.replace(/,\s*converted_user_id INTEGER REFERENCES users\(id\) ON DELETE SET NULL/, '');
if (stripped === sql) throw new Error('could not strip converted_user_id');
const cols = db.prepare('PRAGMA table_info(enquiries)').all().map((c) => c.name).filter((c) => c !== 'converted_user_id').join(', ');
db.exec(stripped.replace(/CREATE TABLE "?enquiries"?/, 'CREATE TABLE enquiries_v2'));
db.exec(`INSERT INTO enquiries_v2 (${cols}) SELECT ${cols} FROM enquiries`);
db.exec('DROP TABLE enquiries');
db.exec('ALTER TABLE enquiries_v2 RENAME TO enquiries');

const V3_PERMS = ['assignments.read', 'assignments.manage', 'assignments.submit', 'ai.use', 'ai.manage', 'reports.export'];
for (const k of V3_PERMS) {
  db.prepare('DELETE FROM role_permissions WHERE permission_id = (SELECT id FROM permissions WHERE key = ?)').run(k);
  db.prepare('DELETE FROM permissions WHERE key = ?').run(k);
}
for (const k of ['ai_enabled', 'ai_daily_limit_student', 'ai_daily_limit_staff', 'reminder_minutes_before']) db.prepare('DELETE FROM settings WHERE key = ?').run(k);

// v2-style data
const student = db.prepare("SELECT id FROM users WHERE email = 'kabir.malhotra@example.in'").get().id;
db.prepare("UPDATE enquiries SET status = 'converted', notes = ? WHERE name = 'Aisha Khan'").run(`Called. Converted to student account #${student}.`);
db.prepare("UPDATE tests SET show_answers = 0 WHERE title LIKE 'Quadratic%'").run();
db.exec('PRAGMA foreign_keys = ON');
db.close();
