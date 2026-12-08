// VIDYORA Live (§22): WebSocket signaling — admission rules, relay scoping, chat, host-only actions, class status.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer, iso, MIN, DAY } from './helpers.js';

let s;
let teacher; let student; let aditya; let ishita; let outsider; let otherTeacher; let admin;
let neet; let pcb; let classId; let futureClassId; let pcbClassId;
before(async () => {
  s = await startServer();
  [teacher, student, aditya, ishita, outsider, otherTeacher, admin] = await Promise.all(
    ['teacher@vidyora.local', 'student@vidyora.local', 'aditya.singh@example.in', 'ishita.banerjee@example.in', 'ananya.reddy@example.in',
      'sneha.iyer@vidyora.local', 'admin@vidyora.local'].map((e) => s.as(e)),
  );
  neet = s.q.batchId('NEET 2027 – Batch A');
  pcb = s.q.batchId('Class 11 PCB – Evening');
  classId = (await teacher.post('/classes', { batch_id: neet, title: 'Live: Kinematics', starts_at: iso(5 * MIN), duration_min: 60 })).data.id;
  futureClassId = (await teacher.post('/classes', { batch_id: neet, title: 'Live: Later', starts_at: iso(2 * DAY), duration_min: 60 })).data.id;
  pcbClassId = (await teacher.post('/classes', { batch_id: pcb, title: 'Live: PCB room', starts_at: iso(3 * MIN), duration_min: 60 })).data.id;
});
after(async () => { await s.close(); });

/** Connect a client; resolves to a Peer (open), or {rejected: httpStatus}. */
function connect(client, cid, { origin = s.origin, cookie } = {}) {
  return new Promise((resolve) => {
    const headers = { origin };
    const ck = cookie !== undefined ? cookie : client?.cookie;
    if (ck) headers.cookie = ck;
    const ws = new WebSocket(`${s.origin.replace(/^http/, 'ws')}/api/v1/live/ws?class_id=${cid}`, { headers });
    const peer = new Peer(ws);
    ws.on('unexpected-response', (req, res) => { resolve({ rejected: res.statusCode }); res.resume(); });
    ws.on('open', () => resolve(peer));
    ws.on('error', () => {});
  });
}

class Peer {
  constructor(ws) {
    this.ws = ws;
    this.msgs = [];
    this.waiters = [];
    this.closed = new Promise((res) => ws.on('close', (code, reason) => res({ code, reason: reason.toString() })));
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      this.msgs.push(m);
      for (const w of [...this.waiters]) if (w.pred(m)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(m); }
    });
  }

  next(type, pred = () => true, timeout = 3000) {
    const found = this.msgs.find((m) => m.type === type && pred(m) && !m.__seen);
    if (found) { found.__seen = true; return Promise.resolve(found); }
    return new Promise((resolve, reject) => {
      const w = { pred: (m) => m.type === type && pred(m), resolve: (m) => { m.__seen = true; clearTimeout(t); resolve(m); } };
      const t = setTimeout(() => { this.waiters.splice(this.waiters.indexOf(w), 1); reject(new Error(`timeout waiting for ${type}; got ${JSON.stringify(this.msgs.map((x) => x.type))}`)); }, timeout);
      this.waiters.push(w);
    });
  }

  send(m) { this.ws.send(typeof m === 'string' ? m : JSON.stringify(m)); }

  close() { this.ws.close(); return this.closed; }
}

const uid = (email) => s.q.userId(email);

test('upgrade is refused for a foreign Origin, no cookie, or a suspended account', async () => {
  assert.deepEqual(await connect(teacher, classId, { origin: 'http://evil.example' }), { rejected: 403 });
  assert.deepEqual(await connect(teacher, classId, { origin: '' }), { rejected: 403 });
  assert.deepEqual(await connect(null, classId, { cookie: '' }), { rejected: 401 });
  assert.deepEqual(await connect(null, classId, { cookie: 'vid_token=garbage' }), { rejected: 401 });

  const temp = await s.as('diya.kapoor@example.in');
  s.q.run("UPDATE users SET status = 'suspended' WHERE email = 'diya.kapoor@example.in'");
  try {
    assert.deepEqual(await connect(temp, classId), { rejected: 401 });
  } finally {
    s.q.run("UPDATE users SET status = 'active' WHERE email = 'diya.kapoor@example.in'");
  }
});

