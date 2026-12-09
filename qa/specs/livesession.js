// VIDYORA Live — server-side session re-validation (§32), on an isolated server with LIVE_SWEEP_MS=1000:
//  - a student whose enrolment is removed while in the room gets close 4403 after `error FORBIDDEN` → "can’t join any
//    more" page with a link back to the timetable and NO reconnect
//  - a student whose session ends elsewhere (admin password reset bumps token_version) gets close 4001 after
//    `error SESSION_ENDED` → message, then the login page with ?next= pointing back at the live room
import puppeteer from 'puppeteer-core';
import { assert, eq, includes, sleep, trackPage, waitText, USERS } from '../lib/harness.js';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ARGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--lang=en-IN'];

export default async function livesession(suite, ctx0) {
  suite.area('Live session re-validation');
  const srv = await ctx0.startServer('livesession', { LIVE_SWEEP_MS: '1000' });
  const ctx = ctx0.forServer(srv);
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: !process.env.E2E_HEADFUL, protocolTimeout: 60000, args: ARGS, defaultViewport: { width: 1280, height: 860 } });
  const open = async () => {
    const bc = await browser.createBrowserContext();
    const page = trackPage(await bc.newPage());
    page.setDefaultTimeout(20000);
    page.on('dialog', (d) => d.accept().catch(() => {}));
    return page;
  };
  try {
    const su = await ctx.ApiClient.as(USERS.super);
    const tApi = await ctx.ApiClient.as(USERS.teacher);
    const sApi = await ctx.ApiClient.as(USERS.student);
    eq((await su.put('/settings/media', { meeting_provider: 'vidyora_live' })).status, 200, 'provider');
    const me = (await sApi.get('/auth/me')).data;
    let batch; let enrolmentId;
    for (const b of (await tApi.get('/batches?limit=100')).data) {
      const d = (await su.get(`/batches/${b.id}`)).data;
      const s = (d.students || []).find((x) => x.id === me.id && (x.status || 'active') === 'active');
      if (s) { batch = b; enrolmentId = s.enrollment_id; break; }
    }
    assert(batch, 'student batch');
    const cls = (await tApi.post('/classes', { batch_id: batch.id, title: 'Session check class', starts_at: new Date(Date.now() + 2 * 60e3).toISOString(), duration_min: 60 })).data;
    eq((await tApi.patch(`/classes/${cls.id}`, { status: 'live' })).status, 200, 'class live');

    const join = async (page) => {
      await ctx.goto(page, `/portal/live.html?class=${cls.id}`);
      await page.waitForSelector('#pre-join');
      await page.click('#pre-join');
      await page.waitForSelector('#lv-stage');
    };

    await suite.test('enrolment removed mid-class → 4403 FORBIDDEN page with timetable link, no reconnect', async () => {
      const page = await open();
      await ctx.login(page, USERS.student);
      await join(page);
      eq((await su.del(`/enrollments/${enrolmentId}`)).status, 200, 'unenrol');
      await waitText(page, 'h1', 'can’t join this class any more', { timeout: 15000 });
      includes(await page.$eval('main', (m) => m.innerText), 'no longer enrolled');
      eq(await page.$eval('[data-live-back]', (a) => a.getAttribute('href')), '/portal/student/timetable.html', 'back to timetable');
      assert(!(await page.$('#lv-retry-now')), 'no reconnect banner');
      await sleep(2500);
      eq(new URL(page.url()).pathname, '/portal/live.html', 'stays on the explanation page');
      await page.browserContext().close();
      const r = await su.post(`/batches/${batch.id}/enrollments`, { student_id: me.id });
      assert(r.status === 201 || r.status === 200, `re-enrol ${r.status} ${JSON.stringify(r.body)}`);
    });

    await suite.test('session ended elsewhere (password reset) → 4001 SESSION_ENDED → login?next= back to the room', async () => {
      const page = await open();
      await ctx.login(page, USERS.student);
      await join(page);
      eq((await su.post(`/users/${me.id}/reset-password`, { new_password: 'Vidyora@123' })).status, 200, 'admin reset');
      await waitText(page, 'h1', 'Your session has ended', { timeout: 15000 });
      await page.waitForFunction(() => location.pathname === '/portal/login.html', { timeout: 10000 });
      const next = new URL(page.url()).searchParams.get('next');
      eq(next, `/portal/live.html?class=${cls.id}`, 'next points back at the live room');
      await page.browserContext().close();
    });
  } finally {
    await browser.close().catch(() => {});
  }
}
