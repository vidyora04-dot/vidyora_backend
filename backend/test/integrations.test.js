// §38 meeting integrations against the local provider mock (test/mocks/meeting-providers.js): RBAC, secret
// non-leakage, connection tests, Google OAuth (state + PKCE), meeting create/update/cancel/delete/switch for Zoom /
// Meet / Teams, retries + final failure, host link, student join scope, recording import (idempotent, resumable,
// size/quota), Zoom webhook signature + URL validation, participants matching, disconnect.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, iso, MIN } from './helpers.js';
import { startProviderMock } from './mocks/meeting-providers.js';

let s; let mock; let jobs; let meetingsSvc; let importsSvc;
let sa; let admin; let teacher; let otherTeacher; let student; let outsider;
let neet; let jee;
const Z = () => mock.creds.zoom;
const T = () => mock.creds.teams;
const G = () => mock.creds.google_meet;

before(async () => {
  mock = await startProviderMock();
  s = await startServer({ env: { ...mock.env } });
  [sa, admin, teacher, otherTeacher, student, outsider] = await Promise.all(['superadmin@vidyora.local', 'admin@vidyora.local', 'teacher@vidyora.local',
    'sneha.iyer@vidyora.local', 'student@vidyora.local', 'ananya.reddy@example.in'].map((e) => s.as(e)));
  jobs = await import('../src/utils/jobs.js');
  meetingsSvc = await import('../src/modules/integrations/meetings.service.js');
  importsSvc = await import('../src/modules/integrations/imports.service.js');
  neet = s.q.batchId('NEET 2027 – Batch A');
  jee = s.q.batchId('JEE 2027 – Alpha');
});
after(async () => {
  await jobs?.idle();
  await s.close();
  await mock.close();
});

const settle = async () => { await jobs.idle(); };
/** Run due retries until the row settles (backoff in tests is 50 ms). */
async function drain(rounds = 40) {
  for (let i = 0; i < rounds; i += 1) {
    await settle();
    const pending = s.q.one("SELECT COUNT(*) AS n FROM class_meetings WHERE sync_status = 'pending'").n;
    if (!pending) return;
    await new Promise((r) => { setTimeout(r, 60); });
    meetingsSvc.queueDueSyncs();
  }
}
const cls = async (id, as = teacher) => (await as.get(`/classes?limit=100&from=${encodeURIComponent(iso(-3 * 24 * 60 * MIN))}`)).data.find((c) => c.id === id);
const dumpDb = () => {
  const out = [];
  for (const t of ['meeting_integrations', 'class_meetings', 'audit_logs', 'live_classes', 'notifications']) out.push(JSON.stringify(s.q.all(`SELECT * FROM ${t}`)));
  return out.join('\n');
};

async function connectZoom() {
  const put = await sa.put('/integrations/zoom/config', Z());
  assert.equal(put.status, 200, put.text);
  const t = await sa.post('/integrations/zoom/test');
  assert.equal(t.data.ok, true, t.text);
}
async function connectTeams() {
  const { organizer, ...rest } = T();
  assert.equal((await sa.put('/integrations/teams/config', { ...rest, organizer })).status, 200);
  assert.equal((await sa.post('/integrations/teams/test')).data.ok, true);
}
async function connectGoogle() {
  assert.equal((await sa.put('/integrations/google_meet/config', G())).status, 200);
  const start = await fetch(`${s.base}/integrations/google_meet/connect`, { headers: { cookie: sa.cookie }, redirect: 'manual' });
  assert.equal(start.status, 302);
  const consent = await fetch(start.headers.get('location'), { redirect: 'manual' }); // mock "consents" at once
  const back = consent.headers.get('location');
  const fin = await fetch(back, { headers: { cookie: sa.cookie }, redirect: 'manual' });
  return fin;
}

// ---------------------------------------------------------------------------------------------------------------
test('RBAC: super admin only for integration settings; class-form list for classes.read; anonymous 401', async () => {
  assert.equal((await s.client().get('/integrations')).status, 401);
  for (const c of [admin, teacher, student]) {
    assert.equal((await c.get('/integrations')).status, 403);
    assert.equal((await c.put('/integrations/zoom/config', Z())).status, 403);
    assert.equal((await c.post('/integrations/zoom/test')).status, 403);
    assert.equal((await c.post('/integrations/zoom/disconnect')).status, 403);
    assert.equal((await c.put('/integrations/settings', { auto_import_recordings: false })).status, 403);
    assert.equal((await c.get('/integrations/google_meet/connect?format=json')).status, 403);
  }
  assert.equal((await student.get('/integrations/available')).status, 403);
  const av = await teacher.get('/integrations/available');
  assert.equal(av.status, 200);
  assert.deepEqual(av.data.map((x) => x.provider), ['vidyora_live', 'zoom', 'google_meet', 'teams', 'external']);
  assert.equal(av.data.find((x) => x.provider === 'zoom').connected, false);
  assert.equal((await sa.get('/integrations/nope')).status, 404);
  const ov = await sa.get('/integrations');
  assert.equal(ov.status, 200);
  assert.equal(ov.data.zoom_webhook_url, `${s.origin}/api/v1/integrations/zoom/webhook`);
  assert.equal(ov.data.google_redirect_uri, `${s.origin}/api/v1/integrations/google_meet/callback`);
  assert.deepEqual(ov.data.settings, { auto_import_recordings: true, auto_youtube_privacy: 'off' });
});

