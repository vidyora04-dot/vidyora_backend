// Security / data-leak sweep through the real UI + API (runs last, on data created by every earlier spec):
//  · every student page (two different students): no other student's e-mail/phone in any API response or the DOM
//  · teacher pages: student contacts only for students of the teacher's own batches
//  · public website + public API (logged out): no e-mails/phones of users, no meeting links, no file paths
//  · protected files (materials, assignment attachments, submissions, doubt images/answers, recordings):
//    logged out → refused; non-enrolled student → refused; another student → refused for personal files
//  · served files: nosniff + CSP sandbox + no-store; pages: frame-ancestors / X-Frame-Options
//  · no JWT/secret in web storage or readable cookies; httpOnly session cookie
//  · the isolated server log has no passwords, tokens, cookies or reset links
import fs from 'node:fs';
import { assert, eq, settled, sleep, PASSWORD, USERS, EXPECTED_HTTP, noErrors } from '../lib/harness.js';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const digits = (s) => String(s || '').replace(/\D/g, '').slice(-10);

const STUDENT_PAGES = [
  '/portal/student/index.html', '/portal/student/courses.html', '/portal/student/timetable.html', '/portal/student/materials.html',
  '/portal/student/assignments.html?tab=all', '/portal/student/tests.html', '/portal/student/doubts.html', '/portal/student/progress.html',
  '/portal/student/attendance.html', '/portal/student/recordings.html', '/portal/notifications.html', '/portal/profile.html', '/portal/ai.html',
];
const TEACHER_PAGES = [
  '/portal/teacher/index.html', '/portal/teacher/batches.html', '/portal/teacher/classes.html', '/portal/teacher/materials.html',
  '/portal/teacher/assignments.html', '/portal/teacher/tests.html', '/portal/teacher/doubts.html', '/portal/teacher/recordings.html',
  '/portal/teacher/announcements.html', '/portal/notifications.html',
];
const PUBLIC_PAGES = ['/', '/courses/', '/teachers.html', '/free-sessions.html', '/videos.html', '/about.html', '/contact.html', '/demo.html', '/privacy.html'];

/** Visit pages in one session, collecting every /api/ response body + the rendered text. */
async function crawl(ctx, page, pages) {
  const bodies = [];
  const onRes = async (r) => {
    if (!r.url().includes('/api/')) return;
    const ct = r.headers()['content-type'] || '';
    if (!/json|text|calendar|csv/.test(ct)) return;
    bodies.push({ url: r.url(), text: await r.text().catch(() => '') });
  };
  page.on('response', onRes);
  const dom = [];
  for (const p of pages) {
    await ctx.goto(page, p);
    await settled(page);
    // open any detail views that load more data (doubt threads, drawers) are rendered inline in lists already
    dom.push({ url: p, text: await page.evaluate(() => document.documentElement.outerHTML) });
  }
  await sleep(300);
  page.off('response', onRes);
  return [...bodies, ...dom];
}

function findLeaks(chunks, { emails = new Set(), phones = new Set() }, allowedEmails = new Set()) {
  const leaks = [];
  for (const c of chunks) {
    for (const m of c.text.match(EMAIL_RE) || []) {
      const e = m.toLowerCase();
      if (emails.has(e) && !allowedEmails.has(e)) leaks.push(`${e} in ${c.url}`);
    }
    const d = c.text.replace(/[\s-]/g, '');
    for (const ph of phones) if (ph.length >= 10 && d.includes(ph)) leaks.push(`phone …${ph.slice(-4)} in ${c.url}`);
  }
  return [...new Set(leaks)];
}

