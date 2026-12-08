// v5 email page (§28.1/§28.3): super admin sees the delivery mode (dev outbox on the isolated server), the SMTP guide,
// sends a test email (→ outbox row), filters the outbox, opens a body in a sandboxed iframe (no scripts, no same-origin)
// with the plain-text version, sees a password-reset mail (not redacted outside production); admin gets 403.
import {
  assert, eq, includes, sleep, settled, tap, waitText, textOf, noErrors, EXPECTED_HTTP, USERS,
} from '../lib/harness.js';

// Chrome logs a console error for every <script> a sandboxed srcdoc frame refuses to run — that is the point of the sandbox.
const SANDBOX_BLOCKED = /Blocked script execution in 'about:srcdoc'/;

export default async function email(suite, ctx) {
  suite.area('Email (v5)');
  const stamp = Date.now().toString(36);
  const to = `qa-mail-${stamp}@example.com`;

  for (const width of [360, 1280]) {
    await suite.test(`super admin: email page @${width}px renders (outbox mode, guide, menu, no overflow)`, async () => {
      const p = await ctx.session('super', { width, height: 820 });
      await ctx.goto(p, '/portal/admin/email.html');
      await settled(p);
      await p.waitForSelector('#em-mode[data-mode="outbox"]');
      eq(await p.$eval('#main h1', (e) => e.textContent.trim()), 'Email');
      includes(await textOf(p, '#em-status'), 'Outbox only');
      assert(await p.$eval('#em-guide details', (d) => d.open), 'SMTP guide open in outbox mode');
      includes(await textOf(p, '#em-guide'), 'SMTP_HOST=');
      assert(await p.$('.sidebar a[href="/portal/admin/email.html"][aria-current="page"]'), 'menu entry (current)');
      const status = await p.evaluate(() => fetch('/api/v1/email/status').then((r) => r.json()));
      assert(!JSON.stringify(status).match(/pass|user/i), 'status never exposes SMTP user/password');
      const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(overflow <= 1, `horizontal overflow ${overflow}px`);
      noErrors(p, [EXPECTED_HTTP]);
      await p.closeAll();
    });
  }

  await suite.test('super admin: send test email → outbox row → view in sandboxed iframe + text; kind filter', async () => {
    const p = await ctx.session('super');
    await ctx.goto(p, '/portal/admin/email.html');
    await settled(p);
    // validation: bad address stays client-side
    await p.$eval('#em-test-to', (e) => { e.value = ''; });
    await p.type('#em-test-to', 'not-an-email');
    await tap(p, '#em-test-send');
    await waitText(p, '#em-test-err', 'valid email');
    eq(await p.$eval('#em-test-to', (e) => e.getAttribute('aria-invalid')), 'true');
    // send
    await p.$eval('#em-test-to', (e) => { e.value = ''; });
    await p.type('#em-test-to', to);
    await tap(p, '#em-test-send');
    await waitText(p, '#em-test-result', 'stored in the outbox');
    await waitText(p, '#em-list', to);
    // view
    await p.evaluate((addr) => {
      const row = [...document.querySelectorAll('#em-list tr')].find((r) => r.textContent.includes(addr));
      row.querySelector('[data-view]').click();
    }, to);
    await p.waitForSelector('.modal #em-frame, .modal #em-text');
    const frame = await p.$eval('.modal', (m) => {
      const f = m.querySelector('#em-frame');
      return f ? { sandbox: f.getAttribute('sandbox'), srcdoc: f.getAttribute('srcdoc') || '', title: f.title } : null;
    });
    if (frame) {
      eq(frame.sandbox, '', 'iframe sandbox="" (no scripts, no same-origin)');
      assert(frame.title, 'iframe has a title');
      assert(frame.srcdoc.length > 20, 'srcdoc has the HTML body');
      // a sandboxed frame without allow-same-origin is an opaque origin: the parent cannot reach into it
      const reachable = await p.$eval('#em-frame', (f) => { try { return !!f.contentDocument; } catch { return false; } });
      assert(!reachable, 'iframe document not reachable from the portal (opaque origin)');
    }
    includes(await textOf(p, '.modal'), to);
    await p.keyboard.press('Escape');
    await p.waitForFunction(() => !document.querySelector('.modal'));
    // filter by kind
    await p.select('#em-kind', 'welcome');
    await sleep(300);
    await settled(p);
    assert(p.url().includes('kind=welcome'), 'filter kept in the URL');
    assert(!(await textOf(p, '#em-list')).includes(to), 'test mail hidden by the welcome filter');
    await p.select('#em-kind', 'test');
    await sleep(300);
    await settled(p);
    await waitText(p, '#em-list', to);
    noErrors(p, [EXPECTED_HTTP, SANDBOX_BLOCKED]);
    await p.closeAll();
  });

  await suite.test('super admin: password-reset mail is listed and (outside production) its body is shown', async () => {
    const anon = new ctx.ApiClient();
    const fr = await anon.post('/auth/forgot-password', { email: USERS.student });
    assert(fr.status === 200 || fr.status === 202, `forgot-password → ${fr.status}`);
    const su = await ctx.ApiClient.as(USERS.super);
    let row;
    for (let i = 0; i < 30 && !row; i++) {
      row = ((await su.get('/email/outbox?kind=password_reset')).data || []).find((r) => r.to_email === USERS.student);
      if (!row) await sleep(200);
    }
    assert(row, 'password_reset row recorded');
    const p = await ctx.session('super');
    await ctx.goto(p, '/portal/admin/email.html?kind=password_reset');
    await settled(p);
    eq(await p.$eval('#em-kind', (s) => s.value), 'password_reset', 'filter restored from the URL');
    await tap(p, `[data-view="${row.id}"]`);
    await p.waitForSelector('.modal #em-frame, .modal #em-text, .modal #em-redacted, .modal .state');
    const detail = (await su.get(`/email/outbox/${row.id}`)).data;
    if (detail.redacted) {
      assert(await p.$('.modal #em-redacted'), 'redacted notice shown');
    } else if (detail.body_html) {
      includes(await p.$eval('.modal #em-frame', (f) => f.getAttribute('srcdoc')), 'reset-password.html');
    } else if (detail.body_text) {
      includes(await textOf(p, '.modal #em-text'), 'reset-password.html');
    }
    noErrors(p, [EXPECTED_HTTP, SANDBOX_BLOCKED]);
    await p.closeAll();
  });

  await suite.test('admin (no settings.manage): no menu entry, page → 403, API → 403', async () => {
    const admin = await ctx.session('admin');
    assert(!(await admin.$('.sidebar a[href="/portal/admin/email.html"]')), 'no menu entry for admin');
    await ctx.goto(admin, '/portal/admin/email.html');
    await admin.waitForFunction(() => location.pathname.endsWith('/403.html'));
    const api = await ctx.ApiClient.as(USERS.admin);
    eq((await api.get('/email/outbox')).status, 403, 'outbox API');
    eq((await api.post('/email/test', { to })).status, 403, 'test API');
    await admin.closeAll();
  });
}
