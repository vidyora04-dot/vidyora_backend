// §32 QA — learning & media: regressions for bugs found in the QA pass + load/robustness checks
// (recording chunk retries / torn writes, uploads, Range, test close, live room lock/backpressure/upgrade storms, SQLITE_BUSY).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startServer, iso, MIN } from './helpers.js';

const SAMPLE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'fixtures', 'sample-lesson.webm'));

let s;
let teacher; let student; let admin; let aditya; let ishita; let diya;
let neet; let neetCourse;
before(async () => {
  s = await startServer();
  [teacher, student, admin, aditya, ishita, diya] = await Promise.all(
    ['teacher@vidyora.local', 'student@vidyora.local', 'admin@vidyora.local', 'aditya.singh@example.in', 'ishita.banerjee@example.in',
      'diya.kapoor@example.in'].map((e) => s.as(e)),
  );
  neet = s.q.batchId('NEET 2027 – Batch A');
  neetCourse = s.q.courseId('neet-complete');
});
after(async () => { await s.close(); });

const putChunk = (client, id, index, buf, contentType = 'application/octet-stream') => fetch(`${s.base}/recordings/${id}/chunks/${index}`, {
  method: 'PUT', body: buf, headers: { cookie: client.cookie, origin: s.origin, 'content-type': contentType }, signal: AbortSignal.timeout(5000),
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const recFile = (id) => path.join(s.dir, 'uploads', s.q.one('SELECT file_path FROM recordings WHERE id = ?', id).file_path);

async function newCapture(title) {
  const classId = (await teacher.post('/classes', { batch_id: neet, title, starts_at: iso(-5 * MIN), duration_min: 60 })).data.id;
  const r = await teacher.post('/recordings', { class_id: classId, mime: 'video/webm', consent_confirmed: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
}

// ---------------------------------------------------------------- recordings
test('chunk sent as JSON is refused with 400 instead of hanging the request', async () => {
  const rec = await newCapture('QA json chunk');
  const r = await putChunk(teacher, rec.id, 0, JSON.stringify({ a: 1 }), 'application/json');
  assert.equal(r.status, 400);
  assert.match(r.body.error.message, /octet-stream/);
  assert.equal((await teacher.post(`/recordings/${rec.id}/abort`)).status, 200);
});

test('concurrent retries of the same chunk append it exactly once; a torn write is repaired; complete is idempotent', async () => {
  const rec = await newCapture('QA retry storm');
  const parts = [SAMPLE.subarray(0, 4000), SAMPLE.subarray(4000, 9000), SAMPLE.subarray(9000)];
  assert.equal((await putChunk(teacher, rec.id, 0, parts[0])).status, 200);
  // 8 identical concurrent uploads of chunk 1 (client retries after timeouts)
  const storm = await Promise.all(Array.from({ length: 8 }, () => putChunk(teacher, rec.id, 1, parts[1])));
  assert.ok(storm.every((x) => x.status === 200), JSON.stringify(storm.map((x) => x.status)));
  assert.equal(storm.filter((x) => !x.body.data.duplicate).length, 1);
  assert.equal(s.q.one('SELECT chunk_count FROM recordings WHERE id = ?', rec.id).chunk_count, 2);
  assert.equal(fs.statSync(recFile(rec.id)).size, 9000);
  // a crash in the middle of a write leaves extra bytes on disk that the DB never committed
  fs.appendFileSync(recFile(rec.id), Buffer.from('garbage from an interrupted write'));
  assert.equal((await putChunk(teacher, rec.id, 2, parts[2])).status, 200);
  const done = await teacher.post(`/recordings/${rec.id}/complete`, { duration_sec: 4 });
  assert.equal(done.status, 200);
  assert.equal(done.data.size_bytes, SAMPLE.length);
  assert.ok(fs.readFileSync(recFile(rec.id)).equals(SAMPLE), 'file is byte-identical to the source');
  const again = await teacher.post(`/recordings/${rec.id}/complete`, {});
  assert.equal(again.status, 200);
  assert.equal(again.data.status, 'ready');
});

test('a chunk upload aborted mid-body commits nothing and the next attempt succeeds', async () => {
  const rec = await newCapture('QA aborted body');
  assert.equal((await putChunk(teacher, rec.id, 0, SAMPLE.subarray(0, 3000))).status, 200);
  const { port } = new URL(s.origin);
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: `/api/v1/recordings/${rec.id}/chunks/1`,
      headers: { cookie: teacher.cookie, origin: s.origin, 'content-type': 'application/octet-stream', 'content-length': '100000' } });
    req.on('error', () => resolve());
    req.write(SAMPLE.subarray(3000, 3500));
    setTimeout(() => { req.destroy(); resolve(); }, 100);
  });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.q.one('SELECT chunk_count, size_bytes FROM recordings WHERE id = ?', rec.id).chunk_count, 1);
  assert.equal((await putChunk(teacher, rec.id, 1, SAMPLE.subarray(3000))).status, 200);
  assert.equal((await teacher.post(`/recordings/${rec.id}/complete`, {})).status, 200);
  assert.ok(fs.readFileSync(recFile(rec.id)).equals(SAMPLE));
});