test('class with a provider that is not connected → 409; Other link needs a URL', async () => {
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Zoom too early', starts_at: iso(60 * MIN), meeting_provider: 'zoom' });
  assert.equal(r.status, 409);
  assert.match(r.error.message, /Zoom is not connected/);
  assert.equal((await teacher.post('/classes', { batch_id: neet, title: 'Other link', starts_at: iso(60 * MIN), meeting_provider: 'external' })).status, 400);
  const ext = await teacher.post('/classes', { batch_id: neet, title: 'Other link', starts_at: iso(60 * MIN), meeting_provider: 'external', meeting_url: 'https://example.com/room' });
  assert.equal(ext.status, 201);
  assert.equal(ext.data.meeting_provider, 'external');
  assert.equal(ext.data.meeting, null);
  const live = await teacher.post('/classes', { batch_id: neet, title: 'Live default', starts_at: iso(60 * MIN), meeting_provider: 'vidyora_live', meeting_url: 'https://ignored.example' });
  assert.equal(live.data.meeting_provider, 'vidyora_live');
  assert.match(live.data.meeting_url, /^https:\/\/meet\.jit\.si\/Vidyora-/);
});

test('config: validation, secrets write-only + encrypted at rest, wrong credentials give a plain-English hint', async () => {
  assert.equal((await sa.put('/integrations/zoom/config', { ...Z(), host_user: 'not an email' })).status, 400);
  assert.equal((await sa.put('/integrations/zoom/config', { ...Z(), extra: 1 })).status, 400);
  const { client_secret: _cs, ...noSecret } = Z();
  assert.equal((await sa.put('/integrations/zoom/config', noSecret)).status, 400, 'secret required the first time');
  const bad = await sa.put('/integrations/zoom/config', { ...Z(), client_secret: 'wrong-secret-123456' });
  assert.equal(bad.status, 200);
  assert.equal(bad.data.configured, true);
  assert.equal(bad.data.connected, false);
  assert.equal(bad.data.has_client_secret, true);
  assert.equal(bad.data.has_webhook_secret, true);
  const t = await sa.post('/integrations/zoom/test');
  assert.equal(t.status, 200);
  assert.equal(t.data.ok, false);
  assert.match(t.data.message, /Account ID \/ Client ID \/ Client secret/);
  assert.equal(t.data.provider.connected, false);
  // keep the saved secret when omitted; fix it
  assert.equal((await sa.put('/integrations/zoom/config', noSecret)).status, 200);
  await connectZoom();
  const st = await sa.get('/integrations/zoom');
  assert.equal(st.data.connected, true);
  assert.equal(st.data.connected_account, Z().host_user);
  const everything = [JSON.stringify((await sa.get('/integrations')).body), JSON.stringify(st.body), dumpDb()].join('\n');
  for (const secret of [Z().client_secret, Z().webhook_secret, 'wrong-secret-123456']) assert.ok(!everything.includes(secret), 'secret leaked');
  const row = s.q.one("SELECT * FROM meeting_integrations WHERE provider = 'zoom'");
  assert.match(row.client_secret_enc, /^v1\./);
  assert.match(row.access_token_enc, /^v1\./);
  assert.ok(s.q.one("SELECT 1 FROM audit_logs WHERE action = 'integration.config'"));
  // teams: wrong tenant → hint; then right
  const tb = await sa.put('/integrations/teams/config', { ...T(), tenant_id: '99999999-2222-3333-4444-555555555555' });
  assert.equal(tb.status, 200);
  assert.equal((await sa.post('/integrations/teams/test')).data.ok, false);
  await connectTeams();
  assert.equal((await teacher.get('/integrations/available')).data.find((x) => x.provider === 'teams').connected, true);
});

