import fs from 'node:fs';
const W = '/Users/mac/Desktop/vidyora/website';
const files = ['index','about','contact','demo','free-sessions','teachers','videos','privacy','terms','404','courses/index','courses/school','courses/neet','courses/jee','courses/nursing'].map((f) => `${f}.html`);
let bad = 0;
for (const f of files) {
  const h = fs.readFileSync(`${W}/${f}`, 'utf8');
  const out = [];
  for (const m of h.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try { const j = JSON.parse(m[1]); if (!j['@context'] || !j['@type']) out.push('missing @context/@type'); }
    catch (e) { out.push('JSON error ' + e.message); }
  }
  const ids = [...h.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dup.length) out.push('dup ids ' + [...new Set(dup)].join(','));
  const h1 = (h.match(/<h1[\s>]/g) || []).length; if (h1 !== 1) out.push(`h1 x${h1}`);
  const lab = [...h.matchAll(/aria-labelledby="([^"]+)"/g)].flatMap((m) => m[1].split(' ')).filter((x) => !ids.includes(x));
  if (lab.length) out.push('dangling labelledby ' + lab.join(','));
  const html = [...h.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).filter((u) => /\.html(?:[?#]|$)/.test(u));
  if (html.length) out.push('.html links ' + html.join(','));
  const t = h.match(/<title>(.*?)<\/title>/)[1];
  console.log(`${out.length ? 'FAIL' : 'ok  '} ${f} [${t}] ${out.join(' | ')}`);
  if (out.length) bad++;
}
process.exit(bad ? 1 : 0);