test('recording upload over the storage quota is refused before the body is stored', async () => {
  const { port } = new URL(s.origin);
  const before = fs.readdirSync(path.join(s.dir, 'uploads', 'recordings')).length;
  const res = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/v1/recordings/upload',
      headers: { cookie: teacher.cookie, origin: s.origin, 'content-type': 'multipart/form-data; boundary=x', 'content-length': String(60 * 1024 ** 3) } });
    req.on('response', (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => { resolve({ status: r.statusCode, body: b }); req.destroy(); }); });
    req.on('error', reject);
    req.write('--x\r\n');
  });
  assert.equal(res.status, 409);
  assert.match(res.body, /quota/);
  assert.equal(fs.readdirSync(path.join(s.dir, 'uploads', 'recordings')).length, before);
});

test('upload keeps UTF-8 file names and strips path components; Range edge cases', async () => {
  const fd = new FormData();
  fd.append('batch_id', String(neet));
  fd.append('title', 'QA Hindi file name');
  fd.append('file', new Blob([SAMPLE], { type: 'video/webm' }), 'पाठ १ - गति.webm');
  const up = await teacher.post('/recordings/upload', fd);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.data.file_name, 'पाठ १ - गति.webm');

  const fd2 = new FormData();
  fd2.append('batch_id', String(neet));
  fd2.append('title', 'QA traversal name');
  fd2.append('file', new Blob([SAMPLE], { type: 'video/webm' }), '..\\..\\evil.webm');
  const up2 = await teacher.post('/recordings/upload', fd2);
  assert.equal(up2.status, 201);
  assert.equal(up2.data.file_name, 'evil.webm');

  const get = (range) => fetch(`${s.base}/recordings/${up.data.id}/stream`, { headers: { cookie: student.cookie, ...(range ? { range } : {}) } });
  const tail = await get('bytes=-10');
  assert.equal(tail.status, 206);
  assert.ok(Buffer.from(await tail.arrayBuffer()).equals(SAMPLE.subarray(SAMPLE.length - 10)));
  const junk = await get('bytes=abc');
  assert.equal(junk.status, 200, 'an unparseable Range is ignored');
  await junk.arrayBuffer();
  const out = await get(`bytes=${SAMPLE.length + 10}-`);
  assert.equal(out.status, 416);
  assert.equal(out.headers.get('content-range'), `bytes */${SAMPLE.length}`);
  assert.equal((await out.json()).success, false);
  const disp = (await get()).headers.get('content-disposition');
  assert.match(disp, /^inline; filename="[^"]*"; filename\*=UTF-8''/);
});

