// Perf seed (§34): demo seed + bulk volume on a THROW-AWAY database. Refuses to touch backend/data/vidyora.db.
//   DB_PATH=/tmp/x/perf.db UPLOADS_DIR=/tmp/x/u JWT_SECRET=<random> NODE_ENV=test \
//     node --disable-warning=ExperimentalWarning perf/seed.mjs [--students 2000 --batches 300 --classes 5000] [--no-v6] [--out fixtures.json]
// Volume: students (+ profiles), teachers, batches (≤ 6 students each, as the CHECK requires — students join 1–2 batches),
// live classes (−45…+45 days), materials, doubts, notifications (25/student), one published test per batch with
// 10 questions and an in-progress attempt for every enrolled student. Writes a fixtures JSON for perf/load.mjs.
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';

const arg = (name, d) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const N = { students: Number(arg('students', 2000)), batches: Number(arg('batches', 300)), classes: Number(arg('classes', 5000)) };
const OUT = path.resolve(arg('out', path.join(path.dirname(process.env.DB_PATH || '.'), 'fixtures.json')));

if (!process.env.DB_PATH || /backend\/data\/vidyora\.db$/.test(path.resolve(process.env.DB_PATH))) {
  console.error('Refusing: set DB_PATH to a temporary database (never backend/data/vidyora.db).');
  process.exit(1);
}

const { db, transaction } = await import('../src/db/connection.js');
const { seed } = await import('../src/db/seed.js');
const quiet = console.log;
console.log = () => {};
seed();
console.log = quiet;
if (process.argv.includes('--no-v6')) {
  const { dropV6Indexes } = await import('../src/db/migrate-v6.js');
  dropV6Indexes();
}

const PASSWORD = 'Perf@12345';
const hash = bcrypt.hashSync(PASSWORD, 10);
const roleId = (k) => db.prepare('SELECT id FROM roles WHERE key = ?').get(k).id;
const courses = db.prepare('SELECT id FROM courses').all().map((r) => r.id);
const subjectsOf = Object.groupBy(db.prepare('SELECT id, course_id FROM subjects').all(), (r) => r.course_id);
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const DAY = 86_400_000;
const rnd = (n) => Math.floor(Math.random() * n);

const t0 = Date.now();
const fixtures = { password: PASSWORD, students: [], teachers: [], courses: db.prepare('SELECT slug FROM courses').all().map((r) => r.slug) };

