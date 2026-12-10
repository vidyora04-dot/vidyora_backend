// §38 Meeting integrations (Zoom / Google Meet / Microsoft Teams) end to end, against the local provider mock
// (backend/test/mocks/meeting-providers.js) on an OWN isolated server with the integrations scheduler on:
//  - class form before anything is connected: Zoom / Meet / Teams disabled "(not connected)"
//  - super admin: Zoom + Teams credentials through the UI → Save → Test connection → Connected; Google Meet client
//    id/secret → Connect → (simulated consent) → back with "connected"; secrets never in the page / API after reload
//  - admin (no settings.manage): no menu entry, 403 page, 403 API; 360 px without horizontal overflow
//  - teacher schedules a Zoom class in the form → "Creating meeting…" → "Meeting ready" (poll) → Start as host opens
//    the mock start_url; student timetable "on Zoom" + Join → the Zoom join_url (inside the window only)
//  - cancelling a class deletes the meeting at the mock
//  - after the class: mock recording + "Check now" → "Recording imported" → the recording plays
//  - participation modal: provider report + "Mark present from meeting report" marks the matched student
//  - class titles with an XSS payload render as text everywhere
import {
  assert, eq, includes, sleep, settled, tap, fill, submitModal, waitModalClosed, waitToast, waitText, textOf, confirmModal,
  clickInRow, noErrors, EXPECTED_HTTP, USERS, istInput, AssertionError,
} from '../lib/harness.js';

const XSS = '<img src=x onerror=alert(1)>';
const NEET = 'NEET 2027 – Batch A'; // teacher@ teaches it; student@ (Rohan Gupta) + aditya.singh@example.in are enrolled

const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const injected = (page) => page.evaluate(() => [...document.querySelectorAll('img')].filter((i) => i.getAttribute('src') === 'x' || i.hasAttribute('onerror')).length);
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function waitFor(fn, { timeout = 30000, every = 500, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(every);
  }
  throw new AssertionError(`timed out waiting for ${what}`);
}

export default async function integrations(suite, ctx0) {
  suite.area('Meeting integrations');
  // Imported here (not at the top) so a missing mock fails only this spec, never the whole run's import.
  const { startProviderMock } = await import('../../backend/test/mocks/meeting-providers.js');
  const mock = await startProviderMock();
  try {
    const srv = await ctx0.startServer('integrations', { ...mock.env, INTEGRATIONS_SCHEDULER: '1' });
    const ctx = ctx0.forServer(srv);
    console.log(`      (isolated server ${srv.origin}, provider mock ${mock.base})`);
    await run(suite, ctx, mock);
  } finally {
    await mock.close();
  }
}

/** A meeting of the mock by provider + external id, whatever container the mock uses (Map / object / array). */
function mockMeeting(mock, provider, id) {
  const st = mock.state && mock.state[provider];
  if (!st) return undefined;
  const box = st.meetings !== undefined ? st.meetings : st;
  if (box instanceof Map) return box.get(String(id)) ?? box.get(Number(id)) ?? box.get(id);
  if (Array.isArray(box)) return box.find((m) => String(m.id ?? m.external_id) === String(id));
  if (box && typeof box === 'object') return box[id];
  return undefined;
}
const mockDeleted = (m) => !m || m.deleted === true || m.status === 'deleted' || !!m.deleted_at;