// ---------------------------------------------------------------- uploads (doubt images)
test('doubt image: SVG/HTML refused, disguised content refused, zero-byte refused', async () => {
  const ask = (name, type, data) => {
    const fd = new FormData();
    fd.append('course_id', String(neetCourse));
    fd.append('question', 'What does this diagram show?');
    fd.append('image', new Blob([data], { type }), name);
    return student.post('/student/doubts', fd);
  };
  assert.equal((await ask('x.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).status, 400);
  assert.equal((await ask('x.html', 'text/html', '<html><script>alert(1)</script></html>')).status, 400);
  assert.equal((await ask('x.png', 'image/png', '<html><script>alert(1)</script></html>')).status, 400);
  assert.equal((await ask('x.png', 'image/png', Buffer.alloc(0))).status, 400);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8ffff3f0005fe02fea7d6a4a10000000049454e44ae426082', 'hex');
  const ok = await ask('डायग्राम.png', 'image/png', png);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.data.attachment_name, 'डायग्राम.png');
});

// ---------------------------------------------------------------- tests
test('closing a test auto-submits running attempts with their saved answers; saves are idempotent', async () => {
  const t = (await teacher.post('/tests', { course_id: neetCourse, batch_id: neet, title: 'QA close-while-running', duration_min: 30, answers_visibility: 'after_close' })).data;
  const q1 = (await teacher.post(`/tests/${t.id}/questions`, { question: 'Two plus two?', options: ['3', '4'], correct_index: 1 })).data;
  const q2 = (await teacher.post(`/tests/${t.id}/questions`, { question: 'Three plus three?', options: ['6', '7'], correct_index: 0 })).data;
  assert.equal((await teacher.post(`/tests/${t.id}/publish`)).status, 200);
  assert.equal((await student.post(`/student/tests/${t.id}/start`)).status, 200);
  // repeated + concurrent autosaves merge to the same state
  const saves = await Promise.all([
    student.put(`/student/tests/${t.id}/answers`, { answers: { [q1.id]: 1 } }),
    student.put(`/student/tests/${t.id}/answers`, { answers: { [q2.id]: 1 } }),
    student.put(`/student/tests/${t.id}/answers`, { answers: { [q1.id]: 1 } }),
  ]);
  assert.ok(saves.every((x) => x.status === 200));
  assert.deepEqual(JSON.parse(s.q.one('SELECT answers FROM test_attempts WHERE test_id = ?', t.id).answers), { [q1.id]: 1, [q2.id]: 1 });

  assert.equal((await teacher.post(`/tests/${t.id}/close`)).status, 200);
  const a = s.q.one('SELECT status, score, correct, wrong FROM test_attempts WHERE test_id = ?', t.id);
  assert.equal(a.status, 'submitted');
  assert.equal(a.correct, 1);
  assert.equal(a.wrong, 1);
  assert.equal((await student.put(`/student/tests/${t.id}/answers`, { answers: { [q2.id]: 0 } })).status, 409, 'no answering after answers are revealed');
  const res = await student.get(`/student/tests/${t.id}/result`);
  assert.equal(res.status, 200);
  assert.equal(res.data.test.answers_visible, true);
});

// ---------------------------------------------------------------- live
function connect(client, cid, { origin = s.origin } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${s.origin.replace(/^http/, 'ws')}/api/v1/live/ws?class_id=${cid}`, { headers: { origin, ...(client?.cookie ? { cookie: client.cookie } : {}) } });
    const p = { ws, msgs: [], closed: new Promise((r) => ws.on('close', (code) => r(code))) };
    p.next = (type, pred = () => true, timeout = 4000) => new Promise((res, rej) => {
      const hit = () => p.msgs.find((m) => m.type === type && pred(m));
      if (hit()) return res(hit());
      const t = setTimeout(() => rej(new Error(`timeout waiting for ${type}: ${JSON.stringify(p.msgs.map((m) => m.type))}`)), timeout);
      ws.on('message', function on() { const m = hit(); if (m) { clearTimeout(t); ws.off('message', on); res(m); } });
      return undefined;
    });
    ws.on('message', (d) => { try { p.msgs.push(JSON.parse(d.toString())); } catch { /* ignore */ } });
    ws.on('unexpected-response', (req, res) => { resolve({ rejected: res.statusCode }); res.resume(); });
    ws.on('open', () => resolve(p));
    ws.on('error', () => {});
  });
}
const send = (p, m) => p.ws.send(typeof m === 'string' ? m : JSON.stringify(m));

test('locked room: an admitted student can reconnect (second window), new students are still refused', async () => {
  const cid = (await teacher.post('/classes', { batch_id: neet, title: 'QA lock', starts_at: iso(2 * MIN), duration_min: 60 })).data.id;
  const host = await connect(teacher, cid);
  await host.next('welcome');
  const rohan = await connect(student, cid);
  await rohan.next('welcome');
  send(host, { type: 'lock', locked: true });
  await rohan.next('room_state', (m) => m.room_state.locked);
  const rohan2 = await connect(student, cid);
  const w = await rohan2.next('welcome');
  assert.equal(w.room_state.locked, true);
  assert.equal(await rohan.closed, 4001);
  const newcomer = await connect(ishita, cid);
  assert.equal((await newcomer.next('error')).code, 'ROOM_LOCKED');
  assert.equal(await newcomer.closed, 4423);
  // capacity counts the reconnecting user once
  s.q.run('UPDATE batches SET max_students = 1 WHERE id = ?', neet);
  try {
    const rohan3 = await connect(student, cid);
    await rohan3.next('welcome');
    assert.equal(await rohan2.closed, 4001);
    rohan3.ws.close();
  } finally {
    s.q.run('UPDATE batches SET max_students = 6 WHERE id = ?', neet);
  }
  host.ws.close();
});

test('upgrade storm: clients resetting mid-handshake, junk frames and caps never crash the server', async () => {
  const cid = (await teacher.post('/classes', { batch_id: neet, title: 'QA storm', starts_at: iso(2 * MIN), duration_min: 60 })).data.id;
  const { port } = new URL(s.origin);
  await Promise.all(Array.from({ length: 40 }, (_, i) => new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET /api/v1/live/ws?class_id=${cid} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${s.origin}\r\nCookie: ${student.cookie}\r\n`
        + 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
      if (i % 2) sock.resetAndDestroy(); else sock.destroy();
      resolve();
    });
    sock.on('error', () => resolve());
  })));
  await new Promise((r) => setTimeout(r, 200));

  const p = await connect(aditya, cid);
  await p.next('welcome');
  for (const junk of ['{not json', 'null', '[]', '{"type":42}', JSON.stringify({ type: 'signal', to: 'x' }), JSON.stringify({ type: 'wb' }),
    JSON.stringify({ type: 'kick', user_id: 1 }), JSON.stringify({ type: '__proto__' })]) send(p, junk);
  p.ws.send(Buffer.from([1, 2, 3]), { binary: true });
  await p.next('error', (m) => m.code === 'FORBIDDEN');
  assert.equal((await fetch(`${s.base}/health`)).status, 200);

  process.env.LIVE_MAX_SOCKETS = '1';
  try {
    const refused = await connect(diya, cid);
    assert.equal(refused.rejected, 503);
  } finally {
    delete process.env.LIVE_MAX_SOCKETS;
  }
  p.ws.close();
  await p.closed;
});