test('room admission: not enrolled, other batch teacher, outside the window', async () => {
  for (const c of [outsider, otherTeacher]) {
    const p = await connect(c, classId);
    const err = await p.next('error');
    assert.equal(err.code, 'FORBIDDEN');
    assert.equal((await p.closed).code, 4403);
  }
  const early = await connect(student, futureClassId);
  assert.equal((await early.next('error')).code, 'CONFLICT');
  assert.equal((await early.closed).code, 4409);
  // the host may open the room early
  const host = await connect(teacher, futureClassId);
  assert.equal((await host.next('welcome')).self.role, 'host');
  await host.close();
  const missing = await connect(teacher, 999999);
  assert.equal((await missing.closed).code, 4404);
});

let host; let rohan; let adi;
test('welcome + peer lists expose only {user_id, name, role}; attendance and participation recorded', async () => {
  host = await connect(teacher, classId);
  const w = await host.next('welcome');
  assert.deepEqual(w.self, { user_id: uid('teacher@vidyora.local'), name: 'Dr. Anil Verma', role: 'host' });
  assert.equal(w.room_state.status, 'scheduled');
  assert.ok(Array.isArray(w.ice_servers));

  rohan = await connect(student, classId);
  const w2 = await rohan.next('welcome');
  assert.equal(w2.self.role, 'student');
  assert.equal(w2.peers.length, 1);
  assert.deepEqual(Object.keys(w2.peers[0]).sort(), ['hand', 'media', 'name', 'role', 'user_id']);
  assert.equal(w2.room_state.host_present, true);
  const joined = await host.next('peer_joined');
  assert.equal(joined.peer.user_id, uid('student@vidyora.local'));
  const raw = JSON.stringify([w, w2, joined]);
  assert.ok(!/@|email|phone/i.test(raw), 'no emails / phones in live payloads');

  adi = await connect(aditya, classId);
  await adi.next('welcome');
  await host.next('peer_joined', (m) => m.peer.user_id === uid('aditya.singh@example.in'));

  const att = s.q.one('SELECT status, joined_at FROM class_attendance WHERE class_id = ? AND student_id = ?', classId, uid('student@vidyora.local'));
  assert.equal(att.status, 'present');
  assert.ok(att.joined_at);
  assert.ok(s.q.one('SELECT id FROM class_participation WHERE class_id = ? AND user_id = ? AND left_at IS NULL', classId, uid('student@vidyora.local')));
});

test('signals are relayed only inside the room', async () => {
  rohan.send({ type: 'signal', to: uid('teacher@vidyora.local'), data: { sdp: 'offer-1' } });
  const got = await host.next('signal');
  assert.deepEqual(got, { type: 'signal', from: uid('student@vidyora.local'), data: { sdp: 'offer-1' }, __seen: true });

  // A peer in another class room is unreachable from this one.
  const pcbPeer = await connect(await s.as('kabir.malhotra@example.in'), pcbClassId);
  await pcbPeer.next('welcome');
  rohan.send({ type: 'signal', to: uid('kabir.malhotra@example.in'), data: { sdp: 'x' } });
  assert.equal((await rohan.next('error', (m) => m.code === 'PEER_NOT_FOUND')).code, 'PEER_NOT_FOUND');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!pcbPeer.msgs.some((m) => m.type === 'signal'));
  // students cannot exchange media between themselves before the class is live
  rohan.send({ type: 'signal', to: uid('aditya.singh@example.in'), data: { ice: 1 } });
  assert.equal((await rohan.next('error', (m) => m.code === 'NOT_LIVE')).code, 'NOT_LIVE');
  rohan.send({ type: 'nonsense' });
  assert.equal((await rohan.next('error', (m) => m.code === 'BAD_REQUEST')).code, 'BAD_REQUEST');
  await pcbPeer.close();
});