async function run(suite, ctx, mock) {
  const stamp = Date.now().toString(36);
  const su = await ctx.ApiClient.as(USERS.super);
  const tApi = await ctx.ApiClient.as(USERS.teacher);
  const ok = (r, what) => { assert(r.status >= 200 && r.status < 300, `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.data; };
  const neet = ok(await tApi.get('/batches?limit=100'), 'batches').find((b) => b.name === NEET);
  assert(neet, 'teacher has the NEET batch');
  const C = mock.creds;
  const S = {};
  // there is no GET /classes/:id — find the row in the list (3 days back covers every class made here)
  const classRow = async (id) => {
    const rows = ok(await tApi.get(`/classes?limit=100&from=${encodeURIComponent(new Date(Date.now() - 3 * 86400e3).toISOString())}`), 'classes');
    const row = rows.find((c) => String(c.id) === String(id));
    assert(row, `class ${id} in the list`);
    return row;
  };
  const waitMeeting = (id, status = 'ready') => waitFor(async () => { const c = await classRow(id); return c.meeting && c.meeting.status === status ? c : null; }, { what: `class ${id} meeting ${status}` });

  /* ---------------- before anything is connected ---------------- */
  await suite.test('class form: "Where will the class happen?" — providers not connected are disabled', async () => {
    const avail = ok(await tApi.get('/integrations/available'), 'available');
    eq(avail.filter((p) => p.connected === false).map((p) => p.provider).sort().join(','), 'google_meet,teams,zoom', 'nothing connected yet');
    const page = await ctx.session('teacher');
    await ctx.goto(page, '/portal/teacher/classes');
    await settled(page);
    await tap(page, '[data-action="create"]');
    await page.waitForSelector('.modal [name="meeting_provider"]');
    const opts = await page.$$eval('.modal [name="meeting_provider"] option', (os) => os.map((o) => ({ v: o.value, t: o.textContent.trim(), d: o.disabled })));
    eq(opts.map((o) => o.v).join(','), 'vidyora_live,zoom,google_meet,teams,external', 'order');
    for (const k of ['zoom', 'google_meet', 'teams']) {
      const o = opts.find((x) => x.v === k);
      assert(o.d && o.t.includes('(not connected)'), `${k} disabled: ${JSON.stringify(o)}`);
    }
    assert(!opts.find((o) => o.v === 'external').d, 'Other link always available');
    eq(await page.$eval('.modal [name="meeting_provider"]', (s) => s.value), 'vidyora_live', 'default');
    // the link field only for "Other link" (then required)
    eq(await page.$eval('.modal [data-field="meeting_url"]', (el) => el.hidden), true, 'link hidden for VIDYORA Live');
    await fill(page, 'meeting_provider', 'external');
    eq(await page.$eval('.modal [data-field="meeting_url"]', (el) => el.hidden), false, 'link shown for Other link');
    eq(await page.$eval('.modal [name="meeting_url"]', (el) => el.required), true, 'link required for Other link');
    await page.evaluate(() => document.querySelector('.modal [data-close]').click());
    await waitModalClosed(page);
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  /* ---------------- super admin: integrations page ---------------- */
  await suite.test('super admin: page renders three provider cards, guides and copyable URLs', async () => {
    const page = await ctx.session('super');
    await page.waitForSelector('.sidebar a[href="/portal/admin/integrations"]');
    await ctx.goto(page, '/portal/admin/integrations');
    await page.waitForSelector('#int-zoom-form');
    for (const p of ['zoom', 'google_meet', 'teams']) {
      eq(await page.$eval(`#int-${p}`, (el) => el.dataset.connected), '0', `${p} not connected`);
      includes(await textOf(page, `#int-${p}`), 'Not set up');
      includes(await textOf(page, `#int-${p}-guide`), 'How to set up');
    }
    const hook = await page.$eval('#int-zoom-webhook', (el) => el.textContent.trim());
    assert(hook.endsWith('/api/v1/integrations/zoom/webhook'), hook);
    const redirect = await page.$eval('#int-google-redirect', (el) => el.textContent.trim());
    assert(redirect.endsWith('/api/v1/integrations/google_meet/callback'), redirect);
    includes(await textOf(page, '#int-zoom-guide'), 'Server-to-Server OAuth');
    includes(await textOf(page, '#int-teams-guide'), 'New-CsApplicationAccessPolicy');
    // secrets are password fields
    eq(await page.$eval('#int-zoom [name="client_secret"]', (el) => el.type), 'password');
    eq(await page.$eval('#int-teams [name="client_secret"]', (el) => el.type), 'password');
    await page.waitForSelector('#int-settings-form [name="auto_import_recordings"]');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('super admin: Zoom credentials → Save → Test connection → Connected', async () => {
    const page = await ctx.session('super');
    await ctx.goto(page, '/portal/admin/integrations');
    await page.waitForSelector('#int-zoom-form');
    const f = '#int-zoom-form';
    await fill(page, 'account_id', C.zoom.account_id, f);
    await fill(page, 'client_id', C.zoom.client_id, f);
    await fill(page, 'client_secret', C.zoom.client_secret, f);
    await fill(page, 'host_user', C.zoom.host_user, f);
    await fill(page, 'webhook_secret', C.zoom.webhook_secret, f);
    await tap(page, '#int-zoom-save');
    await waitToast(page, 'Zoom details saved.');
    await page.waitForFunction(() => document.querySelector('#int-zoom').dataset.configured === '1');
    await tap(page, '#int-zoom-test');
    await page.waitForSelector('#int-zoom-result [data-test-ok="1"]', { timeout: 20000 });
    eq(await page.$eval('#int-zoom', (el) => el.dataset.connected), '1', 'connected');
    includes(await textOf(page, '#int-zoom-status'), 'Connected');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('super admin: Teams credentials → Save → Test connection → Connected', async () => {
    const page = await ctx.session('super');
    await ctx.goto(page, '/portal/admin/integrations');
    await page.waitForSelector('#int-teams-form');
    const f = '#int-teams-form';
    await fill(page, 'tenant_id', C.teams.tenant_id, f);
    await fill(page, 'client_id', C.teams.client_id, f);
    await fill(page, 'client_secret', C.teams.client_secret, f);
    await fill(page, 'organizer', C.teams.organizer, f);
    await tap(page, '#int-teams-save');
    await waitToast(page, 'Microsoft Teams details saved.');
    await page.waitForFunction(() => document.querySelector('#int-teams').dataset.configured === '1');
    await tap(page, '#int-teams-test');
    await page.waitForSelector('#int-teams-result [data-test-ok="1"]', { timeout: 20000 });
    eq(await page.$eval('#int-teams', (el) => el.dataset.connected), '1', 'connected');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('super admin: Google Meet client → Save → Connect with Google → back connected (banner, URL cleaned)', async () => {
    const page = await ctx.session('super');
    await ctx.goto(page, '/portal/admin/integrations');
    await page.waitForSelector('#int-google_meet-form');
    // Connect is disabled until the client is saved
    eq(await page.$eval('#int-google_meet-connect', (el) => el.tagName === 'BUTTON' && el.disabled), true, 'connect disabled first');
    const f = '#int-google_meet-form';
    await fill(page, 'client_id', C.google_meet.client_id, f);
    await fill(page, 'client_secret', C.google_meet.client_secret, f);
    await tap(page, '#int-google_meet-save');
    await waitToast(page, 'Google Meet details saved.');
    await page.waitForSelector('a#int-google_meet-connect');
    const href = await page.$eval('a#int-google_meet-connect', (a) => a.getAttribute('href'));
    eq(href, '/api/v1/integrations/google_meet/connect', 'connect link');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 20000 }),
      page.$eval('a#int-google_meet-connect', (a) => a.click()),
    ]);
    await page.waitForFunction(() => location.pathname === '/portal/admin/integrations', { timeout: 15000 });
    await waitToast(page, 'Google Meet connected.');
    await page.waitForFunction(() => document.querySelector('#int-google_meet')?.dataset.connected === '1', { timeout: 15000 });
    eq(await page.evaluate(() => location.search), '', 'query cleaned');
    eq(await page.$('#int-oauth-error'), null, 'no error banner');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('secrets are never shown: page HTML after reload + API only say "saved"', async () => {
    const secrets = [C.zoom.client_secret, C.zoom.webhook_secret, C.google_meet.client_secret, C.teams.client_secret].filter(Boolean);
    const page = await ctx.session('super');
    await ctx.goto(page, '/portal/admin/integrations');
    await page.waitForSelector('#int-teams-form');
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('#int-teams-form');
    const htmlText = await page.content();
    for (const s of secrets) assert(!htmlText.includes(s), 'a secret leaked into the page HTML');
    for (const p of ['zoom', 'google_meet', 'teams']) {
      eq(await page.$eval(`#int-${p} [name="client_secret"]`, (el) => `${el.value}|${el.placeholder}`), '|•••• saved', `${p} secret field`);
    }
    eq(await page.$eval('#int-zoom [name="webhook_secret"]', (el) => el.placeholder), '•••• saved', 'webhook secret placeholder');
    // non-secret identifiers are shown again
    eq(await page.$eval('#int-zoom [name="account_id"]', (el) => el.value), C.zoom.account_id);
    eq(await page.$eval('#int-teams [name="organizer"]', (el) => el.value), C.teams.organizer);
    const apiText = JSON.stringify((await su.get('/integrations')).body);
    for (const s of secrets) assert(!apiText.includes(s), 'a secret leaked into GET /integrations');
    // the auto-import setting saves
    await fill(page, 'auto_youtube_privacy', 'unlisted', '#int-settings-form');
    await tap(page, '#int-settings-save');
    await waitToast(page, 'Recording settings saved.');
    eq((await su.get('/integrations')).data.settings.auto_youtube_privacy, 'unlisted', 'saved');
    ok(await su.put('/integrations/settings', { auto_youtube_privacy: 'off' }), 'reset privacy');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('admin (no settings.manage): no menu entry, page → 403, API → 403', async () => {
    const page = await ctx.session('admin');
    assert(!(await page.$('.sidebar a[href="/portal/admin/integrations"]')), 'no menu entry for admin');
    await ctx.goto(page, '/portal/admin/integrations');
    await page.waitForFunction(() => location.pathname.endsWith('/403'));
    const api = await ctx.ApiClient.as(USERS.admin);
    eq((await api.get('/integrations')).status, 403, 'GET /integrations');
    eq((await api.put('/integrations/zoom/config', { account_id: 'x', client_id: 'y', host_user: 'a@b.c' })).status, 403, 'PUT config');
    await page.closeAll();
  });

  await suite.test('360 px: integrations page has no horizontal overflow', async () => {
    const page = await ctx.session('super', { width: 360, height: 760 });
    await ctx.goto(page, '/portal/admin/integrations');
    await page.waitForSelector('#int-teams-form');
    await page.evaluate(() => document.querySelectorAll('details').forEach((d) => { d.open = true; }));
    await settled(page);
    const over = await noOverflow(page);
    assert(over <= 1, `horizontal overflow ${over}px`);
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  /* ---------------- teacher: a class on Zoom ---------------- */
  S.title = `Zoom class ${XSS} ${stamp}`;
  await suite.test('teacher: schedule a class on Zoom in the form → Creating meeting… → Meeting ready', async () => {
    const page = await ctx.session('teacher');
    await ctx.goto(page, '/portal/teacher/classes');
    await settled(page);
    await tap(page, '[data-action="create"]');
    await fill(page, 'batch_id', NEET);
    await sleep(400);
    await fill(page, 'title', S.title);
    // started 5 min ago: inside the student join window, and attendance can be marked later (§31 needs a started class)
    await fill(page, 'starts_at', istInput(-5 * 60e3));
    await fill(page, 'duration_min', '60');
    const zoomOpt = await page.$eval('.modal [name="meeting_provider"] option[value="zoom"]', (o) => ({ d: o.disabled, t: o.textContent.trim() }));
    eq(zoomOpt.d, false, `zoom enabled now (${zoomOpt.t})`);
    await fill(page, 'meeting_provider', 'zoom');
    eq(await page.$eval('.modal [data-field="meeting_url"]', (el) => el.hidden), true, 'no link field for Zoom');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'Creating the Zoom meeting');
    const cls = ok(await tApi.get(`/classes?limit=100&from=${encodeURIComponent(new Date(Date.now() - 3600e3).toISOString())}`), 'classes').find((c) => c.title === S.title);
    assert(cls, 'class saved');
    eq(cls.meeting_provider, 'zoom', 'provider saved');
    S.classId = cls.id;
    // the list polls until the background job made the meeting
    await page.waitForFunction((t) => [...document.querySelectorAll('#list tr')].some((r) => r.textContent.includes(t) && r.querySelector('[data-meeting-status="ready"]')),
      { timeout: 45000 }, S.title);
    const rowText = await page.evaluate((t) => [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t)).innerText, S.title);
    includes(rowText, 'Zoom');
    includes(rowText, 'Meeting ready');
    includes(rowText, XSS, 'title as text');
    eq(await injected(page), 0, 'no injected <img>');
    const ready = await classRow(S.classId);
    S.joinUrl = ready.join_url;
    assert(/^https?:\/\//.test(S.joinUrl || ''), `join_url ${S.joinUrl}`);
    S.extId = ok(await tApi.get(`/classes/${S.classId}/meeting`), 'meeting').external_id;
    assert(S.extId, 'external id');
    assert(mockMeeting(mock, 'zoom', S.extId), 'meeting exists at the mock');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('teacher: "Start as host" opens the Zoom start link (not the join link)', async () => {
    assert(S.classId, 'needs the Zoom class');
    const page = await ctx.session('teacher');
    await ctx.goto(page, '/portal/teacher/classes');
    await settled(page);
    await clickInRow(page, S.title, '[data-action="host"]');
    const mm = mockMeeting(mock, 'zoom', S.extId) || {};
    const re = mm.start_url ? new RegExp(`^${escRe(String(mm.start_url).split('?')[0])}`) : /^https?:\/\//;
    const url = await page.waitPopup(re);
    assert(url !== S.joinUrl, 'host link is not the attendee link');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('student: timetable says "on Zoom"; Join opens the Zoom join link inside the window only', async () => {
    assert(S.classId, 'needs the Zoom class');
    // a second Zoom class far outside the join window (also used for the cancel test below)
    S.laterTitle = `Zoom later ${stamp}`;
    S.laterId = ok(await tApi.post('/classes', { batch_id: neet.id, title: S.laterTitle, starts_at: new Date(Date.now() + 3 * 3600e3).toISOString(), duration_min: 45, meeting_provider: 'zoom' }), 'later class').id;
    const sApi = await ctx.ApiClient.as(USERS.student);
    const sc = ok(await sApi.get('/student/classes?scope=upcoming'), 'student classes').find((c) => c.id === S.classId);
    eq(sc.join_url ?? null, null, 'no join_url in student lists');
    assert(!('meeting' in sc) || sc.meeting === null || sc.meeting === undefined, 'no meeting object for students');
    const page = await ctx.session('student');
    await ctx.goto(page, '/portal/student/timetable');
    await settled(page);
    await waitText(page, '#list', S.title);
    const rowText = await page.evaluate((t) => [...document.querySelectorAll('#list .list__item')].find((r) => r.textContent.includes(t)).innerText, S.title);
    includes(rowText, 'on Zoom');
    eq(await injected(page), 0, 'no injected <img>');
    const laterDisabled = await page.evaluate((t) => {
      const row = [...document.querySelectorAll('#list .list__item')].find((r) => r.textContent.includes(t));
      return !!row && !row.querySelector('[data-join-class]') && !!row.querySelector('button[disabled]');
    }, S.laterTitle);
    assert(laterDisabled, 'class outside the window cannot be joined');
    await clickInRow(page, S.title, '[data-join-class]', { rowSelector: '.list__item' });
    const url = await page.waitPopup(new RegExp(`^${escRe(S.joinUrl)}$`));
    eq(url, S.joinUrl, 'opened the Zoom join_url');
    await waitToast(page, 'attendance is recorded');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('teacher: cancelling a Zoom class deletes the meeting at Zoom', async () => {
    assert(S.laterId, 'needs the later class');
    const later = await waitMeeting(S.laterId);
    const ext = ok(await tApi.get(`/classes/${later.id}/meeting`), 'meeting').external_id;
    assert(mockMeeting(mock, 'zoom', ext) && !mockDeleted(mockMeeting(mock, 'zoom', ext)), 'meeting exists first');
    const page = await ctx.session('teacher');
    await ctx.goto(page, '/portal/teacher/classes');
    await settled(page);
    await clickInRow(page, S.laterTitle, '[data-action="status"]');
    await fill(page, 'status', 'cancelled');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'Status updated.');
    await waitFor(async () => mockDeleted(mockMeeting(mock, 'zoom', ext)), { timeout: 45000, what: 'mock meeting deleted' });
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('after class: mock cloud recording + "Check now" → Recording imported → it plays', async () => {
    assert(S.classId, 'needs the Zoom class');
    ok(await tApi.post(`/classes/${S.classId}/start`, {}), 'start');
    ok(await tApi.post(`/classes/${S.classId}/end`, {}), 'end');
    await mock.addRecording('zoom', S.extId);
    const page = await ctx.session('teacher');
    await ctx.goto(page, '/portal/teacher/classes');
    await settled(page);
    await waitText(page, '#list', S.title);
    // "Check now" appears for an ended class whose recording is not imported yet (it may already be importing)
    await page.waitForFunction((t) => {
      const row = [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t));
      return row && (row.querySelector('[data-action="recording-check"]') || row.querySelector('[data-recording-status="importing"], [data-recording-status="imported"]'));
    }, { timeout: 20000 }, S.title);
    const hasCheck = await page.evaluate((t) => !![...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t)).querySelector('[data-action="recording-check"]'), S.title);
    if (hasCheck) {
      await clickInRow(page, S.title, '[data-action="recording-check"]');
    }
    await page.waitForFunction((t) => {
      const row = [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t));
      return row && row.querySelector('a[data-recording-status="imported"]');
    }, { timeout: 60000 }, S.title);
    const href = await page.evaluate((t) => [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t)).querySelector('a[data-recording-status="imported"]').getAttribute('href'), S.title);
    assert(/^\/portal\/recording\?id=\d+$/.test(href), href);
    const rec = ok(await tApi.get(`/recordings/${href.split('=')[1]}`), 'recording');
    eq(rec.import_provider, 'zoom', 'import_provider');
    await ctx.goto(page, href);
    await page.waitForSelector('#rec-video');
    await page.waitForFunction(() => { const v = document.querySelector('#rec-video'); return v.readyState >= 1 && v.duration > 0; }, { timeout: 20000 });
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('participation: Zoom report listed; "Mark present from meeting report" marks the matched student', async () => {
    assert(S.classId, 'needs the Zoom class');
    const roster = ok(await tApi.get(`/classes/${S.classId}/attendance`), 'attendance').records;
    const aditya = roster.find((r) => r.email === 'aditya.singh@example.in');
    const rohan = roster.find((r) => r.email === USERS.student);
    assert(aditya && rohan, 'roster has Aditya + Rohan');
    if (typeof mock.setParticipants === 'function') {
      const at = new Date(Date.now() - 50 * 60e3).toISOString();
      const left = new Date(Date.now() - 5 * 60e3).toISOString();
      await mock.setParticipants('zoom', S.extId, [
        { name: rohan.name, email: rohan.email, joined_at: at, left_at: left, seconds: 2700 },
        { name: aditya.name, email: aditya.email, joined_at: at, left_at: left, seconds: 2700 },
        { name: `Guest ${XSS}`, joined_at: at, left_at: left, seconds: 600 },
      ]);
    }
    const report = ok(await tApi.get(`/classes/${S.classId}/meeting/participants`), 'participants');
    assert(report.available, `report available: ${report.reason}`);
    const presentNow = new Set(roster.filter((r) => ['present', 'late'].includes(r.status)).map((r) => String(r.student_id)));
    const expect = [...new Set(report.participants.filter((p) => p.student_id && !presentNow.has(String(p.student_id))).map((p) => String(p.student_id)))];
    assert(expect.length >= 1, `the mock report must match at least one student who is not present yet: ${JSON.stringify(report.participants).slice(0, 300)}`);
    const page = await ctx.session('teacher');
    await ctx.goto(page, '/portal/teacher/classes');
    await settled(page);
    await clickInRow(page, S.title, '[data-action="participation"]');
    await page.waitForSelector('.modal #part-meeting');
    includes(await textOf(page, '#part-meeting-title'), 'From the Zoom meeting');
    await page.waitForSelector('.modal #part-meeting table');
    const t = await textOf(page, '.modal #part-meeting');
    includes(t, report.participants[0].name);
    eq(await injected(page), 0, 'no injected <img>');
    await tap(page, '#mark-from-report');
    await page.waitForSelector('.modal [data-confirm]');
    const confirmText = await page.evaluate(() => [...document.querySelectorAll('.modal')].pop().innerText);
    const names = roster.filter((r) => expect.includes(String(r.student_id))).map((r) => r.name);
    for (const n of names) includes(confirmText, n, 'confirm lists the student');
    await confirmModal(page);
    await waitToast(page, 'marked present');
    const after = ok(await tApi.get(`/classes/${S.classId}/attendance`), 'attendance after').records;
    for (const id of expect) eq(after.find((r) => String(r.student_id) === id).status, 'present', `student ${id} present`);
    // nothing left to mark → the button is disabled after the reload
    await page.waitForSelector('#mark-from-report[disabled]', { timeout: 10000 });
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('teacher list at 360 px with provider badges: no horizontal overflow', async () => {
    const page = await ctx.session('teacher', { width: 360, height: 760 });
    await ctx.goto(page, '/portal/teacher/classes');
    await settled(page);
    await page.waitForSelector('#list [data-meeting]');
    const over = await noOverflow(page);
    assert(over <= 1, `horizontal overflow ${over}px`);
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });
}