test('backpressure: a stalled consumer is dropped instead of buffering without bound', async () => {
  const cid = (await teacher.post('/classes', { batch_id: neet, title: 'QA slow consumer', starts_at: iso(2 * MIN), duration_min: 60 })).data.id;
  const host = await connect(teacher, cid);
  await host.next('welcome');
  const slow = await connect(ishita, cid);
  await slow.next('welcome');
  slow.ws._socket.pause(); // stop reading: the server's send buffer for this socket fills up
  process.env.LIVE_MAX_BUFFERED_BYTES = String(256 * 1024);
  try {
    const big = 'x'.repeat(48 * 1024);
    for (let i = 0; i < 180; i += 1) send(host, { type: 'wb', op: { kind: 'stroke', d: big, i } });
    const left = await host.next('peer_left', (m) => m.user_id === s.q.userId('ishita.banerjee@example.in'), 8000);
    assert.equal(left.type, 'peer_left');
  } finally {
    delete process.env.LIVE_MAX_BUFFERED_BYTES;
  }
  const part = await teacher.get(`/classes/${cid}/participation`);
  assert.ok(!part.data.room.peers.some((x) => x.user_id === s.q.userId('ishita.banerjee@example.in')));
  slow.ws.terminate();
  host.ws.close();
});

test('stress: many concurrent joins/replacements/floods leave a consistent room and closed participation rows', async () => {
  const cid = (await teacher.post('/classes', { batch_id: neet, title: 'QA stress', starts_at: iso(2 * MIN), duration_min: 60 })).data.id;
  const clients = [teacher, admin, student, aditya, ishita, diya];
  const sockets = [];
  await Promise.all(clients.flatMap((c) => Array.from({ length: 6 }, async () => {
    const p = await connect(c, cid);
    if (p.ws) {
      sockets.push(p);
      for (let i = 0; i < 30; i += 1) send(p, i % 3 ? { type: 'ping' } : { type: 'hand', raised: !!(i % 2) });
    }
  })));
  await new Promise((r) => setTimeout(r, 300));
  const snap = (await teacher.get(`/classes/${cid}/participation`)).data.room;
  const ids = snap.peers.map((x) => x.user_id);
  assert.equal(new Set(ids).size, ids.length, 'one peer per user');
  assert.equal(ids.length, clients.length);
  for (const p of sockets) p.ws.close();
  await Promise.all(sockets.map((p) => p.closed));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await teacher.get(`/classes/${cid}/participation`)).data.room, null, 'empty room is released');
  assert.equal(s.q.one('SELECT COUNT(*) AS n FROM class_participation WHERE class_id = ? AND left_at IS NULL', cid).n, 0);
  assert.equal((await fetch(`${s.base}/health`)).status, 200);
});

