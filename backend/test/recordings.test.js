// Recordings (§23): live-capture chunk flow, uploads, external links, Range streaming, access, retention.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, iso, MIN, DAY } from './helpers.js';

const SAMPLE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'fixtures', 'sample-lesson.webm'));

let s;
let teacher; let student; let outsider; let otherTeacher; let admin; let superAdmin;
let neet; let classId; let rec;
before(async () => {
  s = await startServer();
  [teacher, student, outsider, otherTeacher, admin, superAdmin] = await Promise.all(
    ['teacher@vidyora.local', 'student@vidyora.local', 'ananya.reddy@example.in', 'sneha.iyer@vidyora.local', 'admin@vidyora.local',
      'superadmin@vidyora.local'].map((e) => s.as(e)),
  );
  neet = s.q.batchId('NEET 2027 – Batch A');
  classId = (await teacher.post('/classes', { batch_id: neet, title: 'Recorded: Thermodynamics', starts_at: iso(-10 * MIN), duration_min: 60 })).data.id;
});
after(async () => {
  delete process.env.RECORDING_CHUNK_MAX_BYTES;
  delete process.env.RECORDING_UPLOAD_MAX_BYTES;
  await s.close();
});

/** Raw PUT of bytes (the Client helper only sends JSON / FormData). */
async function putChunk(client, id, index, buf) {
  const res = await fetch(`${s.base}/recordings/${id}/chunks/${index}`, {
    method: 'PUT', body: buf, headers: { cookie: client.cookie, origin: s.origin, 'content-type': 'application/octet-stream' },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const rangeGet = (client, id, range) => fetch(`${s.base}/recordings/${id}/stream`, { headers: { cookie: client.cookie, ...(range ? { range } : {}) } });
const storedFiles = () => {
  const dir = path.join(s.dir, 'uploads', 'recordings');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

function form(fields, file) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  if (file) fd.append('file', new Blob([file.data], { type: file.type }), file.name);
  return fd;
}

test('seeded demo recordings: real WebM files + external links', async () => {
  const list = await teacher.get('/recordings?limit=50');
  assert.equal(list.status, 200);
  const withFile = list.data.filter((r) => r.has_file);
  assert.ok(withFile.length >= 2);
  assert.ok(list.data.some((r) => r.source === 'external' && /^https:\/\//.test(r.external_url)));
  assert.ok(list.data.every((r) => !('file_path' in r)));
  const res = await rangeGet(teacher, withFile[0].id);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), SAMPLE);
});

test('start capture: consent required, recordings.record required, one at a time', async () => {
  assert.equal((await teacher.post('/recordings', { class_id: classId, mime: 'video/webm' })).status, 400);
  assert.equal((await teacher.post('/recordings', { class_id: classId, mime: 'video/x-msvideo', consent_confirmed: true })).status, 400);
  assert.equal((await student.post('/recordings', { class_id: classId, mime: 'video/webm', consent_confirmed: true })).status, 403);
  assert.equal((await otherTeacher.post('/recordings', { class_id: classId, mime: 'video/webm', consent_confirmed: true })).status, 403);
  const r = await teacher.post('/recordings', { class_id: classId, mime: 'video/webm;codecs=vp8,opus', consent_confirmed: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  rec = r.data;
  assert.equal(rec.status, 'recording');
  assert.equal(rec.source, 'live_capture');
  assert.equal(rec.mime, 'video/webm');
  assert.equal((await teacher.post('/recordings', { class_id: classId, mime: 'video/webm', consent_confirmed: true })).status, 409);
});

test('chunks: creator only, strictly sequential, size-capped, valid container', async () => {
  const half = Math.floor(SAMPLE.length / 2);
  assert.equal((await putChunk(teacher, rec.id, 1, SAMPLE.subarray(0, half))).status, 409); // out of order
  assert.equal((await putChunk(admin, rec.id, 0, SAMPLE.subarray(0, half))).status, 403); // not the creator
  assert.equal((await putChunk(student, rec.id, 0, SAMPLE.subarray(0, half))).status, 403);
  assert.equal((await putChunk(teacher, rec.id, 0, Buffer.from('not a webm at all'))).status, 400);
  assert.equal((await putChunk(teacher, rec.id, 0, Buffer.alloc(0))).status, 400);
  process.env.RECORDING_CHUNK_MAX_BYTES = '1024';
  try {
    const big = await putChunk(teacher, rec.id, 0, SAMPLE.subarray(0, 4096));
    assert.equal(big.status, 400);
    assert.match(big.body.error.message, /too large/);
  } finally {
    delete process.env.RECORDING_CHUNK_MAX_BYTES;
  }
  const c0 = await putChunk(teacher, rec.id, 0, SAMPLE.subarray(0, half));
  assert.equal(c0.status, 200, JSON.stringify(c0.body));
  assert.equal(c0.body.data.next_index, 1);
  // Retried chunk 0 (lost response) with identical bytes is idempotent; other bytes under an old index → 409.
  const replay = await putChunk(teacher, rec.id, 0, SAMPLE.subarray(0, half));
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.duplicate, true);
  assert.equal(replay.body.data.next_index, 1);
  assert.equal((await putChunk(teacher, rec.id, 0, SAMPLE.subarray(1, half + 1))).status, 409);
  assert.equal((await putChunk(teacher, rec.id, 1, SAMPLE.subarray(half))).status, 200);
  assert.equal((await rangeGet(teacher, rec.id)).status, 409); // not ready yet
});

test('complete → ready, class recording_url set, enrolled students notified', async () => {
  assert.equal((await admin.post(`/recordings/${rec.id}/complete`, { duration_sec: 4 })).status, 403);
  const done = await teacher.post(`/recordings/${rec.id}/complete`, { duration_sec: 4 });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.data.status, 'ready');
  assert.equal(done.data.size_bytes, SAMPLE.length);
  assert.equal(done.data.stream_url, `/api/v1/recordings/${rec.id}/stream`);
  assert.equal(s.q.one('SELECT recording_url FROM live_classes WHERE id = ?', classId).recording_url, `/portal/recording.html?id=${rec.id}`);
  const notes = (await student.get('/notifications?unread=1&limit=100')).data;
  assert.ok(notes.some((n) => n.type === 'recording_ready' && n.link === `/portal/recording.html?id=${rec.id}`));
  assert.equal((await putChunk(teacher, rec.id, 2, SAMPLE.subarray(0, 10))).status, 409);
  assert.equal((await teacher.post(`/recordings/${rec.id}/complete`, {})).status, 200); // idempotent retry
});

test('Range streaming: 206 with the exact bytes, safe headers, one view per user per day', async () => {
  const res = await rangeGet(student, rec.id, 'bytes=100-299');
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 100-299/${SAMPLE.length}`);
  assert.equal(res.headers.get('content-type'), 'video/webm');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('content-security-policy'), 'sandbox');
  assert.match(res.headers.get('content-disposition'), /^inline/);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), SAMPLE.subarray(100, 300));
  const tail = await rangeGet(student, rec.id, 'bytes=-50');
  assert.equal(tail.status, 206);
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), SAMPLE.subarray(SAMPLE.length - 50));
  const full = await rangeGet(student, rec.id);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal((await full.arrayBuffer()).byteLength, SAMPLE.length);
  assert.equal((await rangeGet(student, rec.id, `bytes=${SAMPLE.length + 10}-`)).status, 416);
  assert.equal(s.q.one('SELECT COUNT(*) AS n FROM recording_views WHERE recording_id = ? AND user_id = ?', rec.id, s.q.userId('student@vidyora.local')).n, 1);
  assert.ok(s.q.one("SELECT 1 AS x FROM audit_logs WHERE action = 'recording.view' AND entity_id = ?", rec.id));
  const views = await teacher.get(`/recordings/${rec.id}/views`);
  assert.equal(views.data[0].name, 'Rohan Gupta');
});

test('access: enrolled student and staff in scope only', async () => {
  assert.equal((await rangeGet(admin, rec.id, 'bytes=0-9')).status, 206);
  assert.equal((await rangeGet(outsider, rec.id, 'bytes=0-9')).status, 403);
  assert.equal((await rangeGet(otherTeacher, rec.id, 'bytes=0-9')).status, 403);
  assert.equal((await outsider.get(`/recordings/${rec.id}`)).status, 403);
  assert.equal((await otherTeacher.get(`/recordings/${rec.id}`)).status, 403);
  const asStudent = await student.get(`/recordings/${rec.id}`);
  assert.equal(asStudent.status, 200);
  assert.ok(!('youtube_error' in asStudent.data) && !('consent_confirmed' in asStudent.data));
  assert.ok(!(await otherTeacher.get('/recordings?limit=100')).data.some((r) => r.id === rec.id));
  assert.ok((await student.get('/student/recordings')).data.some((r) => r.id === rec.id));
  assert.ok(!(await outsider.get('/student/recordings')).data.some((r) => r.id === rec.id));
  assert.equal((await student.get('/recordings')).status, 403);

  // staff-only visibility hides it from students
  assert.equal((await teacher.patch(`/recordings/${rec.id}`, { visibility: 'staff' })).status, 200);
  assert.equal((await rangeGet(student, rec.id, 'bytes=0-9')).status, 403);
  assert.ok(!(await student.get('/student/recordings')).data.some((r) => r.id === rec.id));
  // only recordings.publish may make it public
  assert.equal((await teacher.patch(`/recordings/${rec.id}`, { visibility: 'public' })).status, 403);
  assert.equal((await admin.patch(`/recordings/${rec.id}`, { visibility: 'enrolled' })).status, 200);
  assert.equal((await otherTeacher.patch(`/recordings/${rec.id}`, { title: 'Hijack' })).status, 403);
});

test('upload: streamed to disk, type/magic/size checks, quota', async () => {
  const before = storedFiles().length;
  const ok = await teacher.post('/recordings/upload', form({ batch_id: neet, title: 'Uploaded revision lecture', duration_sec: 4 },
    { data: SAMPLE, type: 'video/webm', name: 'revision.webm' }));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.data.source, 'upload');
  assert.equal(ok.data.status, 'ready');
  assert.equal(ok.data.size_bytes, SAMPLE.length);
  assert.equal(storedFiles().length, before + 1);

  const bad = [
    [{ data: SAMPLE, type: 'video/x-msvideo', name: 'x.avi' }, /not allowed/],
    [{ data: Buffer.from('hello'), type: 'text/plain', name: 'x.txt' }, /not allowed/],
    [{ data: SAMPLE, type: 'video/mp4', name: 'x.webm' }, /does not match/],
    [{ data: Buffer.from('definitely not a video file....'), type: 'video/webm', name: 'fake.webm' }, /content does not match/],
  ];
  for (const [file, re] of bad) {
    const r = await teacher.post('/recordings/upload', form({ batch_id: neet, title: 'Bad upload' }, file));
    assert.equal(r.status, 400, file.name);
    assert.match(r.body.error.message, re);
  }
  process.env.RECORDING_UPLOAD_MAX_BYTES = String(10 * 1024);
  try {
    const big = await teacher.post('/recordings/upload', form({ batch_id: neet, title: 'Too big' }, { data: SAMPLE, type: 'video/webm', name: 'big.webm' }));
    assert.equal(big.status, 400);
    assert.match(big.body.error.message, /too large/i);
  } finally {
    delete process.env.RECORDING_UPLOAD_MAX_BYTES;
  }
  assert.equal(storedFiles().length, before + 1, 'rejected uploads leave no files');
  assert.equal((await student.post('/recordings/upload', form({ batch_id: neet, title: 'x' }, { data: SAMPLE, type: 'video/webm', name: 'a.webm' }))).status, 403);
  assert.equal((await otherTeacher.post('/recordings/upload', form({ batch_id: neet, title: 'Not my batch' }, { data: SAMPLE, type: 'video/webm', name: 'a.webm' }))).status, 403);

  // quota: 1 GB minimum setting, so simulate a full disk by inflating a row's size
  s.q.run('UPDATE recordings SET size_bytes = ? WHERE id = ?', 2 * 1024 ** 3, ok.data.id);
  await superAdmin.put('/settings/media', { recording_quota_gb: 1 });
  const full = await teacher.post('/recordings/upload', form({ batch_id: neet, title: 'Over quota' }, { data: SAMPLE, type: 'video/webm', name: 'q.webm' }));
  assert.equal(full.status, 409);
  const st = await teacher.get('/recordings/storage');
  assert.equal(st.data.quota_bytes, 1024 ** 3);
  assert.ok(st.data.bytes > st.data.quota_bytes);
  s.q.run('UPDATE recordings SET size_bytes = ? WHERE id = ?', SAMPLE.length, ok.data.id);
  await superAdmin.put('/settings/media', { recording_quota_gb: 50 });
  assert.equal(storedFiles().length, before + 1);
});

test('external links: https only; YouTube links recognised', async () => {
  assert.equal((await teacher.post('/recordings/external', { batch_id: neet, title: 'Drive link', url: 'http://drive.example.com/x' })).status, 400);
  assert.equal((await teacher.post('/recordings/external', { batch_id: neet, title: 'JS link', url: 'javascript:alert(1)' })).status, 400);
  const r = await teacher.post('/recordings/external', { batch_id: neet, title: 'Drive link', url: 'https://drive.google.com/file/d/abc/view' });
  assert.equal(r.status, 201);
  assert.equal(r.data.has_file, false);
  assert.equal(r.data.stream_url, null);
  assert.equal((await rangeGet(student, r.data.id)).status, 409);
  const yt = await teacher.post('/recordings/external', { batch_id: neet, title: 'YT link', url: 'https://youtu.be/dQw4w9WgXcQ' });
  assert.equal(yt.data.youtube_video_id, 'dQw4w9WgXcQ');
  const p = await teacher.patch(`/recordings/${r.data.id}`, { youtube_url: 'https://www.youtube.com/watch?v=abcdefghijk' });
  assert.equal(p.data.youtube_video_id, 'abcdefghijk');
  assert.equal((await teacher.patch(`/recordings/${r.data.id}`, { youtube_url: 'https://vimeo.com/1' })).status, 400);
});

test('abort and delete remove files; stale captures fail; retention deletes expired', async () => {
  const { runRecordingMaintenance } = await import('../src/modules/recordings/recordings.scheduler.js');
  const c2 = (await teacher.post('/classes', { batch_id: neet, title: 'Another', starts_at: iso(-5 * MIN) })).data.id;
  const a = (await teacher.post('/recordings', { class_id: c2, mime: 'video/webm', consent_confirmed: true })).data;
  await putChunk(teacher, a.id, 0, SAMPLE.subarray(0, 1000));
  const n = storedFiles().length;
  assert.equal((await teacher.post(`/recordings/${a.id}/abort`)).data.status, 'failed');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(storedFiles().length, n - 1);

  const stale = (await teacher.post('/recordings', { class_id: c2, mime: 'video/webm', consent_confirmed: true })).data;
  s.q.run('UPDATE recordings SET last_chunk_at = ? WHERE id = ?', iso(-3 * 60 * MIN), stale.id);
  const expiring = (await teacher.post('/recordings/upload', form({ batch_id: neet, title: 'Old lecture' }, { data: SAMPLE, type: 'video/webm', name: 'old.webm' }))).data;
  assert.equal((await teacher.patch(`/recordings/${expiring.id}`, { retention_until: iso(-DAY) })).status, 200);
  const out = runRecordingMaintenance();
  assert.ok(out.failed.includes(stale.id));
  assert.ok(out.expired.some((x) => x.id === expiring.id));
  assert.equal(s.q.one('SELECT status FROM recordings WHERE id = ?', stale.id).status, 'failed');
  assert.ok(s.q.one('SELECT deleted_at FROM recordings WHERE id = ?', expiring.id).deleted_at);
  assert.equal((await teacher.get(`/recordings/${expiring.id}`)).status, 404);
  assert.ok(s.q.one("SELECT 1 AS x FROM audit_logs WHERE action = 'recording.retention_delete' AND entity_id = ?", expiring.id));

  const del = await teacher.del(`/recordings/${rec.id}`);
  assert.equal(del.status, 200);
  assert.equal((await rangeGet(student, rec.id)).status, 404);
  assert.equal(s.q.one('SELECT recording_url FROM live_classes WHERE id = ?', classId).recording_url, null);
  assert.ok(s.q.one("SELECT 1 AS x FROM audit_logs WHERE action = 'recording.delete' AND entity_id = ?", rec.id));
  await new Promise((r) => setTimeout(r, 50));
  const remaining = s.q.all('SELECT file_path FROM recordings WHERE file_path IS NOT NULL').map((r) => path.basename(r.file_path)).sort();
  assert.deepEqual(storedFiles().sort(), remaining, 'disk matches the DB (no orphans)');
});
