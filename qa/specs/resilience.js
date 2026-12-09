// Heavy-load resilience (§33): the backend answers 503 OVERLOADED (+ Retry-After) or 429 when overloaded.
// core/api.js retries idempotent GETs (and writes explicitly marked safe) with backoff, shows ONE friendly
// "High traffic — retrying…" toast, and never replays non-idempotent writes. The exam page keeps every answer on the
// device (dirty backup) until the server confirms it, resends on reconnect, and the submit retries transient errors.
// Failures are injected with puppeteer request interception — the real server is never overloaded.
import { assert, eq, includes, sleep, settled, tap, waitText, textOf, clickInRow, noErrors } from '../lib/harness.js';

const OVERLOADED = /Failed to load resource: the server responded with a status of (401|403|404|409|429|503)/;
const BUSY_BODY = JSON.stringify({ success: false, error: { code: 'OVERLOADED', message: 'The server is busy. Please retry shortly.' } });

/** Intercept requests on `page`: rules = [{ match(req) → bool, times, respond: {status, headers, body} | 'abort' }]. */
async function intercept(page, rules) {
  const hits = new Map(rules.map((r) => [r, 0]));
  const seen = [];
  await page.setRequestInterception(true);
  const handler = (req) => {
    if (req.isInterceptResolutionHandled && req.isInterceptResolutionHandled()) return;
    seen.push(`${req.method()} ${req.url()}`);
    const rule = rules.find((r) => r.match(req) && hits.get(r) < (r.times ?? Infinity));
    if (!rule) { req.continue().catch(() => {}); return; }
    hits.set(rule, hits.get(rule) + 1);
    if (rule.respond === 'abort') { req.abort('internetdisconnected').catch(() => {}); return; }
    const r = rule.respond || {};
    req.respond({ status: r.status || 503, contentType: 'application/json', headers: { 'Retry-After': '1', ...(r.headers || {}) }, body: r.body || BUSY_BODY }).catch(() => {});
  };
  page.on('request', handler);
  return {
    hits: (i) => hits.get(rules[i]),
    seen,
    async off() { page.off('request', handler); await page.setRequestInterception(false); },
  };
}
const api = (method, re) => (req) => req.method() === method && re.test(new URL(req.url()).pathname);