// ---------------------------------------------------------------- platform
test('SQLITE_BUSY (database locked by another process) → 503 SERVICE_UNAVAILABLE + Retry-After, not 500', async () => {
  const other = new DatabaseSync(s.q.one('PRAGMA database_list').file);
  s.db.exec('PRAGMA busy_timeout = 50');
  other.exec('BEGIN IMMEDIATE');
  try {
    const r = await student.post('/notifications/read-all');
    assert.equal(r.status, 503);
    assert.equal(r.error.code, 'SERVICE_UNAVAILABLE');
    assert.equal(r.headers.get('retry-after'), '2');
  } finally {
    other.exec('ROLLBACK');
    other.close();
    s.db.exec('PRAGMA busy_timeout = 5000');
  }
  assert.equal((await student.post('/notifications/read-all')).status, 200);
});

test('live: revoked sessions (logout-all / token_version bump, suspension) and unenrolled students are dropped on the sweep', async () => {
  const { sweepRooms } = await import('../src/modules/live/live.ws.js');
  const cid = (await teacher.post('/classes', { batch_id: neet, title: 'QA revocation', starts_at: iso(2 * MIN), duration_min: 60 })).data.id;
  const adi = await s.as('aditya.singh@example.in');
  const ish = await s.as('ishita.banerjee@example.in');
  const host = await connect(teacher, cid);
  await host.next('welcome');
  const pa = await connect(adi, cid);
  await pa.next('welcome');
  const pi = await connect(ish, cid);
  await pi.next('welcome');
  const pr = await connect(student, cid);
  await pr.next('welcome');

  sweepRooms(); // nothing changed → nobody dropped
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await teacher.get(`/classes/${cid}/participation`)).data.room.peers.length, 4);

  // logout ends every session of the user (token_version bump)
  const other = await s.as('aditya.singh@example.in');
  assert.equal((await other.post('/auth/logout')).status, 200);
  // suspension by an admin
  const ishId = s.q.userId('ishita.banerjee@example.in');
  assert.equal((await admin.patch(`/users/${ishId}`, { status: 'suspended' })).status, 200);
  // enrolment ended directly (e.g. removed from the batch)
  const rohanId = s.q.userId('student@vidyora.local');
  s.q.run("UPDATE enrollments SET status = 'removed' WHERE student_id = ? AND batch_id = ?", rohanId, neet);
  try {
    sweepRooms();
    assert.equal((await pa.next('error', (m) => m.code === 'SESSION_ENDED')).fatal, true);
    assert.equal(await pa.closed, 4001);
    assert.equal(await pi.closed, 4001);
    assert.equal((await pr.next('error', (m) => m.code === 'FORBIDDEN')).fatal, true);
    assert.equal(await pr.closed, 4403);
    await host.next('peer_left', (m) => m.user_id === ishId);
    const left = (await teacher.get(`/classes/${cid}/participation`)).data.room.peers.map((p) => p.role);
    assert.deepEqual(left, ['host'], 'the host stays');
  } finally {
    s.q.run("UPDATE enrollments SET status = 'active' WHERE student_id = ? AND batch_id = ?", rohanId, neet);
    await admin.patch(`/users/${ishId}`, { status: 'active' });
    host.ws.close();
  }
});
