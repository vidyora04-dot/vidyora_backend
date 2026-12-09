import puppeteer from 'puppeteer-core';
const SP = process.argv[2];
const O = 'http://localhost:5182';
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
async function shot(email, url, name, width = 1280) {
  const ctx = await b.createBrowserContext();
  const p = await ctx.newPage();
  await p.setViewport({ width, height: 900 });
  p.on('console', (m) => { if (m.type() === 'error') console.log('console', name, m.text()); });
  await p.goto(O + '/portal/login.html', { waitUntil: 'networkidle0' });
  await p.type('#login-form [name="email"]', email);
  await p.type('#login-form [name="password"]', 'Vidyora@123');
  await Promise.all([p.waitForNavigation({ waitUntil: 'networkidle0' }), p.click('#login-form [type="submit"]')]);
  await p.goto(O + url, { waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 1200));
  await p.screenshot({ path: `${SP}/${name}.png`, fullPage: true });
  await ctx.close();
}
await shot('admin@vidyora.local', '/portal/admin/index.html', 'dash');
await shot('superadmin@vidyora.local', '/portal/admin/system-health.html', 'health');
await shot('superadmin@vidyora.local', '/portal/admin/audit.html', 'audit');
await shot('superadmin@vidyora.local', '/portal/admin/system-health.html', 'health-m', 360);
await b.close();