export default async function resilience(suite, ctx) {
  suite.area('Resilience');
  const stamp = Date.now().toString(36);

  await suite.test('GET 503 OVERLOADED (Retry-After) is retried: page renders, one "High traffic" toast, no error state', async () => {
    const page = await ctx.session('student');
    const ic = await intercept(page, [{ match: api('GET', /^\/api\/v1\/student\/dashboard$/), times: 2 }]);
    await ctx.goto(page, '/portal/student/index.html');
    await waitText(page, '.toasts', 'High traffic — retrying', { timeout: 8000 });
    await page.waitForFunction(() => !document.querySelector('#main .skeleton') && !document.querySelector('#main [aria-busy="true"]'), { timeout: 15000 });
    eq(ic.hits(0), 2, 'two overloaded responses served');
    const main = await textOf(page, '#main');
    assert(!/Couldn’t load this/.test(main), 'no error state after retries');
    includes(main, 'Upcoming classes');
    const toasts = await page.$$eval('.toast', (els) => els.filter((e) => e.textContent.includes('High traffic')).length);
    eq(toasts, 1, 'a single retry toast');
    await ic.off();
    noErrors(page, [OVERLOADED]);
    await page.closeAll();
  });

  await suite.test('GET that stays overloaded ends in a friendly error state with "Try again" (which then works)', async () => {
    const page = await ctx.session('student');
    const ic = await intercept(page, [{ match: api('GET', /^\/api\/v1\/student\/doubts$/), times: 4, respond: { status: 503, headers: { 'Retry-After': '0' } } }]);
    await ctx.goto(page, '/portal/student/doubts.html');
    await page.waitForSelector('#main [data-retry]', { timeout: 15000 });
    eq(ic.hits(0), 4, 'tried 4 times (no more)');
    includes(await textOf(page, '#main'), 'busy');
    await tap(page, '#main [data-retry]');
    await page.waitForFunction(() => !document.querySelector('#main [data-retry]'), { timeout: 10000 });
    await ic.off();
    noErrors(page, [OVERLOADED, /ApiError: The server is busy/]);
    await page.closeAll();
  });

  await suite.test('non-idempotent write is never replayed: 503 on profile save → one request, inline error, data kept', async () => {
    const page = await ctx.session('student');
    await ctx.goto(page, '/portal/profile.html');
    await page.waitForSelector('#profile-form [name="city"]');
    const ic = await intercept(page, [{ match: api('PATCH', /^\/api\/v1\/auth\/me$/), times: 5 }]);
    await page.$eval('#profile-form [name="city"]', (el) => { el.value = ''; });
    await page.type('#profile-form [name="city"]', `Busytown ${stamp}`);
    await tap(page, '#profile-form [type="submit"]');
    await page.waitForSelector('#profile-form [data-form-alert]:not([hidden])', { timeout: 8000 });
    await sleep(2500); // a retry (if any) would have happened by now
    eq(ic.hits(0), 1, 'PATCH sent exactly once');
    includes(await textOf(page, '#profile-form [data-form-alert]'), 'busy');
    eq(await page.$eval('#profile-form [name="city"]', (el) => el.value), `Busytown ${stamp}`, 'typed value kept');
    await ic.off();
    noErrors(page, [OVERLOADED]);
    await page.closeAll();
  });

  // One test for the exam flow: answer saves overloaded → kept locally (dirty) → reload restores + resends;
  // offline → answer kept → back online → saved; submit overloaded twice → retried → result.
  let testId;
  await suite.test('exam: overloaded autosave keeps answers on the device; reload restores and resends them', async () => {
    const tApi = await ctx.ApiClient.as('teacher@vidyora.local');
    const b = (await tApi.get('/batches?limit=100')).data.find((x) => x.name === 'Class 11 PCB – Evening');
    testId = (await tApi.post('/tests', { title: `QA Overload Test ${stamp}`, course_id: b.course_id, batch_id: b.id, type: 'chapter', duration_min: 20, answers_visibility: 'immediately' })).data.id;
    for (const q of ['Overload one?', 'Overload two?', 'Overload three?']) {
      eq((await tApi.post(`/tests/${testId}/questions`, { question: q, options: ['Alpha', 'Beta', 'Gamma'], correct_index: 1, marks: 4 })).status, 201, 'question added');
    }
    eq((await tApi.post(`/tests/${testId}/publish`)).status, 200, 'published');

    const page = await ctx.session('student');
    await ctx.goto(page, `/portal/student/test.html?id=${testId}`);
    await page.waitForSelector('#qpanel input[name="choice"]');
    const ic = await intercept(page, [{ match: api('PUT', /\/answers$/), times: 50 }]);
    await page.$$eval('#qpanel input[name="choice"]', (els) => els[1].click());
    await waitText(page, '#save-status', 'kept on this device', { timeout: 20000 });
    assert(ic.hits(0) >= 2, `the answer save was retried (${ic.hits(0)} tries)`);
    const backup = await page.evaluate((id) => {
      const k = Object.keys(localStorage).find((x) => x.startsWith(`vid-exam:${id}:`));
      return k ? JSON.parse(localStorage.getItem(k)) : null;
    }, String(testId));
    assert(backup && backup.dirty === true, `dirty local backup: ${JSON.stringify(backup)}`);
    eq(Object.values(backup.answers)[0], 1, 'answer kept locally');
    assert(!JSON.stringify(backup).includes('Overload'), 'backup holds no question text');
    await ic.off();

    // reload: the dirty backup wins, the page re-sends it and the server confirms
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('#qpanel input[name="choice"]');
    eq(await page.$$eval('#qpanel input[name="choice"]', (els) => els.findIndex((e) => e.checked)), 1, 'answer restored after reload');
    await waitText(page, '#save-status', 'Saved', { timeout: 15000 });
    const sApi = await ctx.ApiClient.as('student@vidyora.local');
    const st = (await sApi.post(`/student/tests/${testId}/start`)).data;
    eq(Number(st.answers[String(st.questions[0].id)]), 1, 'server now has the restored answer');

    // offline → answer kept → back online → saved automatically
    await tap(page, '[data-q="next"]');
    await waitText(page, '#q-num', 'Question 2 of 3');
    await page.setOfflineMode(true);
    await page.$$eval('#qpanel input[name="choice"]', (els) => els[2].click());
    await waitText(page, '#save-status', 'Offline', { timeout: 10000 });
    await page.setOfflineMode(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitText(page, '#save-status', 'Saved', { timeout: 15000 });
    const st2 = (await sApi.post(`/student/tests/${testId}/start`)).data;
    eq(Number(st2.answers[String(st2.questions[1].id)]), 2, 'offline answer reached the server after reconnect');

    // submit while overloaded: two 503s, then it goes through → result page, local backup cleared
    const ic2 = await intercept(page, [{ match: api('POST', /\/submit$/), times: 2 }]);
    await tap(page, '[data-submit]');
    await waitText(page, '.modal', 'Submit your test?');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 30000 }), tap(page, '.modal [data-yes]')]);
    eq(ic2.hits(0), 2, 'submit retried after two overloaded responses');
    assert(page.url().includes(`/portal/student/result.html?id=${testId}`), `result url ${page.url()}`);
    await page.waitForSelector('.score-hero');
    includes(await textOf(page, '.score-hero'), '4 / 12', 'Q1 right (4), Q2 wrong, Q3 unanswered');
    const left = await page.evaluate((id) => Object.keys(localStorage).filter((x) => x.startsWith(`vid-exam:${id}:`)).length, String(testId));
    eq(left, 0, 'local backup removed after submit');
    await ic2.off();
    noErrors(page, [OVERLOADED, /net::ERR_INTERNET_DISCONNECTED/, /Failed to fetch/]);
    await page.closeAll();
  });

  await suite.test('website: catalog GET retried through 503; enquiry 429/503 show friendly messages (no resend)', async () => {
    const page = await ctx.newPage();
    const ic = await intercept(page, [
      { match: api('GET', /^\/api\/v1\/public\/courses$/), times: 1 },
      { match: api('POST', /^\/api\/v1\/public\/enquiries$/), times: 1, respond: { status: 429, body: JSON.stringify({ success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests' } }) } },
      { match: api('POST', /^\/api\/v1\/public\/enquiries$/), times: 1 },
    ]);
    await ctx.goto(page, '/courses/index.html');
    await page.waitForFunction(() => document.querySelectorAll('[data-catalog-grid] .course-card__meta').length > 0, { timeout: 15000 });
    eq(ic.hits(0), 1, 'one 503 served, then retried');
    await ctx.goto(page, '/contact.html');
    const form = 'form[data-enquiry-form]';
    await page.waitForSelector(`${form} [name="name"]`);
    await page.type(`${form} [name="name"]`, 'Busy Visitor');
    await page.type(`${form} [name="phone"]`, '9876543210');
    const hasMsg = await page.$(`${form} [name="message"]`);
    if (hasMsg) await page.type(`${form} [name="message"]`, 'Please call me back about NEET coaching.');
    await tap(page, `${form} [type="submit"]`);
    await waitText(page, `${form} [data-form-status]`, 'several requests');
    await tap(page, `${form} [type="submit"]`);
    await waitText(page, `${form} [data-form-status]`, 'very high traffic');
    eq(ic.hits(1) + ic.hits(2), 2, 'each submit sent once (no automatic resend)');
    await ic.off();
    noErrors(page, [OVERLOADED]);
    await page.closeAll();
  });
}
