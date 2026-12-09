// YouTube connection (§24) against a local mock Google server: config secrecy, OAuth state + PKCE, encrypted tokens,
// publish checklist, resumable upload (happy path, retry, failure), token refresh, disconnect/revoke, public videos.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { startServer } from './helpers.js';

const SECRET = 'GOCSPX-test-secret-value-123';
const REFRESH = '1//mock-refresh-token-abc';

// ---------- mock Google ----------
const mock = { challenge: null, mode: 'ok', uploads: [], revoked: [], refreshes: 0, putCount: 0, sessions: 0, lastMeta: null };
const readBody = (req) => new Promise((res) => { const p = []; req.on('data', (d) => p.push(d)); req.on('end', () => res(Buffer.concat(p))); });
const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };

const google = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // 'stall': the first data PUT is never read nor answered (dead connection) — the uploader must abort and resume.
  if (mock.mode === 'stall' && req.method === 'PUT' && url.pathname.startsWith('/session/') && !/^bytes \*\//.test(req.headers['content-range'] || '') && !mock.stalled) {
    mock.stalled = true;
    req.pause();
    return undefined;
  }
  const body = await readBody(req);
  if (url.pathname === '/token') {
    const f = new URLSearchParams(body.toString());
    if (f.get('grant_type') === 'authorization_code') {
      const challenge = crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url');
      if (f.get('code') !== 'good-code' || challenge !== mock.challenge || f.get('client_secret') !== SECRET) return json(res, 400, { error: 'invalid_grant' });
      return json(res, 200, { access_token: 'ya29.mock-access-1', refresh_token: REFRESH, expires_in: 3600, scope: 'youtube.upload youtube.readonly', token_type: 'Bearer' });
    }
    if (f.get('grant_type') === 'refresh_token' && f.get('refresh_token') === REFRESH) {
      mock.refreshes += 1;
      return json(res, 200, { access_token: `ya29.mock-access-r${mock.refreshes}`, expires_in: 3600 });
    }
    return json(res, 400, { error: 'invalid_grant' });
  }
  const auth = req.headers.authorization || '';
  if (url.pathname === '/revoke') { mock.revoked.push(new URLSearchParams(body.toString()).get('token')); return json(res, 200, {}); }
  if (!auth.startsWith('Bearer ya29.mock-access')) return json(res, 401, { error: { message: 'Invalid Credentials' } });
  if (url.pathname === '/youtube/v3/channels') {
    return json(res, 200, { items: [{ id: 'UCmockChannel', snippet: { title: 'VIDYORA Classes', thumbnails: { default: { url: 'https://yt3.example/c.jpg' } } } }] });
  }
  if (url.pathname === '/upload/youtube/v3/videos' && req.method === 'POST') {
    if (mock.mode === 'fatal') return json(res, 403, { error: { message: 'The user has exceeded the number of videos they may upload.', errors: [{ reason: 'uploadLimitExceeded' }] } });
    mock.sessions += 1;
    mock.lastMeta = { meta: JSON.parse(body.toString()), size: Number(req.headers['x-upload-content-length']), type: req.headers['x-upload-content-type'] };
    res.writeHead(200, { location: `http://127.0.0.1:${google.address().port}/session/${mock.sessions}` });
    return res.end();
  }
  if (url.pathname.startsWith('/session/') && req.method === 'PUT') {
    if (/^bytes \*\//.test(req.headers['content-range'] || '')) { res.writeHead(308); return res.end(); } // nothing committed
    mock.putCount += 1;
    if (mock.mode === 'flaky' && mock.putCount === 1) return json(res, 503, { error: { message: 'Backend Error' } });
    mock.uploads.push(body);
    return json(res, 200, { id: `vid${String(mock.uploads.length).padStart(8, '0')}`, status: { privacyStatus: mock.lastMeta.meta.status.privacyStatus } });
  }
  return json(res, 404, { error: { message: 'not found' } });
});