transaction(() => {
  const insUser = db.prepare('INSERT INTO users (name, email, phone, password_hash, role_id, status) VALUES (?, ?, ?, ?, ?, \'active\')');
  const insProfile = db.prepare('INSERT INTO student_profiles (user_id, class_level, city) VALUES (?, ?, ?)');
  const teachers = [];
  for (let i = 0; i < Math.max(10, Math.ceil(N.batches / 6)); i += 1) {
    const id = Number(insUser.run(`Perf Teacher ${i}`, `perf.teacher${i}@perf.test`, '+91 90000 00000', hash, roleId('teacher')).lastInsertRowid);
    teachers.push(id);
    fixtures.teachers.push({ id, email: `perf.teacher${i}@perf.test` });
  }
  const students = [];
  for (let i = 0; i < N.students; i += 1) {
    const id = Number(insUser.run(`Perf Student ${i}`, `perf.student${i}@perf.test`, '+91 90000 11111', hash, roleId('student')).lastInsertRowid);
    insProfile.run(id, 'Class 12', 'Pune');
    students.push(id);
  }

  const insBatch = db.prepare("INSERT INTO batches (course_id, name, teacher_id, max_students, start_date, status) VALUES (?, ?, ?, 6, ?, 'active')");
  const batches = [];
  for (let i = 0; i < N.batches; i += 1) {
    const course = courses[i % courses.length];
    batches.push({ id: Number(insBatch.run(course, `Perf Batch ${i}`, teachers[i % teachers.length], iso(-60 * DAY).slice(0, 10)).lastInsertRowid), course, n: 0 });
  }

  // Enrolments: each student in 1–2 batches with free seats (max 6/batch).
  const insEnr = db.prepare('INSERT OR IGNORE INTO enrollments (batch_id, student_id, enrolled_at) VALUES (?, ?, ?)');
  const byStudent = new Map();
  let b = 0;
  for (const sid of students) {
    const want = 1 + rnd(2);
    const mine = [];
    for (let k = 0; k < want; k += 1) {
      let tries = 0;
      while (batches[b % batches.length].n >= 6 && tries < batches.length) { b += 1; tries += 1; }
      const batch = batches[b % batches.length];
      if (batch.n >= 6 || mine.includes(batch)) break;
      insEnr.run(batch.id, sid, iso(-50 * DAY));
      batch.n += 1;
      mine.push(batch);
      b += 1 + rnd(3);
    }
    byStudent.set(sid, mine);
  }

  const insClass = db.prepare('INSERT INTO live_classes (batch_id, subject_id, title, starts_at, duration_min, status, created_by, meeting_url) VALUES (?, ?, ?, ?, 60, ?, ?, ?)');
  for (let i = 0; i < N.classes; i += 1) {
    const batch = batches[i % batches.length];
    const offset = (rnd(90) - 45) * DAY + rnd(10) * 3_600_000;
    const status = offset < -DAY ? 'completed' : 'scheduled';
    const subj = subjectsOf[batch.course]?.[0]?.id ?? null;
    insClass.run(batch.id, subj, `Perf class ${i}`, iso(offset), status, teachers[i % teachers.length], 'https://meet.jit.si/perf');
  }

  const insMat = db.prepare("INSERT INTO materials (course_id, title, type, url, description, created_by, created_at) VALUES (?, ?, 'link', 'https://example.org/m', 'Perf material', ?, ?)");
  for (let i = 0; i < 1500; i += 1) insMat.run(courses[i % courses.length], `Perf material ${i}`, teachers[i % teachers.length], iso(-rnd(60) * DAY));

  const insDoubt = db.prepare('INSERT INTO doubts (student_id, course_id, question, status, created_at) VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < 4000; i += 1) {
    const sid = students[i % students.length];
    const batch = byStudent.get(sid)?.[0];
    if (batch) insDoubt.run(sid, batch.course, `Perf doubt ${i}: why does this work?`, i % 3 ? 'answered' : 'open', iso(-rnd(60) * DAY));
  }

  const insNote = db.prepare("INSERT INTO notifications (user_id, type, title, body, link, is_read, created_at) VALUES (?, 'announcement', ?, 'Perf body', '/portal/student/index.html', ?, ?)");
  for (const sid of students) for (let k = 0; k < 25; k += 1) insNote.run(sid, `Notice ${k}`, k < 20 ? 1 : 0, iso(-rnd(60) * DAY));

  // One published test per batch, 10 questions, open for 30 days; every enrolled student has an in-progress attempt.
  const insTest = db.prepare(`INSERT INTO tests (course_id, batch_id, title, type, duration_min, available_from, available_until, status, created_by)
                              VALUES (?, ?, ?, 'practice', 600, ?, ?, 'published', ?)`);
  const insQ = db.prepare('INSERT INTO test_questions (test_id, question, options, correct_index, marks, sort_order) VALUES (?, ?, ?, ?, 4, ?)');
  const insAtt = db.prepare("INSERT OR IGNORE INTO test_attempts (test_id, student_id, status, started_at, answers) VALUES (?, ?, 'in_progress', ?, '{}')");
  const testOf = new Map();
  for (const batch of batches) {
    const tid = Number(insTest.run(batch.course, batch.id, `Perf test ${batch.id}`, iso(-DAY), iso(30 * DAY), teachers[0]).lastInsertRowid);
    const qids = [];
    for (let q = 0; q < 10; q += 1) qids.push(Number(insQ.run(tid, `Q${q}?`, JSON.stringify(['A', 'B', 'C', 'D']), q % 4, q).lastInsertRowid));
    testOf.set(batch.id, { tid, qids });
  }
  for (const sid of students) {
    const batch = byStudent.get(sid)?.[0];
    const t = batch && testOf.get(batch.id);
    if (t) insAtt.run(t.tid, sid, iso(-60_000));
    fixtures.students.push({ id: sid, email: `perf.student${students.indexOf(sid)}@perf.test`, test_id: t?.tid ?? null, qids: t?.qids ?? [] });
  }
});
// §35 tracked sessions (when present): signed-in VUs need a live `sessions` row and the `sid` claim in their JWT.
const sessionCols = new Set(db.prepare("SELECT name FROM pragma_table_info('sessions')").all().map((r) => r.name));
if (sessionCols.has('user_id')) {
  const now = new Date().toISOString();
  const vals = { token_version: 0, created_at: now, last_seen_at: now, expires_at: iso(DAY), ip: '10.0.0.0/24', user_agent: 'perf', auth_method: 'password' };
  const cols = ['user_id', ...Object.keys(vals).filter((c) => sessionCols.has(c))];
  const ins = db.prepare(`INSERT INTO sessions (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
  transaction(() => {
    for (const u of [...fixtures.students, ...fixtures.teachers]) {
      u.sid = Number(ins.run(u.id, ...cols.slice(1).map((c) => vals[c])).lastInsertRowid);
    }
  });
}
db.exec('PRAGMA optimize');

const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
fs.writeFileSync(OUT, JSON.stringify(fixtures));
console.log(JSON.stringify({
  seconds: (Date.now() - t0) / 1000, fixtures: OUT,
  rows: Object.fromEntries(['users', 'batches', 'enrollments', 'live_classes', 'materials', 'doubts', 'notifications', 'tests', 'test_questions', 'test_attempts'].map((t) => [t, count(t)])),
}));
db.close();
