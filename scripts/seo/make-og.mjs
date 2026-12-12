// Renders 1200x630 Open Graph share images for the VIDYORA website with headless Chrome.
// Usage: node make-og.mjs <website/assets/img dir>
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire('/Users/mac/Desktop/vidyora/qa/package.json');
const puppeteer = require('puppeteer-core');
const OUT = process.argv[2];
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const variants = [
  { file: 'og-default.png', eyebrow: 'Online coaching in India', title: 'Live online classes<br><span>with just 6 per batch.</span>', chips: ['Classes 6–12', 'NEET-UG', 'JEE Main &amp; Advanced', 'Nursing'] },
  { file: 'og-school.png', eyebrow: 'School · Classes 6–12', title: 'Online tuition for<br><span>Classes 6–12.</span>', chips: ['CBSE', 'ICSE', 'State Boards', 'Max 6 per batch'] },
  { file: 'og-neet.png', eyebrow: 'NEET-UG preparation', title: 'Online NEET coaching<br><span>in batches of 6.</span>', chips: ['Physics', 'Chemistry', 'Biology', 'Mock tests'] },
  { file: 'og-jee.png', eyebrow: 'JEE Main &amp; Advanced', title: 'Online JEE coaching<br><span>in batches of 6.</span>', chips: ['Physics', 'Chemistry', 'Mathematics', 'Mock tests'] },
  { file: 'og-nursing.png', eyebrow: 'Nursing coaching', title: 'Online classes for<br><span>nursing students.</span>', chips: ['B.Sc. Nursing', 'GNM', 'ANM', 'Max 6 per batch'] },
];
const mark = `<svg viewBox="0 0 64 64" width="88" height="88"><rect width="64" height="64" rx="16" fill="#fff"/><path d="M16 20 L32 47 L48 20" fill="none" stroke="#17344A" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><path d="M24 20 L32 34 L40 20" fill="none" stroke="#1A8C86" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="32" cy="14" r="4" fill="#3FC1B7"/></svg>`;
const seats = Array.from({ length: 6 }, (_, i) => `<circle cx="${60 + (i % 3) * 90}" cy="${60 + Math.floor(i / 3) * 90}" r="32" fill="${i % 2 ? '#3FC1B7' : '#1A8C86'}" opacity="${0.55 + i * 0.07}"/>`).join('');
const html = (v) => `<!doctype html><html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
body{width:1200px;height:630px;font-family:-apple-system,"Helvetica Neue",Arial,sans-serif;background:linear-gradient(135deg,#0B1C29 0%,#17344A 55%,#1A5F66 100%);color:#fff;position:relative;overflow:hidden}
.ring{position:absolute;right:-140px;top:-140px;width:620px;height:620px;border-radius:50%;border:2px dashed rgba(63,193,183,.25)}
.seats{position:absolute;right:90px;top:150px}
.wrap{position:absolute;left:80px;top:70px;right:80px;bottom:60px;display:flex;flex-direction:column}
.brand{display:flex;align-items:center;gap:22px}
.brand b{font-size:46px;letter-spacing:.08em;font-weight:800}
.brand small{display:block;font-size:22px;color:#9FDCD6;letter-spacing:.04em;margin-top:4px;font-weight:600}
.eyebrow{margin-top:52px;font-size:24px;font-weight:700;color:#3FC1B7;text-transform:uppercase;letter-spacing:.12em}
h1{margin-top:14px;font-size:66px;line-height:1.08;font-weight:800;max-width:780px}
h1 span{color:#9FDCD6}
.chips{margin-top:auto;display:flex;gap:14px;flex-wrap:wrap}
.chip{font-size:24px;font-weight:700;padding:12px 22px;border-radius:999px;background:rgba(255,255,255,.1);border:2px solid rgba(255,255,255,.22)}
.url{position:absolute;right:80px;top:100px;font-size:22px;color:#C3D6E0;font-weight:600}
</style></head><body><div class="ring"></div>
<svg class="seats" width="300" height="210" viewBox="0 0 300 210" aria-hidden="true">${seats}</svg>
<div class="wrap"><div class="brand">${mark}<div><b>VIDYORA</b><small>Learn. Grow. Achieve.</small></div></div>
<p class="eyebrow">${v.eyebrow}</p><h1>${v.title}</h1>
<div class="chips">${v.chips.map((c) => `<span class="chip">${c}</span>`).join('')}</div></div>
<p class="url">Live · Interactive · Free demo class</p></body></html>`;
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1200, height: 630, deviceScaleFactor: 1 });
for (const v of variants) {
  await page.setContent(html(v), { waitUntil: 'load' });
  await page.screenshot({ path: path.join(OUT, v.file), type: 'png' });
  console.log('wrote', v.file);
}
await browser.close();
