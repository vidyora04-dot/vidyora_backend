// Minimal test harness + browser helpers shared by every spec.
// No test framework dependency: specs register `test(name, fn)` blocks that run in order.
import fs from 'node:fs';
import path from 'node:path';

export const PASSWORD = 'Vidyora@123';
export const USERS = {
  super: 'superadmin@vidyora.local',
  admin: 'admin@vidyora.local',
  teacher: 'teacher@vidyora.local',
  student: 'student@vidyora.local',
};

/* ------------------------------------------------------------------ */
/* Assertions                                                          */
/* ------------------------------------------------------------------ */
export class AssertionError extends Error {}
export function assert(cond, message = 'assertion failed') {
  if (!cond) throw new AssertionError(message);
}
export function eq(actual, expected, message = '') {
  if (actual !== expected) throw new AssertionError(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`.trim());
}
export function includes(haystack, needle, message = '') {
  if (!String(haystack).includes(needle)) {
    throw new AssertionError(`${message} expected text to include ${JSON.stringify(needle)}; got: ${JSON.stringify(String(haystack).slice(0, 400))}`.trim());
  }
}

/* ------------------------------------------------------------------ */
/* Suite                                                               */
/* ------------------------------------------------------------------ */
export function createSuite(ctx) {
  const results = [];
  let currentArea = 'general';
  return {
    results,
    area(name) { currentArea = name; },
    async test(name, fn) {
      const started = Date.now();
      const area = currentArea;
      ctx.currentTest = `${area} › ${name}`;
      try {
        await fn();
        results.push({ area, name, ok: true, ms: Date.now() - started });
        console.log(`  ✓ ${area} › ${name} (${Date.now() - started} ms)`);
      } catch (err) {
        results.push({ area, name, ok: false, ms: Date.now() - started, error: err });
        console.log(`  ✗ ${area} › ${name}\n      ${String(err && err.stack || err).split('\n').slice(0, 4).join('\n      ')}`);
        await ctx.screenshotAll(`FAIL-${area}-${name}`).catch(() => {});
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* Browser helpers                                                     */
/* ------------------------------------------------------------------ */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export { sleep };

/**
 * Wraps a puppeteer page: tracks console errors / page errors / failed requests so specs can
 * assert "no console errors". `allow` regexps are ignored (expected 401/403/404/409 responses).
 */
export function trackPage(page) {
  const errors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const loc = msg.location() && msg.location().url ? ` @ ${msg.location().url}` : '';
      errors.push(`console: ${msg.text()}${loc}`);
    }
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('requestfailed', (req) => {
    const f = req.failure();
    if (f && /ERR_ABORTED/.test(f.errorText)) return; // navigations away / cancelled
    errors.push(`requestfailed: ${req.url()} ${f && f.errorText}`);
  });
  page.qaErrors = errors;
  page.takeErrors = (allow = []) => {
    const out = errors.splice(0).filter((e) => !allow.some((re) => re.test(e)));
    return out;
  };
  return page;
}

/** Expected HTTP error responses logged by Chrome ("Failed to load resource: ... 401"). */
export const EXPECTED_HTTP = /Failed to load resource: the server responded with a status of (401|403|404|409)/;

export function noErrors(page, allow = [], label = '') {
  const errs = page.takeErrors(allow);
  if (errs.length) throw new AssertionError(`${label} console/page errors:\n    ${errs.join('\n    ')}`);
}

export async function waitText(page, selector, text, { timeout = 10000 } = {}) {
  try {
    await page.waitForFunction((sel, t) => {
      const els = document.querySelectorAll(sel);
      return [...els].some((el) => el.textContent.includes(t));
    }, { timeout }, selector, text);
  } catch {
    const got = await page.$$eval(selector, (els) => els.map((e) => e.textContent.trim().replace(/\s+/g, ' ')).join(' | ').slice(0, 600)).catch(() => '(none)');
    throw new AssertionError(`timed out waiting for "${text}" in ${selector}; found: ${got}`);
  }
}

export async function textOf(page, selector = 'body') {
  return page.$eval(selector, (el) => el.innerText.replace(/\s+/g, ' ')).catch(() => '');
}

/** Click the first element matching selector whose text contains `text`. */
export async function clickText(page, selector, text, { timeout = 10000 } = {}) {
  await waitText(page, selector, text, { timeout });
  const ok = await page.evaluate((sel, t) => {
    const el = [...document.querySelectorAll(sel)].find((e) => e.textContent.includes(t) && !e.disabled && e.offsetParent !== null)
      || [...document.querySelectorAll(sel)].find((e) => e.textContent.includes(t));
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    el.click();
    return true;
  }, selector, text);
  if (!ok) throw new AssertionError(`clickText: nothing to click for "${text}" in ${selector}`);
}

/** Click a button inside the table row (or card) containing `rowText`. */
export async function clickInRow(page, rowText, buttonSelector, { rowSelector = 'tr, .list__item, .card, li', timeout = 10000 } = {}) {
  await waitText(page, rowSelector, rowText, { timeout });
  const ok = await page.evaluate((rs, rt, bs) => {
    const rows = [...document.querySelectorAll(rs)].filter((r) => r.textContent.includes(rt) && r.querySelector(bs));
    // innermost matching row
    rows.sort((a, b) => a.textContent.length - b.textContent.length);
    const btn = rows[0] && rows[0].querySelector(bs);
    if (!btn) return false;
    btn.scrollIntoView({ block: 'center' });
    btn.click();
    return true;
  }, rowSelector, rowText, buttonSelector);
  if (!ok) throw new AssertionError(`clickInRow: no "${buttonSelector}" in row containing "${rowText}"`);
}

/** Fill a portal form field by its name inside `scope` (default: open modal). */
export async function fill(page, name, value, scope = '.modal') {
  const sel = `${scope} [name="${name}"]`;
  await page.waitForSelector(sel, { timeout: 10000 });
  const tag = await page.$eval(sel, (el) => `${el.tagName}:${el.type}`);
  if (tag.startsWith('SELECT')) {
    const ok = await page.$eval(sel, (el, v) => {
      const opt = [...el.options].find((o) => o.value === String(v)) || [...el.options].find((o) => o.textContent.includes(String(v)));
      if (!opt) return false;
      el.value = opt.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, value);
    if (!ok) {
      const opts = await page.$eval(sel, (el) => [...el.options].map((o) => `${o.value}=${o.textContent}`).join(', '));
      throw new AssertionError(`fill: option "${value}" not found in select ${name} (${opts})`);
    }
  } else if (tag.endsWith(':checkbox') || tag.endsWith(':radio')) {
    const checked = await page.$eval(sel, (el) => el.checked);
    if (checked !== !!value) await page.click(sel);
  } else if (/:(datetime-local|date|time)$/.test(tag)) {
    await page.$eval(sel, (el, v) => {
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
  } else {
    await page.$eval(sel, (el) => { el.value = ''; });
    await page.type(sel, String(value));
  }
}

/**
 * DOM click (scrolls into view, then element.click()). Used for buttons that a stacked toast may cover
 * at the pointer position; the toast stack is capped in the portal but tests run faster than toasts expire.
 */
export async function tap(page, selector, { timeout = 10000 } = {}) {
  await page.waitForSelector(selector, { timeout });
  await page.$eval(selector, (el) => { el.scrollIntoView({ block: 'center' }); el.click(); });
}

export async function submitModal(page) {
  // top-most modal's submit button
  await page.waitForSelector('.modal [data-submit]');
  await page.evaluate(() => { const all = document.querySelectorAll('.modal [data-submit]'); all[all.length - 1].click(); });
}

export async function waitModalClosed(page, { timeout = 10000 } = {}) {
  try {
    await page.waitForFunction(() => !document.querySelector('.modal'), { timeout });
  } catch {
    const err = await textOf(page, '.modal');
    throw new AssertionError(`modal did not close: ${err.slice(0, 500)}`);
  }
}

export async function waitToast(page, text, { timeout = 10000 } = {}) {
  await waitText(page, '.toast', text, { timeout });
}

export async function confirmModal(page) {
  await page.waitForSelector('.modal [data-confirm]', { timeout: 10000 });
  await page.evaluate(() => { const all = document.querySelectorAll('.modal [data-confirm]'); all[all.length - 1].click(); });
}

/** Wait until the portal's loading skeletons are gone. */
export async function settled(page, { timeout = 15000 } = {}) {
  await page.waitForFunction(() => !document.querySelector('.skeleton, .is-loading, [aria-busy="true"]'), { timeout }).catch(() => {});
  await sleep(150);
}

export function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); return p; }
export function slug(s) { return String(s).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 80); }
export { path };

/** Value for a portal datetime-local input (portal reads these as IST), `msFromNow` from now. */
export function istInput(msFromNow = 0) {
  return new Date(Date.now() + msFromNow + 330 * 60e3).toISOString().slice(0, 16);
}

/** Search a portal list toolbar box and wait for the list to reload. */
export async function search(page, selector, value) {
  await page.$eval(selector, (el) => { el.value = ''; });
  await page.type(selector, value);
  await sleep(700);
  await settled(page);
}

/** Fetch from inside the page (same cookies) → { status, type, disposition, size }. */
export async function pageFetch(page, url) {
  return page.evaluate(async (u) => {
    const r = await fetch(u, { credentials: 'same-origin' });
    const b = await r.arrayBuffer();
    return { status: r.status, type: r.headers.get('content-type'), disposition: r.headers.get('content-disposition'), size: b.byteLength, head: new TextDecoder().decode(b.slice(0, 5)) };
  }, url);
}