let s;
let sa; let admin; let teacher; let student; let mockBase; let jobs; let crypt;
before(async () => {
  google.listen(0, '127.0.0.1');
  await once(google, 'listening');
  mockBase = `http://127.0.0.1:${google.address().port}`;
  Object.assign(process.env, {
    GOOGLE_OAUTH_AUTH_URL: `${mockBase}/auth`, GOOGLE_OAUTH_TOKEN_URL: `${mockBase}/token`, GOOGLE_OAUTH_REVOKE_URL: `${mockBase}/revoke`,
    YOUTUBE_API_BASE: mockBase, YOUTUBE_UPLOAD_BASE: mockBase, YOUTUBE_RETRY_BASE_MS: '5',
  });
  s = await startServer();
  [sa, admin, teacher, student] = await Promise.all(['superadmin@vidyora.local', 'admin@vidyora.local', 'teacher@vidyora.local', 'student@vidyora.local'].map((e) => s.as(e)));
  jobs = await import('../src/utils/jobs.js');
  crypt = await import('../src/utils/crypto.js');
});
after(async () => {
  await s.close();
  google.close();
});

const noFollow = (client, path) => fetch(`${s.base}${path}`, { headers: { cookie: client.cookie }, redirect: 'manual' });
const fileRecording = () => s.q.one("SELECT id FROM recordings WHERE file_path IS NOT NULL AND status = 'ready' AND deleted_at IS NULL AND youtube_status IS NULL ORDER BY id").id;

test('crypto util: AES-256-GCM round trip, tamper/context detection, production needs a key', () => {
  const sealed = crypt.encrypt('hello', 'ctx');
  assert.match(sealed, /^v1\./);
  assert.equal(crypt.decrypt(sealed, 'ctx'), 'hello');
  assert.throws(() => crypt.decrypt(sealed, 'other'));
  const parts = sealed.split('.');
  parts[3] = Buffer.from('xxxxx').toString('base64url');
  assert.throws(() => crypt.decrypt(parts.join('.'), 'ctx'));
  const env = { NODE_ENV: process.env.NODE_ENV, KEY: process.env.APP_ENCRYPTION_KEY };
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.APP_ENCRYPTION_KEY;
    assert.throws(() => crypt.encryptionKey(), /APP_ENCRYPTION_KEY is required/);
    process.env.APP_ENCRYPTION_KEY = 'short';
    assert.throws(() => crypt.encryptionKey(), /32 bytes/);
    process.env.APP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    assert.equal(crypt.encryptionKey().length, 32);
  } finally {
    process.env.NODE_ENV = env.NODE_ENV;
    if (env.KEY === undefined) delete process.env.APP_ENCRYPTION_KEY; else process.env.APP_ENCRYPTION_KEY = env.KEY;
  }
  assert.equal(crypt.decrypt(sealed, 'ctx'), 'hello'); // dev fallback key is stable
});

test('youtube.manage only; config secret is write-only and encrypted at rest', async () => {
  for (const c of [admin, teacher, student]) assert.equal((await c.get('/youtube/status')).status, 403);
  const st = await sa.get('/youtube/status');
  assert.equal(st.data.configured, false);
  assert.equal(st.data.redirect_uri, `${s.origin}/api/v1/youtube/callback`);
  assert.equal((await sa.get('/youtube/connect?format=json')).status, 409);
  assert.equal((await sa.put('/youtube/config', { client_id: 'bad id!', client_secret: SECRET })).status, 400);
  const put = await sa.put('/youtube/config', { client_id: '1234-mock.apps.googleusercontent.com', client_secret: SECRET });
  assert.equal(put.status, 200);
  assert.equal(put.data.configured, true);
  assert.ok(!put.text.includes(SECRET));
  assert.ok(!(await sa.get('/youtube/status')).text.includes(SECRET));
  const row = s.q.one('SELECT client_secret_enc FROM youtube_account WHERE id = 1');
  assert.ok(!row.client_secret_enc.includes(SECRET));
  assert.equal(crypt.decrypt(row.client_secret_enc, 'youtube.client_secret'), SECRET);
  const auditRow = s.q.one("SELECT meta FROM audit_logs WHERE action = 'youtube.config' ORDER BY id DESC");
  assert.ok(!auditRow.meta.includes(SECRET));
  // client id only → secret kept
  assert.equal((await sa.put('/youtube/config', { client_id: '1234-mock.apps.googleusercontent.com' })).data.has_client_secret, true);
});

