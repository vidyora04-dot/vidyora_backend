// Super admin: roles & permissions matrix (revoke → admin loses menu + 403 page + 403 API → restore),
// site settings reflected on the website, audit log.
import { tap, assert, eq, includes, noErrors, waitText, textOf, sleep, confirmModal, waitToast, EXPECTED_HTTP } from '../lib/harness.js';

const PERM = 'enquiries.read';

async function toggleAdminPerm(page, adminRoleId, wantChecked) {
  await ctx_goto(page, '/portal/admin/roles.html');
  const sel = `input[type="checkbox"][data-role="${adminRoleId}"][data-perm="${PERM}"]`;
  await page.waitForSelector(sel);
  const checked = await page.$eval(sel, (c) => c.checked);
  assert(checked !== wantChecked, `checkbox already ${checked}`);
  await page.$eval(sel, (c) => c.scrollIntoView({ block: 'center' }));
  await tap(page, sel);
  await page.waitForSelector(`[data-save="${adminRoleId}"]:not([disabled])`);
  await tap(page, `[data-save="${adminRoleId}"]`);
  await waitText(page, '.modal', wantChecked ? 'Grant' : 'Revoke');
  await confirmModal(page);
  await waitToast(page, 'Permissions saved for Admin');
}
let ctx_goto;

