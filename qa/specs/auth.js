// Auth: register, login per role, wrong password, logout, forgot/reset password, ?next redirect,
// 403 page, suspended user blocked.
import { assert, eq, includes, noErrors, waitText, textOf, sleep, PASSWORD, USERS, EXPECTED_HTTP } from '../lib/harness.js';

const path = (page) => { const u = new URL(page.url()); return u.pathname + u.search; };

export default async function auth(suite, ctx) {
  suite.area('Auth');
  const stamp = Date.now().toString(36);
  const newStudent = { name: 'Qa Registered Student', email: `qa.reg.${stamp}@example.in`, phone: '98200 12345', password: 'QaStudent#2026' };
  ctx.state.newStudent = newStudent;

  await suite.test('register a new student → lands on student dashboard', async () => {
    const page = await ctx.newPage({ width: 360, height: 800 });
    await ctx.goto(page, '/portal/register.html');
    await page.waitForSelector('#register-form');
    const f = '#register-form';
    await page.type(`${f} [name="name"]`, newStudent.name);
    await page.type(`${f} [name="email"]`, newStudent.email);
    await page.type(`${f} [name="phone"]`, newStudent.phone);
    await page.type(`${f} [name="password"]`, newStudent.password);
    await page.type(`${f} [name="confirm"]`, 'mismatch-123');
    await page.click(`${f} [type="submit"]`);
    await waitText(page, `${f} .field__error`, 'match');
    await page.$eval(`${f} [name="confirm"]`, (i) => { i.value = ''; });
    await page.type(`${f} [name="confirm"]`, newStudent.password);
    await page.select(`${f} [name="class_level"]`, await page.$eval(`${f} [name="class_level"] option:nth-child(3)`, (o) => o.value));
    await page.type(`${f} [name="city"]`, 'Jaipur');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click(`${f} [type="submit"]`)]);
    assert(path(page).startsWith('/portal/student/'), `landed on ${path(page)}`);
    await waitText(page, '.user-menu__name', newStudent.name);
    noErrors(page, [EXPECTED_HTTP]);
    // duplicate email shows a clear error
    const p2 = await ctx.newPage();
    await ctx.goto(p2, '/portal/register.html');
    await p2.type('#register-form [name="name"]', 'Dup');
    await p2.type('#register-form [name="email"]', newStudent.email);
    await p2.type('#register-form [name="phone"]', '9820012345');
    await p2.type('#register-form [name="password"]', 'Whatever#123');
    await p2.type('#register-form [name="confirm"]', 'Whatever#123');
    await p2.click('#register-form [type="submit"]');
    await waitText(p2, '[data-form-alert]', 'already exists');
    await page.closeAll(); await p2.closeAll();
  });

  const homes = { super: '/portal/admin/', admin: '/portal/admin/', teacher: '/portal/teacher/', student: '/portal/student/' };
  for (const role of Object.keys(homes)) {
    await suite.test(`login as ${role} → ${homes[role]}`, async () => {
      const page = await ctx.session(role);
      assert(path(page).startsWith(homes[role]), `landed on ${path(page)}`);
      await page.waitForSelector('.sidebar .nav-link');
      await sleep(300);
      noErrors(page, [EXPECTED_HTTP]);
      await page.closeAll();
    });
  }

  await suite.test('wrong password shows an error and stays on login', async () => {
    const page = await ctx.newPage();
    await ctx.goto(page, '/portal/login.html');
    await page.type('#login-form [name="email"]', USERS.admin);
    await page.type('#login-form [name="password"]', 'wrong-password');
    await page.click('#login-form [type="submit"]');
    await waitText(page, '[data-form-alert]', 'Invalid email or password');
    assert(path(page).startsWith('/portal/login.html'), 'still on login');
    await page.closeAll();
  });

  await suite.test('logout from the user menu ends the session', async () => {
    const page = await ctx.session('teacher');
    await page.click('[data-user-toggle]');
    await page.waitForSelector('#user-menu-panel:not([hidden]) [data-logout]');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('[data-logout]')]);
    assert(path(page).startsWith('/portal/login.html'), `after logout at ${path(page)}`);
    await ctx.goto(page, '/portal/teacher/index.html');
    await page.waitForSelector('#login-form');
    assert(path(page).startsWith('/portal/login.html?next='), `protected page redirect after logout: ${path(page)}`);
    await page.closeAll();
  });

  await suite.test('protected page → login?next= → back to that page after login', async () => {
    const page = await ctx.newPage();
    await ctx.goto(page, '/portal/admin/users.html?tab=teacher');
    await page.waitForSelector('#login-form');
    eq(path(page), `/portal/login.html?next=${encodeURIComponent('/portal/admin/users.html?tab=teacher')}`);
    await waitText(page, '.alert', 'sign in to continue');
    await page.type('#login-form [name="email"]', USERS.admin);
    await page.type('#login-form [name="password"]', PASSWORD);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#login-form [type="submit"]')]);
    eq(path(page), '/portal/admin/users.html?tab=teacher');
    await waitText(page, 'h1', 'Users');
    // open-redirect protection
    await page.closeAll();
    const p2 = await ctx.newPage();
    await ctx.login(p2, USERS.admin, PASSWORD, { next: '//evil.example.com/x' });
    assert(new URL(p2.url()).origin === ctx.origin && path(p2).startsWith('/portal/admin/'), `open redirect blocked: ${p2.url()}`);
    await p2.closeAll();
  });

  await suite.test('forbidden page shows the 403 page (student → admin, teacher → roles)', async () => {
    const page = await ctx.session('student');
    await ctx.goto(page, '/portal/admin/users.html');
    await page.waitForSelector('.status-page__code');
    assert(path(page).startsWith('/portal/403.html'), `student at ${path(page)}`);
    includes(await textOf(page, 'main'), 'don’t have access');
    await page.closeAll();
    const t = await ctx.session('teacher');
    await ctx.goto(t, '/portal/admin/roles.html');
    await t.waitForSelector('.status-page__code');
    assert(path(t).startsWith('/portal/403.html'), `teacher at ${path(t)}`);
    // teacher sidebar never offers admin pages
    await ctx.goto(t, '/portal/teacher/index.html');
    const hrefs = await t.$$eval('.sidebar .nav-link', (as) => as.map((a) => a.getAttribute('href')));
    assert(!hrefs.some((h) => h.includes('/admin/')), 'teacher menu has no admin links');
    await t.closeAll();
  });

  await suite.test('forgot password → dev reset link → new password works, old fails, link single-use', async () => {
    const page = await ctx.newPage({ width: 360, height: 800 });
    await ctx.goto(page, '/portal/login.html');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('a[href="/portal/forgot-password.html"]')]);
    await page.type('#forgot-form [name="email"]', newStudent.email);
    await page.click('#forgot-form [type="submit"]');
    await waitText(page, '#done', 'a reset link has been sent');
    const link = await page.$eval('#done a[href*="reset-password.html?token="]', (a) => a.getAttribute('href'));
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#done a[href*="reset-password.html?token="]')]);
    const newPass = 'QaReset#2026!';
    await page.type('#reset-form [name="new_password"]', newPass);
    await page.type('#reset-form [name="confirm"]', newPass);
    await page.click('#reset-form [type="submit"]');
    await waitText(page, '#box', 'Password updated');
    assert(!page.url().includes('token='), 'token stripped from URL');
    // reuse the link → error
    await ctx.goto(page, link);
    await page.type('#reset-form [name="new_password"]', 'Another#2026');
    await page.type('#reset-form [name="confirm"]', 'Another#2026');
    await page.click('#reset-form [type="submit"]');
    await waitText(page, '[data-form-alert]', 'invalid or has expired');
    // unknown email still says "check your inbox" without a link (no enumeration)
    await ctx.goto(page, '/portal/forgot-password.html');
    await page.type('#forgot-form [name="email"]', 'nobody.here@example.in');
    await page.click('#forgot-form [type="submit"]');
    await waitText(page, '#done', 'a reset link has been sent');
    eq(await page.$('#done a[href*="token="]'), null, 'no link for unknown email');
    await page.closeAll();
    // old password fails, new works
    const p2 = await ctx.newPage();
    await ctx.goto(p2, '/portal/login.html');
    await p2.type('#login-form [name="email"]', newStudent.email);
    await p2.type('#login-form [name="password"]', newStudent.password);
    await p2.click('#login-form [type="submit"]');
    await waitText(p2, '[data-form-alert]', 'Invalid email or password');
    await p2.closeAll();
    const p3 = await ctx.newPage();
    await ctx.login(p3, newStudent.email, newPass);
    assert(path(p3).startsWith('/portal/student/'), 'login with new password');
    newStudent.password = newPass;
    await p3.closeAll();
  });

  await suite.test('suspended user cannot log in', async () => {
    const page = await ctx.newPage();
    await ctx.goto(page, '/portal/login.html');
    await page.type('#login-form [name="email"]', 'vikram.joshi@example.in');
    await page.type('#login-form [name="password"]', PASSWORD);
    await page.click('#login-form [type="submit"]');
    await waitText(page, '[data-form-alert]', 'suspended');
    assert(path(page).startsWith('/portal/login.html'), 'stays on login');
    await page.closeAll();
  });

  await suite.test('portal root redirects by role; already-signed-in login page forwards', async () => {
    const page = await ctx.session('teacher');
    await ctx.goto(page, '/portal/');
    await page.waitForSelector('#main');
    assert(path(page).startsWith('/portal/teacher/'), `portal root → ${path(page)}`);
    await ctx.goto(page, '/portal/login.html');
    await page.waitForSelector('#main');
    assert(path(page).startsWith('/portal/teacher/'), `login page while signed in → ${path(page)}`);
    await page.closeAll();
    const anon = await ctx.newPage();
    await ctx.goto(anon, '/portal/');
    await anon.waitForSelector('#login-form');
    await anon.closeAll();
  });
}