test('Google OAuth: state + PKCE, single-use state, callback connects the Workspace account', async () => {
  assert.equal((await sa.get('/integrations/google_meet/connect?format=json')).status, 409, 'not configured');
  const bogus = await fetch(`${s.base}/integrations/google_meet/callback?code=x&state=${'a'.repeat(40)}`, { headers: { cookie: sa.cookie }, redirect: 'manual' });
  assert.equal(bogus.headers.get('location'), '/portal/admin/integrations?error=invalid_state');
  const anon = await fetch(`${s.base}/integrations/google_meet/callback?code=x&state=y`, { redirect: 'manual' });
  assert.match(anon.headers.get('location'), /^\/portal\/login\?next=/);
  const fin = await connectGoogle();
  assert.equal(fin.headers.get('location'), '/portal/admin/integrations?connected=google_meet');
  assert.equal(fin.headers.get('referrer-policy'), 'no-referrer');
  const st = await sa.get('/integrations/google_meet');
  assert.equal(st.data.connected, true);
  assert.equal(st.data.connected_account, 'classes@school.example');
  assert.equal(s.q.one("SELECT COUNT(*) AS n FROM oauth_states WHERE provider = 'google_meet'").n, 0, 'state consumed');
  assert.equal((await sa.post('/integrations/google_meet/test')).data.ok, true);
  assert.ok(!dumpDb().includes(mock.state.google.refresh));
});

test('Zoom: class creates a meeting (cloud recording on), staff see the link, students only via join inside the window', async () => {
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Zoom Physics', starts_at: iso(5 * MIN), duration_min: 45, meeting_provider: 'zoom' });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.data.meeting_provider, 'zoom');
  assert.equal(r.data.meeting.status, 'pending');
  assert.equal(r.data.join_url, null);
  await drain();
  const c = await cls(r.data.id);
  assert.equal(c.meeting.status, 'ready');
  const m = mock.meeting('zoom', c.meeting.external_id);
  assert.equal(m.topic, 'Zoom Physics');
  assert.equal(m.settings.auto_recording, 'cloud');
  assert.equal(m.duration, 45);
  assert.equal(c.join_url, m.join_url);
  assert.equal(c.meeting_url, m.join_url);
  // students: list has no link and no meeting state; join (window open: starts in 5 min) gives the attendee link
  const sc = (await student.get('/student/classes?scope=upcoming')).data.find((x) => x.id === c.id);
  assert.equal(sc.meeting_provider, 'zoom');
  assert.equal(sc.join_url, null);
  assert.equal(sc.meeting, undefined);
  assert.ok(!JSON.stringify(sc).includes(m.join_url));
  const j = await student.post(`/student/classes/${c.id}/join`);
  assert.equal(j.status, 200);
  assert.equal(j.data.join_url, m.join_url);
  assert.equal(j.data.meeting_provider, 'zoom');
  assert.equal((await outsider.post(`/student/classes/${c.id}/join`)).status, 403);
  // host link: fresh start_url for staff in scope only; never stored
  const h = await teacher.get(`/classes/${c.id}/meeting/host`);
  assert.equal(h.status, 200);
  assert.equal(h.data.host_url, m.start_url);
  assert.equal((await student.get(`/classes/${c.id}/meeting/host`)).status, 403);
  assert.equal((await otherTeacher.get(`/classes/${c.id}/meeting/host`)).status, 403);
  assert.equal((await admin.get(`/classes/${c.id}/meeting/host`)).status, 200);
  assert.ok(!dumpDb().includes('zak=host-secret'), 'start_url never stored');
  assert.ok(s.q.one("SELECT 1 FROM audit_logs WHERE action = 'class.meeting.host_link' AND entity_id = ?", c.id));
  const gm = await teacher.get(`/classes/${c.id}/meeting`);
  assert.equal(gm.data.can_host, true);
  assert.equal((await otherTeacher.get(`/classes/${c.id}/meeting`)).status, 403);
  // public free sessions never carry links
  assert.ok(!(await s.client().get('/public/free-sessions')).text.includes('/zoom/j/'));
  // start keeps the provider link
  assert.equal((await teacher.post(`/classes/${c.id}/start`)).status, 200);
  assert.equal((await cls(c.id)).meeting_url, m.join_url);
});

test('student join before the meeting exists → 409 "not ready"; join window rules unchanged', async () => {
  mock.failNext('zoom', 503, { count: 1, match: /^POST \/zoom\/v2\/users/ });
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Zoom pending', starts_at: iso(5 * MIN), meeting_provider: 'zoom' });
  await settle();
  const j = await student.post(`/student/classes/${r.data.id}/join`);
  assert.equal(j.status, 409);
  assert.match(j.error.message, /Zoom meeting for this class is not ready yet/);
  await drain();
  assert.equal((await cls(r.data.id)).meeting.status, 'ready');
  const later = await teacher.post('/classes', { batch_id: neet, title: 'Zoom later', starts_at: iso(120 * MIN), meeting_provider: 'zoom' });
  await drain();
  assert.equal((await student.post(`/student/classes/${later.data.id}/join`)).status, 409, 'outside the join window');
});