export default async function superadmin(suite, ctx) {
  suite.area('Super admin');
  ctx_goto = (page, p) => ctx.goto(page, p);
  const sa = await ctx.session('super');
  const roles = (await (await ctx.ApiClient.as('superadmin@vidyora.local')).get('/roles')).data;
  const adminRole = roles.find((r) => r.key === 'admin');
  const superRole = roles.find((r) => r.key === 'super_admin');

  await suite.test('roles matrix renders; super_admin column locked', async () => {
    await ctx.goto(sa, '/portal/admin/roles.html');
    await sa.waitForSelector(`input[data-role="${adminRole.id}"][data-perm="users.read"]`);
    const locked = await sa.$$eval(`input[data-role="${superRole.id}"]`, (cbs) => cbs.length > 0 && cbs.every((c) => c.disabled && c.checked));
    assert(locked, 'super admin checkboxes all checked + disabled');
    eq(await sa.$(`[data-save="${superRole.id}"]`), null, 'no save button for super admin');
    noErrors(sa, [EXPECTED_HTTP]);
  });

  await suite.test(`revoke ${PERM} from admin → admin loses menu item, page 403, API 403`, async () => {
    await toggleAdminPerm(sa, adminRole.id, false);
    const admin = await ctx.session('admin');
    const hrefs = await admin.$$eval('.sidebar .nav-link', (as) => as.map((a) => a.getAttribute('href')));
    assert(!hrefs.includes('/portal/admin/enquiries.html'), 'Enquiries hidden from menu');
    await ctx.goto(admin, '/portal/admin/enquiries.html');
    await admin.waitForSelector('.status-page__code');
    assert(admin.url().includes('/portal/403.html'), `admin at ${admin.url()}`);
    const status = await admin.evaluate(() => fetch('/api/v1/enquiries').then((r) => r.status));
    eq(status, 403, 'API status');
    // dashboard still works without the permission
    await ctx.goto(admin, '/portal/admin/index.html');
    await admin.waitForSelector('h1');
    await sleep(800);
    noErrors(admin, [EXPECTED_HTTP]);
    ctx.state.revokedAdminPage = admin;
  });

  await suite.test(`restore ${PERM} → admin regains access immediately`, async () => {
    await toggleAdminPerm(sa, adminRole.id, true);
    const admin = ctx.state.revokedAdminPage || await ctx.session('admin');
    await ctx.goto(admin, '/portal/admin/enquiries.html');
    await waitText(admin, 'h1', 'Enquiries');
    const hrefs = await admin.$$eval('.sidebar .nav-link', (as) => as.map((a) => a.getAttribute('href')));
    assert(hrefs.includes('/portal/admin/enquiries.html'), 'Enquiries back in the menu');
    eq(await admin.evaluate(() => fetch('/api/v1/enquiries').then((r) => r.status)), 200);
    await admin.closeAll();
  });

  await suite.test('admin cannot open roles editor for writing / settings / audit', async () => {
    const admin = await ctx.session('admin');
    await ctx.goto(admin, '/portal/admin/roles.html');
    await admin.waitForSelector(`input[data-role="${adminRole.id}"]`);
    const anyEnabled = await admin.$$eval('input[type="checkbox"][data-perm]', (cbs) => cbs.some((c) => !c.disabled));
    assert(!anyEnabled, 'admin sees read-only matrix');
    for (const p of ['/portal/admin/settings.html', '/portal/admin/audit.html']) {
      await ctx.goto(admin, p);
      await admin.waitForSelector('.status-page__code');
    }
    await admin.closeAll();
  });

  const settings = {
    contact_phone: '+91 98765 11122',
    whatsapp: '+91 98765 11123',
    contact_email: 'hello@vidyora-qa.in',
    support_hours: 'Mon–Sat, 9 am – 7 pm IST',
    contact_address: '12 QA Street, Jaipur, Rajasthan',
    youtube_url: 'https://youtube.com/@vidyoraqa',
  };

  await suite.test('site settings: invalid email rejected, valid save persists', async () => {
    await ctx.goto(sa, '/portal/admin/settings.html');
    await sa.waitForSelector('#settings-form [name="contact_email"]');
    const setVal = async (name, v) => {
      await sa.$eval(`#settings-form [name="${name}"]`, (el) => { el.value = ''; });
      await sa.type(`#settings-form [name="${name}"]`, v);
    };
    await setVal('contact_email', 'not-an-email');
    await tap(sa, '#settings-form [type="submit"]');
    await sa.waitForSelector('#settings-form [name="contact_email"][aria-invalid="true"]');
    for (const [k, v] of Object.entries(settings)) await setVal(k, v);
    await tap(sa, '#settings-form [type="submit"]');
    await waitToast(sa, 'Settings saved');
    await sa.reload({ waitUntil: 'networkidle0' });
    await sa.waitForSelector('#settings-form');
    eq(await sa.$eval('#settings-form [name="contact_phone"]', (i) => i.value), settings.contact_phone, 'persisted');
    noErrors(sa, [EXPECTED_HTTP]);
  });

  await suite.test('settings appear on website footer + contact page', async () => {
    const page = await ctx.newPage();
    await ctx.goto(page, '/');
    await page.waitForFunction(() => !document.querySelector('.footer-contact')?.hidden);
    const footer = await textOf(page, 'footer');
    includes(footer, settings.contact_phone);
    includes(footer, settings.contact_email);
    includes(footer, '12 QA Street');
    const tel = await page.$eval('footer a[data-setting="contact_phone"]', (a) => a.getAttribute('href'));
    eq(tel.replace(/\s/g, ''), 'tel:+919876511122', 'tel link');
    const wa = await page.$eval('footer a[data-setting="whatsapp"]', (a) => a.getAttribute('href'));
    includes(wa, 'wa.me/919876511123');
    await ctx.goto(page, '/contact.html');
    await sleep(300);
    const t = await textOf(page, 'main');
    includes(t, settings.contact_email, 'contact page shows email');
    includes(t, settings.contact_phone, 'contact page shows phone');
    noErrors(page);
    await page.closeAll();
  });

  await suite.test('audit log lists permission change and settings update', async () => {
    await ctx.goto(sa, '/portal/admin/audit.html');
    await sa.waitForSelector('#list table, #list .state');
    const t = await textOf(sa, '#list');
    includes(t, 'role.permissions.update');
    includes(t, 'login');
    await sa.type('#a-search', 'settings');
    await sleep(900);
    includes(await textOf(sa, '#list'), 'settings', 'settings action logged');
    noErrors(sa, [EXPECTED_HTTP]);
  });

  await sa.closeAll();
}
