// AI study assistant ENABLED end to end, on a second isolated server whose ANTHROPIC_BASE_URL points at a local
// mock of the Messages API (never the real API; same mock shape as backend/test/ai.test.js). The same server runs
// WITHOUT DEV_RESET_LINKS (and with development request logging), so it also checks the production-like
// forgot-password flow, the login lockout and that request logs carry no secrets.
//  · streaming render (partial text + Stop while streaming), "AI-generated" label, done.content replaces a refusal
//  · "Ask my teacher" → doubt for the teacher (labelled AI-generated)
//  · admin AI page: daily limit → student sees the limit message; switch off → disabled state; key never exposed
//  · forgot password: no reset link in the UI or the server log · login lockout after 5 failures
import http from 'node:http';
import fs from 'node:fs';
import { once } from 'node:events';
import {
  assert, eq, includes, noErrors, waitText, textOf, fill, waitToast, confirmModal, settled, sleep, EXPECTED_HTTP,
} from '../lib/harness.js';

const FAKE_KEY = 'sk-ant-e2e-mock-0000000000000000000000';
const EXPECTED_429 = /Failed to load resource: the server responded with a status of 429/;
const EXPECTED_503 = /Failed to load resource: the server responded with a status of 503/;

function startMock() {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const body = JSON.parse(raw || '{}');
      requests.push({ url: req.url, headers: req.headers, body });
      if (req.headers['x-api-key'] !== FAKE_KEY && req.headers.authorization !== `Bearer ${FAKE_KEY}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } }));
        return;
      }
      const last = body.messages.at(-1);
      const text = typeof last.content === 'string' ? last.content : last.content.map((b) => b.text || '').join('');
      const refuse = text.includes('REFUSE');
      const chunks = refuse ? ['Partial text that must not be kept'] : ['**Velocity** is ', 'the rate of change ', 'of displacement.', ' <img src=x onerror=alert(1)>'];
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_mock' });
      const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', { message: { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 50, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      for (const t of chunks) {
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: t } });
        await sleep(700); // slow enough for the UI to show partial text + Stop
      }
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: refuse ? 'refusal' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
      send('message_stop', {});
      res.end();
    });
  });
  srv.listen(0, '127.0.0.1');
  return { srv, requests };
}

export default async function ai(suite, ctx0) {
  suite.area('AI (enabled) + prod-like auth');
  const mock = startMock();
  await once(mock.srv, 'listening');
  const alt = await ctx0.startServer('ai', {
    ANTHROPIC_API_KEY: FAKE_KEY,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.srv.address().port}`,
    DEV_RESET_LINKS: '0',
    NODE_ENV: 'development', // request logging on, so the log checks below see every request path
  });
  const ctx = ctx0.forServer(alt);
  console.log(`      (second isolated server ${alt.origin}, mock Claude API on ${mock.srv.address().port})`);

  try {
    const tApi = await ctx.ApiClient.as('teacher@vidyora.local');
    const sApi = await ctx.ApiClient.as('student@vidyora.local');
    const tBatches = (await tApi.get('/batches?limit=100')).data;
    const sCourses = (await sApi.get('/student/courses')).data;
    const shared = tBatches.find((b) => sCourses.some((s) => String(s.batch_id) === String(b.id)));
    assert(shared, 'teacher and student share a batch');
    const responses = [];
    const student = await ctx.session('student');
    student.on('response', async (r) => { if (r.url().includes('/api/')) responses.push(await r.text().catch(() => '')); });
    const allowed = [EXPECTED_HTTP, EXPECTED_429, EXPECTED_503];

    await suite.test('student asks a question: streamed answer renders progressively, labelled AI-generated, escaped', async () => {
      await ctx.goto(student, '/portal/ai.html');
      await student.waitForSelector('#ai-input');
      await student.waitForSelector('#ai-course');
      await student.select('#ai-course', String(shared.course_id));
      await student.type('#ai-input', 'What is velocity?');
      await student.click('#ai-send');
      // partial text while streaming, with Stop visible
      await waitText(student, '.ai-msg--ai', 'Velocity', { timeout: 10000 });
      const mid = await student.evaluate(() => ({
        stop: !document.querySelector('#ai-stop').hidden,
        text: document.querySelector('.ai-msg--ai .ai-msg__bubble').textContent,
      }));
      assert(mid.stop, 'Stop button visible while streaming');
      assert(!mid.text.includes('of displacement'), `answer still streaming (${mid.text})`);
      await waitText(student, '.ai-msg--ai', 'of displacement.', { timeout: 15000 });
      await student.waitForFunction(() => document.querySelector('#ai-stop').hidden && !document.querySelector('#ai-send').hidden);
      const msg = await student.evaluate(() => {
        const m = document.querySelector('.ai-msg--ai');
        return { label: m.querySelector('.ai-label')?.textContent || '', strong: !!m.querySelector('.ai-msg__bubble strong'), img: !!m.querySelector('img') };
      });
      includes(msg.label, 'AI-generated');
      assert(msg.strong, 'markdown-lite bold rendered');
      assert(!msg.img, 'HTML in the answer is escaped (no <img> element)');
      // conversation listed + usage meter updated
      await waitText(student, '#ai-conv-list', 'What is velocity?');
      await waitText(student, '#ai-usage', '1 of 20');
      // nothing personal sent to Claude
      const req = mock.requests.at(-1);
      assert(!JSON.stringify(req.body).includes('student@vidyora.local'), 'no e-mail sent to the model');
      noErrors(student, allowed);
    });

    await suite.test('a declined answer: done.content replaces the streamed text', async () => {
      await student.type('#ai-input', 'REFUSE this please');
      await student.click('#ai-send');
      await waitText(student, '.ai-msg--ai:last-of-type', 'rephrase it as a study question', { timeout: 15000 });
      const last = await textOf(student, '.ai-msg--ai:last-of-type');
      assert(!last.includes('Partial text that must not be kept'), 'partial refused text discarded');
      noErrors(student, allowed);
    });

    await suite.test('"Ask my teacher" escalates to a doubt that the teacher sees', async () => {
      await student.evaluate(() => document.querySelector('.ai-msg--ai [data-escalate]').click());
      await confirmModal(student);
      await waitToast(student, 'Sent to your teacher');
      await waitText(student, '.ai-msg--ai', 'Sent to your teacher');
      const teacher = await ctx.session('teacher');
      await ctx.goto(teacher, '/portal/teacher/doubts.html');
      await settled(teacher);
      await waitText(teacher, '#list', 'What is velocity?');
      includes(await textOf(teacher, '#list'), 'AI-generated');
      noErrors(teacher, [EXPECTED_HTTP]);
      await teacher.closeAll();
      noErrors(student, allowed);
    });

    const admin = await ctx.session('super'); // ai.manage is a super-admin permission
    await suite.test('admin daily limit → student sees the limit; server refuses with 429', async () => {
      await ctx.goto(admin, '/portal/admin/ai.html');
      await admin.waitForSelector('#ai-form [name="ai_daily_limit_student"]');
      const html = await admin.content();
      assert(!html.includes(FAKE_KEY), 'API key not on the admin page');
      await fill(admin, 'ai_daily_limit_student', '2', '#ai-form');
      await admin.$eval('#ai-form [type="submit"]', (b) => b.click());
      await waitToast(admin, 'AI settings saved');
      await ctx.goto(student, '/portal/ai.html');
      await settled(student);
      await waitText(student, '#ai-usage', 'Daily limit reached');
      await student.waitForSelector('#ai-input');
      await student.type('#ai-input', 'One more question');
      await student.click('#ai-send');
      await waitToast(student, 'reached today');
      const r = await sApi.post('/ai/conversations', {});
      const conv = r.data;
      const m = await sApi.post(`/ai/conversations/${conv.id}/messages`, { content: 'x' });
      eq(m.status, 429, 'API refuses over the limit');
      noErrors(student, allowed);
      noErrors(admin, [EXPECTED_HTTP]);
    });

    await suite.test('admin switches the assistant off → students see the disabled state', async () => {
      await ctx.goto(admin, '/portal/admin/ai.html');
      await admin.waitForSelector('#ai-form [name="ai_enabled"]');
      await fill(admin, 'ai_enabled', false, '#ai-form');
      await fill(admin, 'ai_daily_limit_student', '20', '#ai-form');
      await admin.$eval('#ai-form [type="submit"]', (b) => b.click());
      await waitToast(admin, 'switched off');
      await ctx.goto(student, '/portal/ai.html');
      await settled(student);
      await waitText(student, '#main', 'AI assistant is not switched on yet');
      eq((await sApi.post('/ai/conversations', {})).status, 503, 'API: AI_DISABLED');
      // back on
      await ctx.goto(admin, '/portal/admin/ai.html');
      await admin.waitForSelector('#ai-form [name="ai_enabled"]');
      await fill(admin, 'ai_enabled', true, '#ai-form');
      await admin.$eval('#ai-form [type="submit"]', (b) => b.click());
      await waitToast(admin, 'switched on');
      noErrors(student, allowed);
      noErrors(admin, [EXPECTED_HTTP]);
    });

    await suite.test('the API key never reaches a browser and is never logged', async () => {
      assert(!responses.some((b) => b.includes(FAKE_KEY) || b.includes('sk-ant-')), 'no key in any API response the student received');
      const log = fs.readFileSync(alt.logFile, 'utf8');
      assert(!log.includes(FAKE_KEY), 'no key in the server log');
      const ls = await student.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
      assert(!ls.includes('sk-ant') && !/eyJ[\w-]+\.[\w-]+\./.test(ls), 'no key/JWT in web storage');
    });
    await admin.closeAll();
    await student.closeAll();

    await suite.test('forgot password without DEV_RESET_LINKS: no link in the UI, response or server log', async () => {
      const page = await ctx.newPage({ width: 360, height: 800 });
      let body = '';
      page.on('response', async (r) => { if (r.url().includes('/forgot-password')) body = await r.text().catch(() => ''); });
      await ctx.goto(page, '/portal/forgot-password.html');
      await page.type('#forgot-form [name="email"]', 'student@vidyora.local');
      await page.click('#forgot-form [type="submit"]');
      await waitText(page, '#done', 'Request received');
      assert(!(await page.$('#done a[href*="reset-password"]')), 'no reset link shown');
      assert(body && !body.includes('reset') && !body.includes('token'), `no link/token in the response (${body})`);
      // unknown e-mail gets the same answer (no enumeration)
      const other = await (await fetch(ctx.url('/api/v1/auth/forgot-password'), { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ctx.origin }, body: JSON.stringify({ email: 'nobody@nowhere.example' }) })).text();
      eq(other, body, 'same response for an unknown e-mail');
      await sleep(300);
      const log = fs.readFileSync(alt.logFile, 'utf8');
      assert(!/reset-password\.html\?token=|token=[A-Za-z0-9_-]{16,}/.test(log), 'reset link not logged');
      noErrors(page, []);
      await page.closeAll();
    });

    await suite.test('login lockout: after 5 wrong passwords even the right one is refused with a clear message', async () => {
      const a = await ctx.ApiClient.as('admin@vidyora.local');
      const email = `qa.lock.${Date.now().toString(36)}@example.in`;
      const u = await a.post('/users', { name: 'Qa Lockout', email, phone: '9811111111', password: 'QaLock#2026', role: 'student' });
      eq(u.status, 201, 'create user');
      const page = await ctx.newPage();
      for (let i = 0; i < 5; i++) {
        await ctx.goto(page, '/portal/login.html');
        await page.type('#login-form [name="email"]', email);
        await page.type('#login-form [name="password"]', `Wrong#${i}xyz`);
        await page.click('#login-form [type="submit"]');
        await page.waitForFunction(() => /Invalid email or password|Too many failed/.test(document.querySelector('#login-form').textContent), { timeout: 10000 });
      }
      await ctx.goto(page, '/portal/login.html');
      await page.type('#login-form [name="email"]', email);
      await page.type('#login-form [name="password"]', 'QaLock#2026');
      await page.click('#login-form [type="submit"]');
      await waitText(page, '#login-form', 'Too many failed login attempts');
      assert(page.url().includes('/login.html'), 'still on login');
      noErrors(page, [EXPECTED_HTTP, EXPECTED_429]);
      await page.closeAll();
    });
    await suite.test('development request log: paths only — no passwords, tokens, cookies, keys or reset links', async () => {
      const log = fs.readFileSync(alt.logFile, 'utf8');
      assert(/\/api\/v1\/auth\/login/.test(log), 'request logging is on (sanity)');
      const bad = [
        [/Vidyora@123|QaLock#2026|Wrong#\d/, 'a password'],
        [/eyJ[\w-]{10,}\.[\w-]{10,}\./, 'a JWT'],
        [/vid_token=/, 'the session cookie'],
        [/token=[\w-]{16,}/, 'a reset token'],
        [/sk-ant-/, 'an API key'],
      ].filter(([re]) => re.test(log)).map(([, what]) => what);
      assert(!bad.length, `server log contains ${bad.join(', ')}`);
    });
  } finally {
    await alt.stop();
    mock.srv.close();
  }
}