export default async function security(suite, ctx) {
  suite.area('Security sweep');
  const su = await ctx.ApiClient.as(USERS.super);
  const students = [];
  for (let page = 1; page <= 20; page++) {
    const r = await su.get(`/users?role=student&limit=100&page=${page}`);
    students.push(...r.data);
    if (r.data.length < 100) break;
  }
  const studentEmails = new Set(students.map((s) => String(s.email).toLowerCase()));
  const phoneOf = new Map(students.filter((s) => s.phone).map((s) => [String(s.email).toLowerCase(), digits(s.phone)]));
  assert(students.length >= 5, 'seed has students');

  const tApi = await ctx.ApiClient.as(USERS.teacher);
  const tBatches = (await tApi.get('/batches?limit=100')).data;
  const sApi = await ctx.ApiClient.as(USERS.student);
  const sCourses = (await sApi.get('/student/courses')).data;
  const shared = tBatches.find((b) => sCourses.some((s) => String(s.batch_id) === String(b.id)));
  const sharedDetail = (await su.get(`/batches/${shared.id}`)).data;
  const peer = (sharedDetail.students || []).find((s) => s.email !== USERS.student && (s.status || 'active') === 'active' && /@example\.in$/.test(s.email));
  assert(peer, 'another seeded student in the shared batch');

  await suite.test('students never see another student\'s e-mail or phone (every student page, two students)', async () => {
    for (const email of [USERS.student, peer.email]) {
      const page = await ctx.session(email);
      const chunks = await crawl(ctx, page, STUDENT_PAGES);
      const others = new Set([...studentEmails].filter((e) => e !== email.toLowerCase()));
      const phones = new Set([...phoneOf].filter(([e]) => e !== email.toLowerCase()).map(([, p]) => p));
      const leaks = findLeaks(chunks, { emails: others, phones });
      assert(!leaks.length, `${email} sees: ${leaks.slice(0, 8).join('; ')}`);
      noErrors(page, [EXPECTED_HTTP, /status of 503/]);
      await page.closeAll();
    }
  });

  await suite.test('teacher sees contact details only for students in own batches', async () => {
    const own = new Set();
    for (const b of tBatches) {
      const d = (await su.get(`/batches/${b.id}`)).data;
      (d.students || []).forEach((s) => own.add(String(s.email).toLowerCase()));
    }
    const page = await ctx.session('teacher');
    const chunks = await crawl(ctx, page, TEACHER_PAGES);
    const others = new Set([...studentEmails].filter((e) => !own.has(e)));
    const phones = new Set([...phoneOf].filter(([e]) => !own.has(e)).map(([, p]) => p));
    const leaks = findLeaks(chunks, { emails: others, phones });
    assert(!leaks.length, `teacher sees non-own students: ${leaks.slice(0, 8).join('; ')}`);
    await page.closeAll();
  });

  await suite.test('public website + public API (logged out) expose no user contacts, meeting links or file paths', async () => {
    const page = await ctx.newPage();
    const chunks = await crawl(ctx, page, PUBLIC_PAGES);
    for (const p of ['/public/settings', '/public/teachers', '/public/videos', '/public/free-sessions', '/public/courses', '/public/categories']) {
      const r = await fetch(ctx.url(`/api/v1${p}`));
      chunks.push({ url: p, text: await r.text() });
    }
    const staff = [];
    for (const role of ['teacher', 'admin', 'super_admin']) staff.push(...(await su.get(`/users?role=${role}&limit=100`)).data);
    const all = new Set([...studentEmails, ...staff.map((u) => String(u.email).toLowerCase())]);
    const phones = new Set([...phoneOf.values(), ...staff.filter((u) => u.phone).map((u) => digits(u.phone))]);
    const leaks = findLeaks(chunks, { emails: all, phones });
    assert(!leaks.length, `public leaks: ${leaks.slice(0, 8).join('; ')}`);
    const apiText = chunks.filter((c) => c.url.startsWith('/public') || c.url.includes('/api/')).map((c) => c.text).join('\n');
    assert(!/meet\.jit\.si|meeting_url|zoom\.us|uploads\/|file_path|password|token/i.test(apiText), 'no meeting links / file paths / secrets in public API');
    await page.closeAll();
  });

  // Collect every protected file URL that exists after the earlier specs.
  const fileUrls = [];
  const collect = (obj, meta) => {
    if (!obj || typeof obj !== 'object') return;
    for (const v of Object.values(obj)) {
      if (typeof v === 'string' && /^\/api\/v1\/.+\/(file|attachment|answer-attachment|stream)(\?|$)/.test(v)) fileUrls.push({ url: v, ...meta });
      else if (typeof v === 'object') collect(v, meta);
    }
  };
  collect((await su.get('/materials?limit=100')).data, { kind: 'material' });
  const assignments = (await su.get('/assignments?limit=100')).data;
  collect(assignments, { kind: 'assignment' });
  for (const a of assignments.filter((x) => x.submission_count)) {
    for (const s of (await su.get(`/assignments/${a.id}/submissions`)).data.submissions || []) {
      if (s.submission) collect(s.submission, { kind: 'submission', owner: s.student_id ?? s.id, ownerEmail: s.email });
    }
  }
  for (const d of (await su.get('/doubts?limit=100')).data) collect(d, { kind: 'doubt', owner: d.student_id, ownerEmail: d.student_email });
  collect((await su.get('/recordings?limit=100')).data, { kind: 'recording' });

  await suite.test('protected files: logged out and non-enrolled students are refused; personal files stay private', async () => {
    const kinds = new Set(fileUrls.map((f) => f.kind));
    // Uploaded materials come from admin.js / teacher.js; the rest from v3.js / seed — all present in a full run.
    const missing = ['material', 'assignment', 'submission', 'doubt', 'recording'].filter((k) => !kinds.has(k));
    if (missing.length) console.log(`      (no ${missing.join(', ')} file to test — run the full suite for complete coverage)`);
    assert(fileUrls.length >= 3, `protected files to test: ${fileUrls.length}`);
    const count = {};
    fileUrls.forEach((f) => { count[f.kind] = (count[f.kind] || 0) + 1; });
    console.log(`      (checking ${fileUrls.length} protected file URLs: ${JSON.stringify(count)})`);
    const outsiderEmail = `qa.outsider.${Date.now().toString(36)}@example.in`;
    const mk = await su.post('/users', { name: 'Qa Outsider', email: outsiderEmail, phone: '9800000001', password: 'QaOutside#2026', role: 'student' });
    eq(mk.status, 201, 'create outsider');
    const outsider = await ctx.ApiClient.as(outsiderEmail, 'QaOutside#2026');
    const peerApi = await ctx.ApiClient.as(peer.email);
    const peerId = (await peerApi.get('/auth/me')).data.id;
    const problems = [];
    for (const f of fileUrls) {
      const anon = await fetch(ctx.url(f.url));
      if (![401, 403, 404].includes(anon.status)) problems.push(`anon ${anon.status} ${f.kind} ${f.url}`);
      const o = await fetch(ctx.url(f.url), { headers: { Cookie: outsider.cookie } });
      if (![403, 404].includes(o.status)) problems.push(`outsider ${o.status} ${f.kind} ${f.url}`);
      if ((f.kind === 'submission' || f.kind === 'doubt') && f.owner !== peerId && f.ownerEmail !== peer.email) {
        const p = await fetch(ctx.url(f.url), { headers: { Cookie: peerApi.cookie } });
        if (![403, 404].includes(p.status)) problems.push(`other student ${p.status} ${f.kind} ${f.url}`);
      }
      const ok = await fetch(ctx.url(f.url), { headers: { Cookie: su.cookie, Range: 'bytes=0-15' } });
      if (![200, 206].includes(ok.status)) problems.push(`super admin ${ok.status} ${f.kind} ${f.url}`);
      else {
        const h = ok.headers;
        if (h.get('x-content-type-options') !== 'nosniff') problems.push(`no nosniff on ${f.url}`);
        if (!/sandbox/.test(h.get('content-security-policy') || '')) problems.push(`no CSP sandbox on ${f.url}`);
        if (!/no-store/.test(h.get('cache-control') || '')) problems.push(`cacheable file ${f.url}`);
      }
      await ok.arrayBuffer().catch(() => {});
    }
    assert(!problems.length, problems.slice(0, 10).join('\n'));
  });

  await suite.test('students are refused on staff/other-user endpoints (API)', async () => {
    const sid = (await sApi.get('/auth/me')).data.id;
    const peerId = (await (await ctx.ApiClient.as(peer.email)).get('/auth/me')).data.id;
    const probes = [
      '/users', `/users/${peerId}`, `/users/${peerId}/progress`, `/batches/${shared.id}`, `/batches/${shared.id}/progress`, '/doubts',
      '/enquiries', '/audit-logs', '/exports/users.csv', `/exports/attendance.csv?batch_id=${shared.id}`, '/dashboard/admin', '/dashboard/teacher',
      '/settings', '/roles', '/ai/usage', '/ai/settings', '/recordings/storage', '/youtube/status',
    ];
    const bad = [];
    for (const p of probes) {
      const r = await sApi.get(p);
      if (![401, 403, 404].includes(r.status)) bad.push(`${p} → ${r.status}`);
    }
    // another student's AI conversation / doubt / submission is never reachable
    const peerApi = await ctx.ApiClient.as(peer.email);
    const conv = await peerApi.post('/ai/conversations', {});
    if (conv.status === 201) {
      const r = await sApi.get(`/ai/conversations/${conv.data.id}`);
      if (r.status !== 404 && r.status !== 503) bad.push(`peer AI conversation → ${r.status}`);
    }
    assert(sid !== peerId);
    assert(!bad.length, bad.join(', '));
  });

  await suite.test('pages refuse framing; session cookie is httpOnly; no JWT/secrets in web storage', async () => {
    for (const p of ['/', '/portal/login.html', '/portal/student/index.html']) {
      const r = await fetch(ctx.url(p));
      assert(/frame-ancestors 'none'/.test(r.headers.get('content-security-policy') || ''), `frame-ancestors on ${p}`);
      eq(r.headers.get('x-frame-options'), 'DENY', `X-Frame-Options on ${p}`);
    }
    const login = await fetch(ctx.url('/api/v1/auth/login'), { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ctx.origin }, body: JSON.stringify({ email: USERS.student, password: PASSWORD }) });
    const cookie = login.headers.get('set-cookie') || '';
    assert(/HttpOnly/i.test(cookie) && /SameSite=Lax|SameSite=Strict/i.test(cookie), `session cookie flags: ${cookie.replace(/=[^;]+/, '=…')}`);
    const body = await login.text();
    assert(!/eyJ[\w-]+\.[\w-]+\./.test(body) && !/password_hash/.test(body), 'login response carries no token/hash');
    for (const role of ['student', 'teacher', 'admin', 'super']) {
      const page = await ctx.session(role);
      await ctx.goto(page, '/portal/profile.html');
      const st = await page.evaluate(() => ({ store: JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }), cookie: document.cookie }));
      assert(!/eyJ[\w-]+\.[\w-]+\./.test(st.store + st.cookie), `${role}: JWT readable by scripts`);
      assert(!/vid_token/.test(st.cookie), `${role}: session cookie readable by scripts`);
      assert(!/password|sk-ant-|secret/i.test(st.store), `${role}: secrets in web storage`);
      await page.closeAll();
    }
  });

  await suite.test('frontend bundles contain no secrets', async () => {
    const roots = ['website', 'portal'].map((d) => new URL(`../../${d}/`, import.meta.url));
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = new URL(e.name + (e.isDirectory() ? '/' : ''), dir);
        if (e.isDirectory()) walk(p);
        else if (/\.(js|html|json|webmanifest|css)$/.test(e.name)) {
          const t = fs.readFileSync(p, 'utf8');
          if (/sk-ant-[A-Za-z0-9]|JWT_SECRET\s*=|APP_ENCRYPTION_KEY\s*=|-----BEGIN [A-Z ]*PRIVATE KEY|GOCSPX-[\w-]{10,}|AIza[0-9A-Za-z_-]{20}/.test(t)) hits.push(p.pathname);
        }
      }
    };
    roots.forEach(walk);
    assert(!hits.length, `secrets in: ${hits.join(', ')}`);
  });

  await suite.test('server log has no passwords, tokens, cookies or reset links', async () => {
    const log = fs.readFileSync(ctx.server.logFile, 'utf8');
    const bad = [
      [/Vidyora@123|QaStudent#2026|QaReset#2026|QaFinal#2026|QaAdmin#2026|QaOutside#2026/, 'a password'],
      [/eyJ[\w-]{10,}\.[\w-]{10,}\./, 'a JWT'],
      [/vid_token=/, 'the session cookie'],
      [/reset-password\.html\?token=|[?&]token=[\w-]{16,}/, 'a reset link/token'],
      [/[?&]code=[\w/-]{10,}/, 'an OAuth code'],
      [/sk-ant-/, 'an API key'],
    ].filter(([re]) => re.test(log)).map(([, what]) => what);
    assert(!bad.length, `server log contains ${bad.join(', ')}`);
  });
}
