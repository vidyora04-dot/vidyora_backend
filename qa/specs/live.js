// VIDYORA Live (v4 §22–23): two real Chrome instances with fake camera/mic (teacher + student) join one class —
// pre-join (incl. blocked permissions), WebRTC video both ways, chat (escaped), hand raise, host mute, whiteboard
// sync, screen share (when headless Chrome allows it), 15 s live recording → upload → ready → playback, end class.
import puppeteer from 'puppeteer-core';
import { assert, includes, sleep, trackPage, noErrors, EXPECTED_HTTP, waitText, USERS, confirmModal } from '../lib/harness.js';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const FAKE_MEDIA = [
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  '--auto-select-desktop-capture-source=Entire screen',
  '--autoplay-policy=no-user-gesture-required',
  '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--lang=en-IN',
];

/** In-page JSON fetch (same origin, cookie + Origin header like the app). */
const call = (page, method, url, body) => page.evaluate(async (m, u, b) => {
  const r = await fetch(u, { method: m, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) });
  return { status: r.status, body: await r.json().catch(() => null) };
}, method, url, body);

/** Video element is really playing: has dimensions and its currentTime advances. */
async function assertPlaying(page, selector, label) {
  await page.waitForFunction((sel) => {
    const v = document.querySelector(sel);
    return v && v.videoWidth > 0 && v.videoHeight > 0 && v.readyState >= 2;
  }, { timeout: 25000 }, selector).catch(async () => {
    const info = await page.evaluate((sel) => { const v = document.querySelector(sel); return v ? { w: v.videoWidth, h: v.videoHeight, rs: v.readyState, src: !!v.srcObject } : null; }, selector);
    throw new Error(`${label}: video not playing (${JSON.stringify(info)})`);
  });
  const t1 = await page.$eval(selector, (v) => v.currentTime);
  await sleep(1200);
  const t2 = await page.$eval(selector, (v) => v.currentTime);
  assert(t2 > t1, `${label}: video frames are not advancing (${t1} → ${t2})`);
}

/** Count non-transparent pixels on the whiteboard canvas (sampled). */
const inkOn = (page) => page.$eval('#lv-wb-canvas', (c) => {
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4 * 7) if (d[i] > 0) n++;
  return n;
});