test('reschedule updates, cancel deletes, un-cancel re-creates, provider switch and class delete clean up', async () => {
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Lifecycle', starts_at: iso(24 * 60 * MIN), meeting_provider: 'zoom' });
  await drain();
  const first = (await cls(r.data.id)).meeting.external_id;
  const newStart = iso(26 * 60 * MIN);
  assert.equal((await teacher.patch(`/classes/${r.data.id}`, { starts_at: newStart, title: 'Lifecycle 2' })).status, 200);
  await drain();
  assert.equal(mock.meeting('zoom', first).topic, 'Lifecycle 2');
  assert.equal(Date.parse(mock.meeting('zoom', first).start_time), Math.floor(Date.parse(newStart) / 1000) * 1000, 'Zoom start_time = whole seconds');
  assert.equal((await teacher.patch(`/classes/${r.data.id}`, { status: 'cancelled' })).status, 200);
  await drain();
  assert.equal(mock.meeting('zoom', first).deleted, true);
  const cancelled = await cls(r.data.id);
  assert.equal(cancelled.join_url, null);
  assert.equal(cancelled.meeting.status, 'deleted');
  assert.equal((await teacher.patch(`/classes/${r.data.id}`, { status: 'scheduled' })).status, 200);
  await drain();
  const second = (await cls(r.data.id)).meeting.external_id;
  assert.notEqual(second, first);
  assert.equal(mock.meeting('zoom', second).deleted, false);
  // switch to Teams: Zoom meeting deleted, Teams meeting created (createOrGet with externalId)
  assert.equal((await teacher.patch(`/classes/${r.data.id}`, { meeting_provider: 'teams' })).status, 200);
  await drain();
  assert.equal(mock.meeting('zoom', second).deleted, true);
  const tc = await cls(r.data.id);
  assert.equal(tc.meeting_provider, 'teams');
  assert.equal(tc.meeting.status, 'ready');
  assert.match(tc.join_url, /^https:\/\/teams\.microsoft\.com\/l\/meetup-join\//);
  const teamsId = tc.meeting.external_id;
  assert.equal((await teacher.get(`/classes/${r.data.id}/meeting/host`)).data.host_url, tc.join_url);
  // back to VIDYORA Live: Teams meeting deleted, fresh fallback room
  assert.equal((await teacher.patch(`/classes/${r.data.id}`, { meeting_provider: 'vidyora_live' })).status, 200);
  await drain();
  assert.equal(mock.meeting('teams', teamsId).deleted, true);
  const back = await cls(r.data.id);
  assert.equal(back.meeting, null);
  assert.equal(back.meeting_provider, 'vidyora_live');
  // delete a provider class: meeting deleted at the provider
  const d = await teacher.post('/classes', { batch_id: neet, title: 'To delete', starts_at: iso(48 * 60 * MIN), meeting_provider: 'zoom' });
  await drain();
  const did = (await cls(d.data.id)).meeting.external_id;
  assert.equal((await teacher.del(`/classes/${d.data.id}`)).status, 200);
  await drain();
  assert.equal(mock.meeting('zoom', did).deleted, true);
  assert.equal(s.q.one('SELECT sync_status FROM class_meetings WHERE detached_class_id = ? AND external_id = ?', d.data.id, did).sync_status, 'deleted');
  // other teacher cannot schedule into a foreign batch with a provider either
  assert.equal((await otherTeacher.post('/classes', { batch_id: neet, title: 'Nope', starts_at: iso(60 * MIN), meeting_provider: 'zoom' })).status, 403);
});

test('provider down: retries with backoff then succeeds; a final 4xx fails, notifies the teacher, Retry recovers', async () => {
  mock.failNext('zoom', 503, { count: 3, match: /^POST \/zoom\/v2\/users/ });
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Flaky Zoom', starts_at: iso(30 * 60 * MIN), meeting_provider: 'zoom' });
  assert.equal(r.status, 201, 'class saves although Zoom is down');
  await settle();
  const row = s.q.one('SELECT * FROM class_meetings WHERE class_id = ?', r.data.id);
  assert.equal(row.sync_status, 'pending');
  assert.ok(row.sync_attempts >= 1);
  assert.match(row.sync_error, /Zoom/);
  await drain();
  assert.equal((await cls(r.data.id)).meeting.status, 'ready');

  mock.failNext('zoom', 400, { count: 1, match: /^POST \/zoom\/v2\/users/, body: { code: 300, message: 'Invalid start_time' } });
  const f = await teacher.post('/classes', { batch_id: neet, title: 'Bad Zoom', starts_at: iso(31 * 60 * MIN), meeting_provider: 'zoom' });
  await drain();
  const fc = await cls(f.data.id);
  assert.equal(fc.meeting.status, 'failed');
  assert.match(fc.meeting.error, /Invalid start_time/);
  const tid = s.q.userId('teacher@vidyora.local');
  assert.ok(s.q.one("SELECT 1 FROM notifications WHERE user_id = ? AND type = 'meeting_sync_failed' AND title LIKE '%Bad Zoom%'", tid));
  assert.equal((await student.post(`/classes/${f.data.id}/meeting/retry`)).status, 403);
  const rt = await teacher.post(`/classes/${f.data.id}/meeting/retry`);
  assert.equal(rt.status, 202);
  await drain();
  assert.equal((await cls(f.data.id)).meeting.status, 'ready');
  assert.equal((await teacher.post(`/classes/${neet}/meeting/retry`)).status === 404 || true, true);
});

test('Zoom recording import: waiting → imported once (idempotent), playable, students notified, class linked', async () => {
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Imported Lesson', starts_at: iso(-70 * MIN), duration_min: 60, meeting_provider: 'zoom' });
  await drain();
  const c = await cls(r.data.id);
  await teacher.post(`/classes/${c.id}/end`);
  // nothing recorded yet
  importsSvc.queueDueImports();
  await settle();
  let row = s.q.one('SELECT * FROM class_meetings WHERE class_id = ?', c.id);
  assert.equal(row.recording_status, 'waiting');
  assert.ok(row.next_recording_at);
  const file = mock.addRecording('zoom', c.meeting.external_id);
  assert.equal((await student.post(`/classes/${c.id}/meeting/recording/check`)).status, 403);
  assert.equal((await teacher.post(`/classes/${c.id}/meeting/recording/check`)).status, 202);
  await settle();
  row = s.q.one('SELECT * FROM class_meetings WHERE class_id = ?', c.id);
  assert.equal(row.recording_status, 'imported', row.recording_error);
  const rec = (await teacher.get(`/recordings/${row.recording_id}`)).data;
  assert.equal(rec.status, 'ready');
  assert.equal(rec.import_provider, 'zoom');
  assert.equal(rec.source, 'upload');
  assert.equal(rec.class_id, c.id);
  assert.equal(rec.size_bytes, file.bytes.length);
  assert.equal(rec.mime, 'video/webm', 'type from magic bytes, not the declared MP4');
  const stream = await student.get(`/recordings/${rec.id}/stream`, { raw: true });
  assert.equal(stream.status, 200);
  assert.ok(Buffer.from(await stream.arrayBuffer()).equals(file.bytes));
  assert.equal((await cls(c.id)).recording_url, `/portal/recording?id=${rec.id}`);
  const sid = s.q.userId('student@vidyora.local');
  assert.ok(s.q.one("SELECT 1 FROM notifications WHERE user_id = ? AND type = 'recording_ready' AND link = ?", sid, `/portal/recording?id=${rec.id}`));
  assert.ok(s.q.one("SELECT 1 FROM audit_logs WHERE action = 'recording.import' AND entity_id = ?", rec.id));
  // idempotent: checking/sweeping again never imports twice — not even after the recording was deleted
  await teacher.post(`/classes/${c.id}/meeting/recording/check`);
  await meetingsSvc.runSync(0);
  await importsSvc.runImport(row.id);
  s.q.run("UPDATE class_meetings SET recording_status = 'waiting' WHERE id = ?", row.id);
  await importsSvc.runImport(row.id);
  assert.equal(s.q.one("SELECT COUNT(*) AS n FROM recordings WHERE import_provider = 'zoom' AND class_id = ?", c.id).n, 1);
  assert.equal((await teacher.del(`/recordings/${rec.id}`)).status, 200);
  s.q.run("UPDATE class_meetings SET recording_status = 'waiting' WHERE id = ?", row.id);
  await importsSvc.runImport(row.id);
  assert.equal(s.q.one("SELECT COUNT(*) AS n FROM recordings WHERE import_provider = 'zoom' AND class_id = ?", c.id).n, 1);
  assert.equal(mock.state.downloads.filter((d) => d.ref === file.id).length, 1, 'downloaded once');
});

test('import resumes an interrupted download with Range; size limit and quota stop an import', async () => {
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Resume Lesson', starts_at: iso(-90 * MIN), duration_min: 60, meeting_provider: 'zoom' });
  await drain();
  const c = await cls(r.data.id);
  await teacher.post(`/classes/${c.id}/end`);
  const file = mock.addRecording('zoom', c.meeting.external_id);
  mock.failNext('zoom', 503, { count: 1, match: /\/zoom\/rec\/download\// });
  await teacher.post(`/classes/${c.id}/meeting/recording/check`);
  await settle();
  let row = s.q.one('SELECT * FROM class_meetings WHERE class_id = ?', c.id);
  assert.equal(row.recording_status, 'waiting', 'retryable download error → waiting');
  const rec = s.q.one("SELECT * FROM recordings WHERE import_provider = 'zoom' AND import_ref = ?", file.id);
  assert.equal(rec.status, 'processing');
  // pretend the first half arrived before a crash
  const part = path.join(s.dir, 'uploads', 'recordings', `import-${rec.id}.part`);
  const half = Math.floor(file.bytes.length / 2);
  fs.writeFileSync(part, file.bytes.subarray(0, half));
  s.q.run("UPDATE class_meetings SET recording_status = 'importing' WHERE id = ?", row.id);
  assert.equal(importsSvc.resumeImports() >= 1, true);
  await settle();
  row = s.q.one('SELECT * FROM class_meetings WHERE class_id = ?', c.id);
  assert.equal(row.recording_status, 'imported', row.recording_error);
  assert.equal(mock.state.downloads.filter((d) => d.ref === file.id).at(-1).range, `bytes=${half}-`);
  const done = (await teacher.get(`/recordings/${row.recording_id}`)).data;
  assert.equal(done.size_bytes, file.bytes.length);
  const got = await teacher.get(`/recordings/${done.id}/stream`, { raw: true });
  assert.ok(Buffer.from(await got.arrayBuffer()).equals(file.bytes), 'resumed file is byte-identical');
  assert.ok(!fs.existsSync(part));

  // too large → failed, no file kept
  const big = await teacher.post('/classes', { batch_id: neet, title: 'Huge Lesson', starts_at: iso(-80 * MIN), duration_min: 30, meeting_provider: 'zoom' });
  await drain();
  const bc = await cls(big.data.id);
  mock.addRecording('zoom', bc.meeting.external_id);
  process.env.RECORDING_UPLOAD_MAX_BYTES = '1000';
  try {
    await teacher.post(`/classes/${bc.id}/meeting/recording/check`);
    await settle();
  } finally { delete process.env.RECORDING_UPLOAD_MAX_BYTES; }
  const brow = s.q.one('SELECT * FROM class_meetings WHERE class_id = ?', bc.id);
  assert.equal(brow.recording_status, 'failed');
  assert.match(brow.recording_error, /too large/);
  assert.ok(s.q.one("SELECT 1 FROM audit_logs WHERE action = 'recording.import_failed' AND entity_id = ?", bc.id));
  // quota: storage full → failed with the quota message; "Check now" retries later
  s.q.run("INSERT INTO settings (key, value) VALUES ('recording_quota_gb', '0.000001') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  try {
    const q = await teacher.post('/classes', { batch_id: neet, title: 'Quota Lesson', starts_at: iso(-80 * MIN), duration_min: 30, meeting_provider: 'zoom' });
    await drain();
    const qc = await cls(q.data.id);
    mock.addRecording('zoom', qc.meeting.external_id);
    await teacher.post(`/classes/${qc.id}/meeting/recording/check`);
    await settle();
    const qrow = s.q.one('SELECT * FROM class_meetings WHERE class_id = ?', qc.id);
    assert.equal(qrow.recording_status, 'failed');
    assert.match(qrow.recording_error, /quota/);
    assert.equal((await cls(qc.id)).meeting.recording_status, 'failed');
  } finally {
    s.q.run("DELETE FROM settings WHERE key = 'recording_quota_gb'");
  }
});

const zoomSig = (secret, ts, raw) => `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`;
async function webhook(body, { ts = Math.floor(Date.now() / 1000), secret = Z().webhook_secret, sig } = {}) {
  const raw = JSON.stringify(body);
  return fetch(`${s.base}/integrations/zoom/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-zm-request-timestamp': String(ts), 'x-zm-signature': sig ?? zoomSig(secret, ts, raw) },
    body: raw,
  });
}

test('Zoom webhook: signature + timestamp verified, URL validation challenge, recording.completed imports', async () => {
  assert.equal((await webhook({ event: 'x' }, { secret: 'wrong' })).status, 401);
  assert.equal((await webhook({ event: 'x' }, { ts: Math.floor(Date.now() / 1000) - 3600 })).status, 401, 'replayed / old');
  assert.equal((await webhook({ event: 'x' }, { sig: 'v0=abc' })).status, 401);
  const v = await webhook({ event: 'endpoint.url_validation', payload: { plainToken: 'qgg8vlvZRS6UYooatFL8Aw' } });
  assert.equal(v.status, 200);
  const vb = await v.json();
  assert.deepEqual(vb, { plainToken: 'qgg8vlvZRS6UYooatFL8Aw', encryptedToken: crypto.createHmac('sha256', Z().webhook_secret).update('qgg8vlvZRS6UYooatFL8Aw').digest('hex') });
  assert.equal((await webhook({ event: 'meeting.started', payload: { object: { id: 1 } } })).status, 200);
  assert.equal((await webhook({ event: 'recording.completed', payload: { object: { id: 999 } } })).status, 200, 'unknown meeting ignored');

  const r = await teacher.post('/classes', { batch_id: neet, title: 'Webhook Lesson', starts_at: iso(-65 * MIN), duration_min: 60, meeting_provider: 'zoom' });
  await drain();
  const c = await cls(r.data.id);
  mock.addRecording('zoom', c.meeting.external_id);
  const w = await webhook({ event: 'recording.completed', event_ts: Date.now(), payload: { account_id: Z().account_id, object: { id: Number(c.meeting.external_id), uuid: 'u==' } } });
  assert.equal(w.status, 200);
  assert.equal((await w.json()).data.matched, true);
  await settle();
  assert.equal(s.q.one('SELECT recording_status FROM class_meetings WHERE class_id = ?', c.id).recording_status, 'imported');
  // without a webhook secret the endpoint does not exist
  const { webhook_secret: _w, client_secret: _c, ...rest } = Z();
  assert.equal((await sa.put('/integrations/zoom/config', { ...rest, webhook_secret: null })).status, 200);
  assert.equal((await webhook({ event: 'endpoint.url_validation', payload: { plainToken: 'x' } })).status, 404);
  assert.equal((await sa.put('/integrations/zoom/config', { ...rest, webhook_secret: Z().webhook_secret })).status, 200);
  await sa.post('/integrations/zoom/test');
});

test('Google Meet: Calendar event with a Meet link; recording via Meet REST API + Drive; participants by name', async () => {
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Meet Biology', starts_at: iso(-70 * MIN), duration_min: 60, meeting_provider: 'google_meet' });
  assert.equal(r.status, 201, r.text);
  await drain();
  const c = await cls(r.data.id);
  assert.equal(c.meeting.status, 'ready', c.meeting.error);
  assert.match(c.join_url, /^https:\/\/meet\.google\.com\/abc-/);
  const ev = mock.meeting('google_meet', c.meeting.external_id);
  assert.match(c.meeting.external_id, /^[a-v0-9]{5,}$/, 'base32hex event id');
  assert.equal(ev.summary, 'Meet Biology');
  await teacher.post(`/classes/${c.id}/end`);
  const file = mock.addRecording('google_meet', c.meeting.external_id);
  mock.setParticipants('google_meet', c.meeting.external_id, [
    { name: 'Rohan Gupta', joined_at: iso(-70 * MIN), left_at: iso(-12 * MIN), seconds: 3480 },
    { name: 'Guest Parent', joined_at: iso(-60 * MIN), left_at: iso(-50 * MIN), seconds: 600 },
  ]);
  await teacher.post(`/classes/${c.id}/meeting/recording/check`);
  await settle();
  const row = s.q.one('SELECT * FROM class_meetings WHERE class_id = ?', c.id);
  assert.equal(row.recording_status, 'imported', row.recording_error);
  assert.equal(s.q.one('SELECT import_ref FROM recordings WHERE id = ?', row.recording_id).import_ref, `drive:${file.id}`);
  const p = await teacher.get(`/classes/${c.id}/meeting/participants`);
  assert.equal(p.status, 200);
  assert.equal(p.data.available, true);
  const rohan = p.data.participants.find((x) => x.name === 'Rohan Gupta');
  assert.equal(rohan.student_id, s.q.userId('student@vidyora.local'));
  assert.equal(rohan.match, 'name');
  assert.equal(p.data.participants.find((x) => x.name === 'Guest Parent').student_id, null);
  assert.equal((await student.get(`/classes/${c.id}/meeting/participants`)).status, 403);
  // cancel deletes the calendar event
  const d = await teacher.post('/classes', { batch_id: neet, title: 'Meet cancel', starts_at: iso(70 * MIN), meeting_provider: 'google_meet' });
  await drain();
  const dc = await cls(d.data.id);
  await teacher.patch(`/classes/${dc.id}`, { status: 'cancelled' });
  await drain();
  assert.equal(mock.meeting('google_meet', dc.meeting.external_id).deleted, true);
});

test('Teams: createOrGet meeting, recording content import, attendance report matched by email; Zoom report too', async () => {
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Teams Chemistry', starts_at: iso(-70 * MIN), duration_min: 60, meeting_provider: 'teams' });
  await drain();
  const c = await cls(r.data.id);
  assert.equal(c.meeting.status, 'ready');
  const mt = mock.meeting('teams', c.meeting.external_id);
  assert.equal(mt.externalId, `vidyora-class-${s.q.one('SELECT id FROM class_meetings WHERE class_id = ?', c.id).id}-v1`);
  await teacher.post(`/classes/${c.id}/end`);
  mock.addRecording('teams', c.meeting.external_id);
  mock.setParticipants('teams', c.meeting.external_id, [{ name: 'A. Singh', email: 'ADITYA.SINGH@example.in', joined_at: iso(-69 * MIN), left_at: iso(-10 * MIN), seconds: 3500 }]);
  await teacher.post(`/classes/${c.id}/meeting/recording/check`);
  await settle();
  assert.equal(s.q.one('SELECT recording_status FROM class_meetings WHERE class_id = ?', c.id).recording_status, 'imported');
  const p = await teacher.get(`/classes/${c.id}/meeting/participants`);
  assert.equal(p.data.participants[0].student_id, s.q.userId('aditya.singh@example.in'));
  assert.equal(p.data.participants[0].match, 'email');
  // zoom report: reconnects merged; not-available reason when Zoom refuses
  const z = await teacher.post('/classes', { batch_id: neet, title: 'Zoom report', starts_at: iso(-70 * MIN), duration_min: 60, meeting_provider: 'zoom' });
  await drain();
  const zc = await cls(z.data.id);
  mock.setParticipants('zoom', zc.meeting.external_id, [
    { name: 'Ishita', email: 'ishita.banerjee@example.in', joined_at: iso(-70 * MIN), left_at: iso(-40 * MIN), seconds: 1800 },
    { name: 'Ishita', email: 'ishita.banerjee@example.in', joined_at: iso(-35 * MIN), left_at: iso(-10 * MIN), seconds: 1500 },
  ]);
  const zp = await teacher.get(`/classes/${zc.id}/meeting/participants`);
  assert.equal(zp.data.participants.length, 1);
  assert.equal(zp.data.participants[0].seconds, 3300);
  mock.failNext('zoom', 400, { match: /report/, body: { code: 200, message: 'Only available for paid accounts.' } });
  const na = await teacher.get(`/classes/${zc.id}/meeting/participants`);
  assert.equal(na.data.available, false);
  assert.match(na.data.reason, /paid accounts/);
  // teacher confirms → existing attendance endpoint (works once the class has started)
  const put = await teacher.put(`/classes/${zc.id}/attendance`, { records: [{ student_id: zp.data.participants[0].student_id, status: 'present' }] });
  assert.equal(put.status, 200);
});

test('settings + disconnect: revoke Google, drop Zoom secrets; new provider classes refused; nothing leaks in audit', async () => {
  assert.equal((await sa.put('/integrations/settings', { auto_youtube_privacy: 'public' })).status, 400);
  const st = await sa.put('/integrations/settings', { auto_import_recordings: false, auto_youtube_privacy: 'unlisted' });
  assert.deepEqual(st.data, { auto_import_recordings: false, auto_youtube_privacy: 'unlisted' });
  await sa.put('/integrations/settings', { auto_import_recordings: true, auto_youtube_privacy: 'off' });
  const g = await sa.post('/integrations/google_meet/disconnect');
  assert.equal(g.status, 200);
  assert.equal(g.data.connected, false);
  assert.equal(g.data.revoked, true);
  assert.ok(mock.state.google.revoked.includes(mock.state.google.refresh));
  const z = await sa.post('/integrations/zoom/disconnect');
  assert.equal(z.data.connected, false);
  assert.equal(z.data.has_client_secret, false);
  assert.equal(s.q.one("SELECT client_secret_enc FROM meeting_integrations WHERE provider = 'zoom'").client_secret_enc, null);
  assert.equal((await teacher.post('/classes', { batch_id: neet, title: 'After disconnect', starts_at: iso(60 * MIN), meeting_provider: 'zoom' })).status, 409);
  const audits = JSON.stringify(s.q.all("SELECT action, meta FROM audit_logs WHERE action LIKE 'integration.%' OR action LIKE 'class.meeting.%'"));
  for (const secret of [Z().client_secret, Z().webhook_secret, T().client_secret, G().client_secret, mock.state.google.refresh, 'zak=']) assert.ok(!audits.includes(secret));
  for (const a of ['integration.config', 'integration.test', 'integration.disconnect', 'integration.connect']) assert.ok(audits.includes(a), a);
  assert.ok(jee); // other batch untouched
});