test('chat is broadcast, persisted and readable via GET /classes/:id/chat (scoped)', async () => {
  rohan.send({ type: 'chat', text: '  Sir, is the formula v = u + at?  ' });
  const m = await host.next('chat');
  assert.equal(m.text, 'Sir, is the formula v = u + at?');
  assert.equal(m.name, 'Rohan Gupta');
  await adi.next('chat');
  rohan.send({ type: 'chat', text: 'x'.repeat(1001) });
  assert.equal((await rohan.next('error', (e) => /too long/.test(e.message))).code, 'BAD_REQUEST');

  const row = s.q.one('SELECT text FROM class_chat_messages WHERE class_id = ? ORDER BY id DESC', classId);
  assert.equal(row.text, 'Sir, is the formula v = u + at?');
  const viaApi = await student.get(`/classes/${classId}/chat`);
  assert.equal(viaApi.status, 200);
  assert.equal(viaApi.data.at(-1).text, 'Sir, is the formula v = u + at?');
  assert.ok(!JSON.stringify(viaApi.data).includes('@'));
  assert.equal((await teacher.get(`/classes/${classId}/chat`)).status, 200);
  assert.equal((await outsider.get(`/classes/${classId}/chat`)).status, 403);
  assert.equal((await otherTeacher.get(`/classes/${classId}/chat`)).status, 403);
});

test('host-only actions are refused for students', async () => {
  for (const msg of [{ type: 'mute_all' }, { type: 'kick', user_id: uid('aditya.singh@example.in') }, { type: 'lock', locked: true },
    { type: 'start_class' }, { type: 'end_class' }, { type: 'recording', state: 'started' }]) {
    rohan.send(msg);
    const e = await rohan.next('error', (x) => x.code === 'FORBIDDEN');
    assert.match(e.message, /host/i, JSON.stringify(msg));
  }
  assert.equal(s.q.one('SELECT status FROM live_classes WHERE id = ?', classId).status, 'scheduled');
  host.send({ type: 'mute', user_id: uid('aditya.singh@example.in') });
  assert.equal((await adi.next('mute')).user_id, uid('aditya.singh@example.in'));
  rohan.send({ type: 'hand', raised: true });
  assert.equal((await host.next('hand')).raised, true);
});

test('start_class sets status live (and notifies), recording indicator is broadcast', async () => {
  host.send({ type: 'start_class' });
  const st = await rohan.next('room_state', (m) => m.room_state.status === 'live');
  assert.equal(st.room_state.status, 'live');
  assert.equal(s.q.one('SELECT status FROM live_classes WHERE id = ?', classId).status, 'live');
  host.send({ type: 'recording', state: 'started' });
  const rec = await rohan.next('recording');
  assert.equal(rec.state, 'started');
  assert.equal(rec.room_state.recording, true);
  // late joiners see the REC state in welcome
  const ishi = await connect(ishita, classId);
  assert.equal((await ishi.next('welcome')).room_state.recording, true);
  await ishi.close();
});

test('kick: the student is removed and cannot rejoin; lock blocks new students', async () => {
  host.send({ type: 'kick', user_id: uid('aditya.singh@example.in') });
  assert.equal((await adi.next('kicked')).type, 'kicked');
  assert.equal((await adi.closed).code, 4403);
  const left = await host.next('peer_left', (m) => m.user_id === uid('aditya.singh@example.in'));
  assert.equal(left.reason, 'kicked');
  const again = await connect(aditya, classId);
  assert.equal((await again.next('error')).code, 'KICKED');
  assert.equal((await again.closed).code, 4403);

  host.send({ type: 'lock', locked: true });
  await rohan.next('room_state', (m) => m.room_state.locked === true);
  const locked = await connect(ishita, classId);
  assert.equal((await locked.next('error')).code, 'ROOM_LOCKED');
  assert.equal((await locked.closed).code, 4423);
  host.send({ type: 'lock', locked: false });
  await rohan.next('room_state', (m) => m.room_state.locked === false);
});

test('capacity: students beyond the batch max_students are refused', async () => {
  s.q.run('UPDATE batches SET max_students = 1 WHERE id = ?', neet);
  try {
    const extra = await connect(ishita, classId);
    const e = await extra.next('error');
    assert.equal(e.code, 'ROOM_FULL');
    assert.equal((await extra.closed).code, 4008);
  } finally {
    s.q.run('UPDATE batches SET max_students = 6 WHERE id = ?', neet);
  }
});