let state;
test('connect redirects to Google with state + PKCE (S256), offline access and the right scopes', async () => {
  const res = await noFollow(sa, '/youtube/connect');
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('location'));
  assert.equal(`${loc.origin}${loc.pathname}`, `${mockBase}/auth`);
  const p = loc.searchParams;
  assert.equal(p.get('client_id'), '1234-mock.apps.googleusercontent.com');
  assert.equal(p.get('redirect_uri'), `${s.origin}/api/v1/youtube/callback`);
  assert.equal(p.get('response_type'), 'code');
  assert.equal(p.get('access_type'), 'offline');
  assert.equal(p.get('prompt'), 'consent');
  assert.equal(p.get('code_challenge_method'), 'S256');
  assert.match(p.get('code_challenge'), /^[\w-]{43}$/);
  assert.ok(p.get('scope').includes('youtube.upload') && p.get('scope').includes('youtube.readonly'));
  assert.ok(p.get('state').length >= 40);
  assert.ok(!p.has('client_secret'));
  state = p.get('state');
  mock.challenge = p.get('code_challenge');
  const stored = s.q.one('SELECT state_hash, code_verifier_enc, expires_at FROM oauth_states');
  assert.notEqual(stored.state_hash, state, 'state stored hashed');
  assert.ok(Date.parse(stored.expires_at) - Date.now() <= 10 * 60_000 + 1000);
});

test('callback: bad state rejected; other users cannot use it; states are single use', async () => {
  const bad = await noFollow(sa, `/youtube/callback?code=good-code&state=${'x'.repeat(43)}`);
  assert.equal(bad.status, 302);
  assert.equal(bad.headers.get('location'), '/portal/admin/youtube.html?error=invalid_state');
  const anon = await fetch(`${s.base}/youtube/callback?code=good-code&state=${state}`, { redirect: 'manual' });
  assert.equal(anon.status, 302);
  assert.match(anon.headers.get('location'), /^\/portal\/login\.html/);
  const asAdmin = await noFollow(admin, `/youtube/callback?code=good-code&state=${state}`);
  assert.equal(asAdmin.headers.get('location'), '/portal/admin/youtube.html?error=forbidden');

  // an expired state is refused (and consumed)
  const r2 = new URL((await sa.get('/youtube/connect?format=json')).data.auth_url);
  s.q.run('UPDATE oauth_states SET expires_at = ?', new Date(Date.now() - 1000).toISOString());
  const expired = await noFollow(sa, `/youtube/callback?code=good-code&state=${r2.searchParams.get('state')}`);
  assert.equal(expired.headers.get('location'), '/portal/admin/youtube.html?error=invalid_state');
  assert.equal(s.q.one('SELECT COUNT(*) AS n FROM oauth_states').n, 0);
});

test('callback with a valid state stores encrypted tokens and the channel', async () => {
  const fresh = new URL((await sa.get('/youtube/connect?format=json')).data.auth_url);
  state = fresh.searchParams.get('state');
  mock.challenge = fresh.searchParams.get('code_challenge');
  const ok = await noFollow(sa, `/youtube/callback?code=good-code&state=${state}`);
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get('location'), '/portal/admin/youtube.html?connected=1');
  assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
  const replay = await noFollow(sa, `/youtube/callback?code=good-code&state=${state}`);
  assert.equal(replay.headers.get('location'), '/portal/admin/youtube.html?error=invalid_state');

  const st = (await sa.get('/youtube/status')).data;
  assert.equal(st.connected, true);
  assert.deepEqual(st.channel, { id: 'UCmockChannel', title: 'VIDYORA Classes', thumbnail_url: 'https://yt3.example/c.jpg' });
  const row = s.q.one('SELECT * FROM youtube_account WHERE id = 1');
  const dump = JSON.stringify(row);
  assert.ok(!dump.includes(REFRESH) && !dump.includes('ya29.mock-access-1'), 'tokens are not stored in plain text');
  assert.equal(crypt.decrypt(row.refresh_token_enc, 'youtube.refresh_token'), REFRESH);
  assert.ok(!JSON.stringify(st).includes('mock-access'));
  const logs = JSON.stringify(s.q.all('SELECT meta FROM audit_logs'));
  assert.ok(!logs.includes(REFRESH) && !logs.includes('good-code'));
});