export default async function live(suite, ctx) {
  suite.area('live');
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: !process.env.E2E_HEADFUL, protocolTimeout: 60000, args: FAKE_MEDIA,
    defaultViewport: { width: 1280, height: 860 },
  });
  const open = async ({ width = 1280, height = 860 } = {}) => {
    const bc = await browser.createBrowserContext();
    const page = trackPage(await bc.newPage());
    await page.setViewport({ width, height });
    page.setDefaultTimeout(20000);
    page.on('dialog', (d) => (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {}));
    return page;
  };
  const S = {};
  try {
    const teacher = await open();
    const student = await open();
    // Failure screenshots for this spec's own browser (the runner only knows its shared browser).
    const test = suite.test.bind(suite);
    suite = { ...suite, test: (name, fn) => test(name, async () => {
      try { await fn(); } catch (err) {
        for (const [pg, who] of [[teacher, 'teacher'], [student, 'student']]) {
          await pg.screenshot({ path: `${ctx.artifacts}/FAIL-live-${who}-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 50)}.png` }).catch(() => {});
        }
        throw err;
      }
    }) };
    await ctx.login(teacher, USERS.teacher);
    await ctx.login(student, USERS.student);

    await suite.test('set up: a class for the teacher’s batch that the student is in (VIDYORA Live provider)', async () => {
      const batches = (await call(teacher, 'GET', '/api/v1/batches?limit=100')).body.data;
      for (const b of batches) {
        const d = (await call(teacher, 'GET', `/api/v1/batches/${b.id}`)).body.data;
        if ((d.students || []).some((s) => s.email === USERS.student && (s.status || 'active') === 'active')) { S.batch = b; break; }
      }
      assert(S.batch, 'teacher has no batch with the demo student');
      // earlier v2 specs switch the provider to Jitsi; VIDYORA Live is the v4 default
      const sa = await ctx.ApiClient.as(USERS.super);
      assert((await sa.put('/settings/media', { meeting_provider: 'vidyora_live' })).status === 200, 'provider → vidyora_live');
      const r = await call(teacher, 'POST', '/api/v1/classes', {
        batch_id: S.batch.id, title: 'E2E Live: Motion in a straight line', starts_at: new Date(Date.now() + 5 * 60e3).toISOString(), duration_min: 60,
      });
      assert(r.status === 201 || r.status === 200, `create class ${r.status} ${JSON.stringify(r.body)}`);
      S.cls = r.body.data;
      assert(S.cls.meeting_provider === 'vidyora_live', `provider ${S.cls.meeting_provider}`);
      includes(S.cls.join_url, `/portal/live.html?class=${S.cls.id}`);
      const me = (await call(student, 'GET', '/api/v1/auth/me')).body.data;
      S.studentId = me.id;
      S.studentName = me.name;
    });

    await suite.test('pre-join: blocked camera/mic shows a clear message and joining without media is offered', async () => {
      const p = await (await student.browserContext()).newPage();
      trackPage(p);
      await p.evaluateOnNewDocument(() => {
        navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
      });
      await ctx.goto(p, `/portal/live.html?class=${S.cls.id}`);
      await waitText(p, '#pre-error', 'blocked');
      await waitText(p, '#pre-join-bare', 'without camera');
      assert(await p.$eval('#pre-mic', (b) => b.disabled), 'mic toggle should be disabled without a device');
      includes(await p.$eval('#pre-name', (i) => i.value), S.studentName);
      noErrors(p, [EXPECTED_HTTP]);
      await p.close();
    });

    await suite.test('teacher: Start on the classes page marks the class live and opens the live room (pre-join preview)', async () => {
      await ctx.goto(teacher, '/portal/teacher/classes.html');
      await teacher.waitForSelector(`[data-action="start"][data-id="${S.cls.id}"]`);
      await teacher.click(`[data-action="start"][data-id="${S.cls.id}"]`);
      await Promise.all([teacher.waitForNavigation({ waitUntil: 'domcontentloaded' }), confirmModal(teacher)]);
      includes(teacher.url(), `/portal/live.html?class=${S.cls.id}`);
      await teacher.waitForSelector('#pre-video');
      await assertPlaying(teacher, '#pre-video', 'teacher preview');
      const camOpts = await teacher.$$eval('#pre-cam-select option', (o) => o.length);
      assert(camOpts >= 2, 'camera picker lists the fake camera');
      await teacher.click('#pre-join');
      await teacher.waitForSelector('#lv-stage');
      await waitText(teacher, '#lv-status', 'Live');
    });

    await suite.test('student: Join from the timetable opens the live room in the same tab; both see each other’s video', async () => {
      await ctx.goto(student, '/portal/student/timetable.html');
      await student.waitForSelector(`[data-join-class="${S.cls.id}"][data-live="1"]`);
      await Promise.all([student.waitForNavigation({ waitUntil: 'domcontentloaded' }), student.click(`[data-join-class="${S.cls.id}"]`)]);
      includes(student.url(), `/portal/live.html?class=${S.cls.id}`);
      await student.waitForSelector('#pre-join');
      await assertPlaying(student, '#pre-video', 'student preview');
      await student.click('#pre-join');
      await student.waitForSelector('#lv-stage');
      const tTile = await teacher.evaluate((id) => `[data-tile="u${id}"] video`, S.studentId);
      await assertPlaying(teacher, tTile, 'teacher sees student');
      await assertPlaying(student, '#lv-stage-video', 'student sees teacher on stage');
      await waitText(student, '#lv-stage-label', S.cls.teacher_name || 'Verma');
      // attendance recorded by the live join
      const att = (await call(teacher, 'GET', `/api/v1/classes/${S.cls.id}/attendance`)).body.data;
      const rec = att.records.find((r) => r.student_id === S.studentId);
      assert(rec && ['present', 'late'].includes(rec.status), `attendance ${JSON.stringify(rec)}`);
    });

    await suite.test('privacy: the student never sees any email or phone in the room', async () => {
      await student.click('#ctl-people');
      await student.waitForSelector('.lv-person');
      const txt = await student.$eval('#lv', (el) => el.innerText + el.innerHTML);
      assert(!/@vidyora\.local/.test(txt), 'an email address is visible in the student room');
      const people = await student.$$eval('.lv-person__name', (els) => els.map((e) => e.textContent));
      assert(people.length >= 2, `participants list: ${people}`);
      assert(!(await student.$('[data-kick]')), 'student must not get host controls');
    });

    await suite.test('chat: messages are delivered, escaped and timestamped', async () => {
      if (await student.$('#lv-chat[hidden]') || await student.$('#lv-panel[hidden]')) await student.click('#ctl-chat');
      if (await teacher.$('#lv-chat[hidden]') || await teacher.$('#lv-panel[hidden]')) await teacher.click('#ctl-chat');
      await student.type('#lv-chat-input', '<img src=x onerror=alert(1)> Is acceleration a vector?');
      await student.keyboard.press('Enter');
      await waitText(teacher, '#lv-chat-log', 'Is acceleration a vector?');
      const htmlT = await teacher.$eval('#lv-chat-log', (el) => el.innerHTML);
      assert(!/<img/i.test(htmlT), 'chat HTML must be escaped');
      assert(await teacher.$('#lv-chat-log time[datetime]'), 'chat has timestamps');
      await teacher.type('#lv-chat-input', 'Yes — it has direction.');
      await teacher.keyboard.press('Enter');
      await waitText(student, '#lv-chat-log', 'it has direction');
    });

    await suite.test('hand raise + host mute', async () => {
      await student.click('#ctl-hand');
      await teacher.waitForFunction((id) => document.querySelector(`[data-tile="u${id}"]`)?.classList.contains('is-hand'), {}, S.studentId);
      await student.click('#ctl-hand');
      await teacher.waitForFunction((id) => !document.querySelector(`[data-tile="u${id}"]`)?.classList.contains('is-hand'), {}, S.studentId);
      assert(await student.$eval('#ctl-mic', (b) => b.getAttribute('aria-pressed')) === 'true', 'student mic starts on');
      if (await teacher.$('#lv-people[hidden]')) await teacher.click('#ctl-people');
      await teacher.waitForSelector(`[data-mute="${S.studentId}"]:not([disabled])`);
      await teacher.click(`[data-mute="${S.studentId}"]`);
      await student.waitForFunction(() => document.querySelector('#ctl-mic').getAttribute('aria-pressed') === 'false');
      await teacher.waitForSelector(`[data-mute="${S.studentId}"][disabled]`);
    });

    await suite.test('whiteboard: teacher draws and shows it to everyone; student sees the same strokes', async () => {
      await teacher.click('#ctl-board');
      await teacher.waitForSelector('#lv-wb:not([hidden]) canvas');
      const box = await (await teacher.$('#lv-wb-canvas')).boundingBox();
      await teacher.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
      await teacher.mouse.down();
      for (let i = 1; i <= 12; i++) { await teacher.mouse.move(box.x + box.width * (0.2 + i * 0.04), box.y + box.height * (0.3 + i * 0.02)); await sleep(20); }
      await teacher.mouse.up();
      await teacher.click('[data-wb-tool="stage"]');
      await student.waitForSelector('#lv-wb:not([hidden])');
      await student.waitForFunction(() => {
        const c = document.querySelector('#lv-wb-canvas');
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        for (let i = 3; i < d.length; i += 4 * 7) if (d[i] > 0) return true;
        return false;
      }, { timeout: 10000 });
      assert(await inkOn(student) > 10, 'student whiteboard has ink');
      // students can't draw until allowed
      includes(await student.$eval('#lv-wb-tools', (e) => e.textContent), 'View only');
      if (await teacher.$('#lv-people[hidden]')) await teacher.click('#ctl-people');
      await teacher.click('[data-host="wb_allow"]');
      await student.waitForSelector('[data-wb-color]');
    });

    await suite.test('screen share (teacher) reaches the student when headless Chrome allows capture', async () => {
      const ok = await teacher.evaluate(async () => {
        try { const s = await navigator.mediaDevices.getDisplayMedia({ video: true }); s.getTracks().forEach((t) => t.stop()); return true; } catch (e) { return e.name; }
      });
      if (ok !== true) { console.log(`      (skipped: getDisplayMedia unavailable in this Chrome: ${ok})`); return; }
      await teacher.click('#ctl-screen');
      await student.waitForSelector('.lv-tile.is-screen', { timeout: 20000 });
      await teacher.click('#ctl-screen');
      await student.waitForFunction(() => !document.querySelector('.lv-tile.is-screen'), { timeout: 20000 });
    });

    await suite.test('recording: consent → 15 s capture with REC shown to everyone → chunks uploaded → ready', async () => {
      await teacher.click('[data-wb-tool="stage"]'); // stop showing the board, back to the teacher camera
      await teacher.click('#ctl-board');
      await teacher.click('#ctl-rec');
      await teacher.waitForSelector('#rec-consent');
      assert(await teacher.$eval('#rec-go', (b) => b.disabled), 'start disabled until consent');
      await teacher.click('#rec-consent');
      await teacher.click('#rec-go');
      await teacher.waitForSelector('#lv-rec:not([hidden])');
      await student.waitForSelector('#lv-rec:not([hidden])');
      await student.waitForSelector('#lv-notice:not([hidden])');
      includes(await student.$eval('#lv-notice', (e) => e.textContent), 'being recorded');
      await sleep(15500);
      await waitText(teacher, '#lv-recbar', 'uploaded');
      await teacher.click('#ctl-rec');
      await waitText(teacher, '#lv-recbar', 'Recording saved', { timeout: 40000 });
      const href = await teacher.$eval('#lv-recbar a', (a) => a.getAttribute('href'));
      S.recId = Number(new URL(href, 'http://x').searchParams.get('id'));
      const r = (await call(teacher, 'GET', `/api/v1/recordings/${S.recId}`)).body.data;
      assert(r.status === 'ready', `status ${r.status}`);
      assert(r.size_bytes > 50000, `size ${r.size_bytes}`);
      assert(r.duration_sec >= 14 && r.duration_sec <= 25, `duration ${r.duration_sec}`);
      await student.waitForSelector('#lv-rec', { hidden: true });
    });

    await suite.test('student plays the recording in recording.html (video duration > 0)', async () => {
      const p = await (await student.browserContext()).newPage();
      trackPage(p);
      await ctx.goto(p, `/portal/recording.html?id=${S.recId}`);
      await p.waitForSelector('#rec-video');
      await p.waitForFunction(() => { const v = document.querySelector('#rec-video'); return v && v.readyState >= 1 && v.duration > 0; }, { timeout: 20000 });
      const info = await p.$eval('#rec-video', (v) => ({ w: v.videoWidth, h: v.videoHeight, d: v.duration }));
      assert(info.w === 1280 && info.h === 720, `recorded size ${info.w}x${info.h}`);
      await p.$eval('#rec-video', (v) => { v.muted = true; return v.play(); });
      await p.waitForFunction(() => document.querySelector('#rec-video').currentTime > 0.5, { timeout: 15000 });
      noErrors(p, [EXPECTED_HTTP]);
      await p.close();
    });

    await suite.test('phone layout: stage + horizontal tiles + controls, no horizontal page scroll', async () => {
      await student.setViewport({ width: 390, height: 780 });
      await sleep(400);
      const m = await student.evaluate(() => ({
        sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
        controls: !!document.querySelector('.lv-controls').getBoundingClientRect().height,
        stage: document.querySelector('#lv-stage').getBoundingClientRect().height,
      }));
      assert(m.sw <= m.cw + 1, `horizontal scroll ${m.sw} > ${m.cw}`);
      assert(m.controls && m.stage > 120, `layout ${JSON.stringify(m)}`);
      await student.setViewport({ width: 1280, height: 860 });
    });

    await suite.test('host ends the class → everyone sees the end screen; class completed; no console errors', async () => {
      await teacher.$eval('#ctl-end', (b) => b.click());
      await confirmModal(teacher);
      await waitText(student, 'h1', 'The class has ended', { timeout: 15000 });
      await waitText(teacher, 'h1', 'The class has ended', { timeout: 15000 });
      const c = (await call(teacher, 'GET', `/api/v1/classes?limit=100&from=${encodeURIComponent(new Date(Date.now() - 86400e3).toISOString())}`)).body.data;
      const row = c.find((x) => x.id === S.cls.id);
      assert(row && row.status === 'completed', `class status ${row && row.status}`);
      noErrors(teacher, [EXPECTED_HTTP], 'teacher');
      noErrors(student, [EXPECTED_HTTP], 'student');
    });
  } finally {
    await browser.close().catch(() => {});
  }
}