test('oversized and flooding messages are rejected', async () => {
  const p = await connect(ishita, classId);
  await p.next('welcome');
  for (let i = 0; i < 230; i += 1) p.send({ type: 'ping' });
  assert.equal((await p.next('error', (e) => e.code === 'RATE_LIMITED')).code, 'RATE_LIMITED');
  for (let i = 0; i < 6; i += 1) p.send({ type: 'chat', text: `spam ${i}` });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(s.q.one("SELECT COUNT(*) AS n FROM class_chat_messages WHERE text LIKE 'spam %'").n <= 5);
  p.send({ type: 'chat', text: 'y'.repeat(70 * 1024) });
  assert.equal((await p.closed).code, 1009);
});

test('a second window replaces the first; admin joins as observer', async () => {
  const rohan2 = await connect(student, classId);
  await rohan2.next('welcome');
  assert.equal((await rohan.closed).code, 4001);
  rohan = rohan2;
  const obs = await connect(admin, classId);
  assert.equal((await obs.next('welcome')).self.role, 'observer');
  await obs.close();
});

test('end_class closes the room for everyone and completes the class', async () => {
  host.send({ type: 'end_class' });
  assert.equal((await rohan.next('class_ended')).type, 'class_ended');
  assert.equal((await rohan.closed).code, 4000);
  assert.equal((await host.closed).code, 4000);
  assert.equal(s.q.one('SELECT status FROM live_classes WHERE id = ?', classId).status, 'completed');
  await new Promise((r) => setTimeout(r, 50));
  const p = s.q.one('SELECT left_at, seconds FROM class_participation WHERE class_id = ? AND user_id = ? ORDER BY id DESC', classId, uid('student@vidyora.local'));
  assert.ok(p.left_at);
  const after = await connect(student, classId);
  assert.equal((await after.closed).code, 4409);
  const part = await teacher.get(`/classes/${classId}/participation`);
  assert.equal(part.status, 200);
  assert.ok(part.data.participants.some((x) => x.name === 'Rohan Gupta' && x.sessions >= 2));
  assert.equal((await student.get(`/classes/${classId}/participation`)).status, 403);
});

test('join_url points to VIDYORA Live by default; jitsi setting and custom links win', async () => {
  const c = (await teacher.get(`/classes?batch_id=${neet}&limit=100`)).data.find((x) => x.id === futureClassId);
  assert.equal(c.join_url, `/portal/live.html?class=${futureClassId}`);
  assert.equal(c.meeting_provider, 'vidyora_live');
  const sa = await s.as('superadmin@vidyora.local');
  assert.equal((await admin.put('/settings/media', { meeting_provider: 'jitsi' })).status, 403);
  const put = await sa.put('/settings/media', { meeting_provider: 'jitsi', recording_retention_days: 30 });
  assert.equal(put.status, 200);
  assert.equal(put.data.meeting_provider, 'jitsi');
  const c2 = (await teacher.get(`/classes?batch_id=${neet}&limit=100`)).data.find((x) => x.id === futureClassId);
  assert.match(c2.join_url, /^https:\/\/meet\.jit\.si\/Vidyora-/);
  await sa.put('/settings/media', { meeting_provider: 'vidyora_live', recording_retention_days: 0 });
  const custom = await teacher.post('/classes', { batch_id: neet, title: 'Zoom one', starts_at: iso(DAY), meeting_url: 'https://zoom.example.com/j/9' });
  assert.equal(custom.data.join_url, 'https://zoom.example.com/j/9');
  assert.equal(custom.data.meeting_provider, 'external');
  const cfg = await student.get('/live/config');
  assert.equal(cfg.data.meeting_provider, 'vidyora_live');
  const info = await student.get(`/live/classes/${futureClassId}`);
  assert.equal(info.data.can_join, false);
  assert.ok(!('meeting_url' in info.data));
  assert.equal((await outsider.get(`/live/classes/${futureClassId}`)).status, 403);
});
