// Portal smoke: every page of every role at 360 px and 1280 px — renders a heading, no console errors,
// no horizontal page scroll, no stuck loading skeletons; mobile sidebar toggle works.
import { assert, settled, sleep, tap, EXPECTED_HTTP } from '../lib/harness.js';

const PAGES = {
  super: ['admin/index', 'admin/reports', 'admin/users', 'admin/courses', 'admin/batches', 'admin/classes', 'admin/materials',
    'admin/tests', 'admin/test-edit', 'admin/assignments', 'admin/assignment', 'admin/enquiries', 'admin/announcements', 'admin/roles',
    'admin/settings', 'admin/email', 'admin/ai', 'admin/audit', 'ai', 'profile', 'notifications'],
  admin: ['admin/index', 'admin/reports', 'admin/users', 'admin/courses', 'admin/batches', 'admin/classes', 'admin/materials',
    'admin/tests', 'admin/assignments', 'admin/enquiries', 'admin/announcements', 'admin/roles', 'ai', 'profile', 'notifications'],
  teacher: ['teacher/index', 'teacher/batches', 'teacher/classes', 'teacher/materials', 'teacher/tests', 'teacher/test-edit',
    'teacher/assignments', 'teacher/assignment', 'teacher/doubts', 'teacher/announcements', 'ai', 'profile', 'notifications'],
  student: ['student/index', 'student/courses', 'student/timetable', 'student/materials', 'student/tests', 'student/test',
    'student/result', 'student/assignments', 'student/doubts', 'ai', 'student/progress', 'student/attendance', 'profile', 'notifications'],
};

export default async function portal(suite, ctx) {
  suite.area('Portal pages');
  for (const role of Object.keys(PAGES)) {
    for (const width of [360, 1280]) {
      await suite.test(`${role}: every page @${width}px`, async () => {
        const page = await ctx.session(role, { width, height: 820 });
        const problems = [];
        for (const p of PAGES[role]) {
          await ctx.goto(page, `/portal/${p}.html`);
          await page.waitForSelector('#main', { timeout: 10000 }).catch(() => problems.push(`${p}: no #main`));
          await settled(page);
          await sleep(200);
          const info = await page.evaluate(() => ({
            path: location.pathname,
            h1: document.querySelector('#main h1')?.textContent.trim() || '',
            text: document.querySelector('#main')?.innerText.trim() || '',
            skeleton: !!document.querySelector('#main .skeleton'),
            errorState: document.querySelector('#main .state--error, #main [data-retry]')?.textContent.trim().slice(0, 120) || '',
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            wide: [...document.querySelectorAll('#main *')].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1
              && !el.closest('.table-wrap, .matrix-wrap, [style*="overflow"]')).slice(0, 3).map((el) => `${el.tagName}.${el.className}`),
          }));
          if (!info.path.endsWith(`/${p}.html`)) problems.push(`${p}: redirected to ${info.path}`);
          // exam/result pages opened without ?id show an empty state instead of a page heading
          if (!info.h1 && !(['student/test', 'student/result'].includes(p) && info.text)) problems.push(`${p}: no h1`);
          if (info.skeleton) problems.push(`${p}: still loading`);
          if (info.errorState) problems.push(`${p}: error state "${info.errorState}"`);
          if (info.overflow > 1) problems.push(`${p}: horizontal overflow ${info.overflow}px (${info.wide.join(', ')})`);
          const errs = page.takeErrors([EXPECTED_HTTP]);
          if (errs.length) problems.push(`${p}: ${errs.join(' ; ')}`);
          if (width === 360 && ['admin/index', 'teacher/index', 'student/index'].includes(p)) await ctx.screenshot(page, `portal-${role}-${p}-360`);
        }
        if (width === 360) {
          // off-canvas sidebar opens + closes
          await tap(page, '[data-nav-toggle]');
          await page.waitForFunction(() => document.querySelector('#app-shell').classList.contains('is-nav-open'));
          const visible = await page.waitForFunction(() => document.querySelector('.sidebar').getBoundingClientRect().left >= -1, { timeout: 3000 }).then(() => true, () => false);
          if (!visible) problems.push('mobile sidebar not visible when open');
          await page.keyboard.press('Escape');
          await page.waitForFunction(() => !document.querySelector('#app-shell').classList.contains('is-nav-open'));
        }
        await page.closeAll();
        assert(!problems.length, `\n    ${problems.join('\n    ')}`);
      });
    }
  }
}