test('publish requires recordings.publish, the full checklist, and a ready local file', async () => {
  const id = fileRecording();
  const body = { title: 'Laws of Motion – full class', description: 'NEET physics', privacy: 'public',
    checklist: { teacher_consent: true, no_student_personal_data: true, not_paid_content: true } };
  assert.equal((await teacher.post(`/recordings/${id}/youtube`, body)).status, 403);
  for (const k of Object.keys(body.checklist)) {
    const r = await admin.post(`/recordings/${id}/youtube`, { ...body, checklist: { ...body.checklist, [k]: false } });
    assert.equal(r.status, 400, k);
  }
  assert.equal((await admin.post(`/recordings/${id}/youtube`, { ...body, checklist: undefined })).status, 400);
  const ext = s.q.one("SELECT id FROM recordings WHERE source = 'external' ORDER BY id").id;
  assert.equal((await admin.post(`/recordings/${ext}/youtube`, body)).status, 409);
});

test('resumable upload happy path (with one retry + resume) → published, requester notified, public video listed', async () => {
  const id = fileRecording();
  mock.mode = 'flaky';
  const r = await admin.post(`/recordings/${id}/youtube`, { title: 'Laws of Motion – full class', description: 'NEET physics', privacy: 'public',
    checklist: { teacher_consent: true, no_student_personal_data: true, not_paid_content: true } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.data.youtube_status, 'queued');
  assert.equal((await admin.post(`/recordings/${id}/youtube`, { title: 'again', privacy: 'public',
    checklist: { teacher_consent: true, no_student_personal_data: true, not_paid_content: true } })).status, 409);
  await jobs.idle();
  const after = (await admin.get(`/recordings/${id}`)).data;
  assert.equal(after.youtube_status, 'published', after.youtube_error);
  assert.match(after.youtube_video_id, /^vid\d{8}$/);
  assert.equal(after.youtube_url, `https://www.youtube.com/watch?v=${after.youtube_video_id}`);
  assert.equal(mock.putCount, 2, 'first PUT failed with 503, the job resumed');
  const size = s.q.one('SELECT size_bytes FROM recordings WHERE id = ?', id).size_bytes;
  assert.equal(mock.uploads.at(-1).length, size);
  assert.equal(mock.lastMeta.meta.status.privacyStatus, 'public');
  assert.equal(mock.lastMeta.meta.snippet.title, 'Laws of Motion – full class');
  assert.ok((await admin.get('/notifications?limit=50')).data.some((n) => n.type === 'youtube_published'));

  // website only shows it once the recording itself is public
  assert.ok(!(await s.client().get('/public/videos')).data.some((v) => v.id === id));
  await admin.patch(`/recordings/${id}`, { visibility: 'public' });
  const pub = await s.client().get('/public/videos');
  const v = pub.data.find((x) => x.id === id);
  assert.ok(v);
  assert.deepEqual(Object.keys(v).sort(), ['category_slug', 'course_title', 'description', 'id', 'published_at', 'subject_name', 'title', 'youtube_video_id']);
  assert.ok(!/@|file_path|created_by|uploads\//.test(pub.text));
});

test('access token refresh, upload failure → failed + notification', async () => {
  s.q.run('UPDATE youtube_account SET access_token_expires_at = ?', new Date(Date.now() - 1000).toISOString());
  mock.mode = 'fatal';
  const id = fileRecording();
  const r = await admin.post(`/recordings/${id}/youtube`, { title: 'Will fail', privacy: 'unlisted',
    checklist: { teacher_consent: true, no_student_personal_data: true, not_paid_content: true } });
  assert.equal(r.status, 202);
  await jobs.idle();
  assert.equal(mock.refreshes, 1, 'expired access token was refreshed');
  const row = s.q.one('SELECT youtube_status, youtube_error, youtube_video_id FROM recordings WHERE id = ?', id);
  assert.equal(row.youtube_status, 'failed');
  assert.match(row.youtube_error, /exceeded/);
  assert.equal(row.youtube_video_id, null);
  assert.ok((await admin.get('/notifications?limit=50')).data.some((n) => n.type === 'youtube_failed'));
  assert.ok(!(await s.client().get('/public/videos')).data.some((x) => x.id === id));
  // a failed upload can be retried
  mock.mode = 'ok';
  assert.equal((await admin.post(`/recordings/${id}/youtube`, { title: 'Retry', privacy: 'unlisted',
    checklist: { teacher_consent: true, no_student_personal_data: true, not_paid_content: true } })).status, 202);
  await jobs.idle();
  assert.equal(s.q.one('SELECT youtube_status FROM recordings WHERE id = ?', id).youtube_status, 'published');
});

test('a stalled upload (no progress) is aborted after YOUTUBE_STALL_MS and resumed, not held for hours', async () => {
  process.env.YOUTUBE_STALL_MS = '300';
  mock.mode = 'stall';
  mock.stalled = false;
  try {
    const fd = new FormData();
    fd.append('batch_id', String(s.q.batchId('NEET 2027 – Batch A')));
    fd.append('title', 'Stall test lesson');
    const webm = (await import('node:fs')).readFileSync(new URL('../src/db/fixtures/sample-lesson.webm', import.meta.url));
    fd.append('file', new Blob([webm], { type: 'video/webm' }), 'lesson.webm');
    const up = await admin.post('/recordings/upload', fd);
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const { id } = up.data;
    const t0 = Date.now();
    assert.equal((await admin.post(`/recordings/${id}/youtube`, { title: 'Stalls once', privacy: 'private',
      checklist: { teacher_consent: true, no_student_personal_data: true, not_paid_content: true } })).status, 202);
    await jobs.idle();
    assert.ok(mock.stalled, 'first PUT stalled');
    assert.ok(Date.now() - t0 < 10_000, 'the queue was not held');
    const row = s.q.one('SELECT youtube_status, youtube_error FROM recordings WHERE id = ?', id);
    assert.equal(row.youtube_status, 'published', row.youtube_error);
  } finally {
    delete process.env.YOUTUBE_STALL_MS;
    mock.mode = 'ok';
  }
});

test('disconnect revokes at Google and deletes tokens', async () => {
  const r = await sa.post('/youtube/disconnect');
  assert.equal(r.status, 200);
  assert.equal(r.data.connected, false);
  assert.equal(r.data.revoked, true);
  assert.deepEqual(mock.revoked, [REFRESH]);
  const row = s.q.one('SELECT refresh_token_enc, access_token_enc, channel_id FROM youtube_account WHERE id = 1');
  assert.deepEqual({ ...row }, { refresh_token_enc: null, access_token_enc: null, channel_id: null });
  assert.equal((await sa.get('/youtube/status')).data.configured, true);
  const id = s.q.one("SELECT id FROM recordings WHERE file_path IS NOT NULL AND youtube_status = 'published' ORDER BY id").id;
  s.q.run('UPDATE recordings SET youtube_status = NULL, youtube_video_id = NULL WHERE id = ?', id);
  assert.equal((await admin.post(`/recordings/${id}/youtube`, { title: 'No channel', privacy: 'private',
    checklist: { teacher_consent: true, no_student_personal_data: true, not_paid_content: true } })).status, 409);
  for (const a of ['youtube.connect', 'youtube.disconnect', 'recording.publish']) assert.ok(s.q.one('SELECT 1 AS x FROM audit_logs WHERE action = ?', a), a);
});
