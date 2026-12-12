// §40 SEO infrastructure: site origin, the public page inventory, /sitemap.xml, /robots.txt, /llms.txt, /llms-full.txt.
// Everything here is built from data that exists (website files, published courses, site settings) — nothing invented.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config/env.js';
import { db } from '../../db/connection.js';
import { selfOrigin } from '../../middleware/security.js';
import { PUBLIC_COURSE_SQL, parseList } from '../curriculum/course-fields.js';
import { getAll as getSettings } from '../settings/settings.service.js';
import { publicOutline } from '../curriculum/learn.service.js';

/** The public origin: PUBLIC_ORIGIN, else (development / tests) the request's own origin. No trailing slash. */
export const siteOrigin = (req) => config.publicOrigin || selfOrigin(req);

/** Clean URL of a course detail page (§40: /course/<slug>; /courses/* stays the static category pages). */
export const coursePath = (slug) => `/course/${encodeURIComponent(slug)}`;

// Slugs are created as [a-z0-9-] (catalog schema); anything else under /course/ is a 404 without a DB lookup.
export const COURSE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// ---------------------------------------------------------------- static pages
// Order + priority + changefreq of the static pages (kept from the former website/sitemap.xml). Any other public page
// found in website/ (*.html, courses/*.html) is listed too with priority 0.5, unless it says <meta name="robots" noindex>.
const KNOWN = [
  ['/', 1.0], ['/courses/', 0.9], ['/courses/school', 0.9], ['/courses/neet', 0.9], ['/courses/jee', 0.9],
  ['/courses/nursing', 0.9], ['/demo', 0.8], ['/free-sessions', 0.8, 'daily'], ['/teachers', 0.7, 'weekly'],
  ['/videos', 0.7, 'weekly'], ['/about', 0.6], ['/contact', 0.6], ['/privacy', 0.3], ['/terms', 0.3],
];
// Never in the sitemap: the 404 page and the course detail template (its real URLs are /course/<slug>).
const EXCLUDED = new Set(['404.html', 'course.html']);

const fileOfPage = (p) => {
  const rel = p === '/' ? 'index.html' : p.endsWith('/') ? `${p.slice(1)}index.html` : `${p.slice(1)}.html`;
  return path.join(config.paths.website, rel);
};
const pageOfFile = (rel) => {
  const noExt = rel.replace(/\.html$/, '');
  if (noExt === 'index') return '/';
  return noExt.endsWith('/index') ? `/${noExt.slice(0, -'index'.length)}` : `/${noExt}`;
};

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', hellip: '…', middot: '·' };
const decodeEntities = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => {
  if (e[0] === '#') {
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
  }
  return ENTITIES[e.toLowerCase()] ?? m;
});

const metaCache = new Map(); // file → { mtimeMs, meta }
/** <title>, meta description and noindex of a website page (cached per mtime), or null when the file is missing. */
export function pageMeta(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (!st.isFile()) return null;
  const hit = metaCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.meta;
  const html = fs.readFileSync(file, 'utf8');
  const end = html.search(/<\/head>/i);
  const head = end >= 0 ? html.slice(0, end) : html;
  const attr = (re) => decodeEntities((head.match(re) || [])[1] || '').trim();
  const meta = {
    mtime: st.mtime,
    title: decodeEntities(((head.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '').trim()),
    description: attr(/<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i),
    noindex: /<meta\s+name=["']robots["']\s+content=["'][^"']*noindex/i.test(head),
  };
  metaCache.set(file, { mtimeMs: st.mtimeMs, meta });
  return meta;
}

function discoverPages() {
  const out = [];
  const scan = (dir, prefix) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.html') && !e.name.startsWith('.')) out.push(prefix + e.name);
    }
  };
  scan(config.paths.website, '');
  scan(path.join(config.paths.website, 'courses'), 'courses/');
  return out;
}

/** Public static pages: [{ path, file, lastmod, priority, changefreq, title, description }] (existing, indexable only). */
export function staticPages() {
  const seen = new Set();
  const out = [];
  const add = (p, priority, changefreq) => {
    if (seen.has(p)) return;
    seen.add(p);
    const file = fileOfPage(p);
    if (EXCLUDED.has(path.relative(config.paths.website, file).split(path.sep).join('/'))) return;
    const meta = pageMeta(file);
    if (!meta || meta.noindex) return;
    out.push({ path: p, file, lastmod: meta.mtime, priority, changefreq, title: meta.title, description: meta.description });
  };
  for (const [p, prio, freq] of KNOWN) add(p, prio, freq);
  for (const rel of discoverPages().sort()) if (!EXCLUDED.has(rel)) add(pageOfFile(rel), 0.5);
  return out;
}

// ---------------------------------------------------------------- courses
/** Every publicly visible course (is_active AND published) with what the sitemap / llms.txt need. */
export function publicCourseList() {
  return db.prepare(`
    SELECT c.id, c.slug, c.title, c.short_description, c.level, c.fee, c.fee_text, c.language,
           COALESCE(c.updated_at, c.published_at, c.created_at) AS lastmod,
           cat.slug AS category_slug, cat.name AS category_name
    FROM courses c JOIN categories cat ON cat.id = c.category_id
    WHERE ${PUBLIC_COURSE_SQL} ORDER BY cat.sort_order, cat.id, c.id`).all().map((c) => ({ ...c }));
}

/** Whether /course/<slug> is a real (public) page — legacy ?slug= URLs only redirect when it is. */
export const isPublicCourse = (slug) => !!db.prepare(`SELECT 1 FROM courses c WHERE c.slug = ? AND ${PUBLIC_COURSE_SQL}`).get(slug);

// ---------------------------------------------------------------- sitemap.xml
const xmlEscape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
/** W3C datetime (seconds precision, UTC) or null. */
export function w3cDate(v) {
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function sitemapXml(origin) {
  const urls = [
    ...staticPages().map((p) => ({ loc: origin + p.path, lastmod: w3cDate(p.lastmod), changefreq: p.changefreq, priority: p.priority })),
    ...publicCourseList().map((c) => ({ loc: origin + coursePath(c.slug), lastmod: w3cDate(c.lastmod), priority: 0.8 })),
  ];
  const lines = urls.map((u) => `  <url><loc>${xmlEscape(u.loc)}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}`
    + `${u.changefreq ? `<changefreq>${u.changefreq}</changefreq>` : ''}<priority>${u.priority.toFixed(1)}</priority></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${lines.join('\n')}\n</urlset>\n`;
}

// ---------------------------------------------------------------- robots.txt
// Search engines and AI answer engines are explicitly welcome on the public site (one group, so every listed crawler
// gets exactly the same rules as `*`). The JSON the website loads from /api/v1/public/ stays fetchable so crawlers that
// render JavaScript see the same course lists as visitors; it carries X-Robots-Tag: noindex, so it is never a result.
export const CRAWLERS = ['Googlebot', 'Bingbot', 'Applebot', 'DuckDuckBot', 'GPTBot', 'OAI-SearchBot', 'ChatGPT-User',
  'PerplexityBot', 'Perplexity-User', 'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'Google-Extended', 'Applebot-Extended'];

export function robotsTxt(origin) {
  return [
    '# VIDYORA robots.txt: the public website may be crawled, indexed and cited by search and AI answer engines.',
    'User-agent: *',
    ...CRAWLERS.map((c) => `User-agent: ${c}`),
    'Allow: /',
    'Allow: /api/v1/public/',
    'Disallow: /portal/',
    'Disallow: /api/',
    '',
    `Sitemap: ${origin}/sitemap.xml`,
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- llms.txt (https://llmstxt.org)
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
// Markdown link text / plain text from the DB: no line breaks, no link syntax that could break the list.
const mdText = (s) => oneLine(s).replace(/[[\]]/g, (c) => (c === '[' ? '(' : ')'));
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
export const formatFee = (fee) => (Number.isFinite(Number(fee)) && Number(fee) > 0 ? inr.format(Number(fee)) : null);

const SECTIONS = [
  ['Programs', ['/courses/', '/courses/school', '/courses/neet', '/courses/jee', '/courses/nursing']],
  ['Learn free', ['/demo', '/free-sessions', '/videos']],
  ['About VIDYORA', ['/about', '/teachers', '/contact']],
];
const OPTIONAL = ['/privacy', '/terms'];

function contactLines(s) {
  const out = [];
  if (s.contact_phone) out.push(`- Phone: ${oneLine(s.contact_phone)}`);
  if (s.whatsapp) out.push(`- WhatsApp: ${oneLine(s.whatsapp)}`);
  if (s.contact_email) out.push(`- Email: ${oneLine(s.contact_email)}`);
  if (s.contact_address) out.push(`- Address: ${oneLine(s.contact_address)}`);
  if (s.support_hours) out.push(`- Support hours: ${oneLine(s.support_hours)}`);
  if (s.youtube_url) out.push(`- YouTube: ${oneLine(s.youtube_url)}`);
  if (s.instagram_url) out.push(`- Instagram: ${oneLine(s.instagram_url)}`);
  return out;
}

function pageLink(origin, page) {
  const name = mdText(page.title.replace(/\s*[|–—-]\s*VIDYORA\s*$/i, '') || page.path);
  return `- [${name}](${origin}${page.path})${page.description ? `: ${oneLine(page.description)}` : ''}`;
}

function courseFacts(c) {
  const facts = [c.category_name, c.level, c.language, formatFee(c.fee) || oneLine(c.fee_text)].map(oneLine).filter(Boolean);
  return facts.length ? ` (${facts.join(' · ')})` : '';
}

function llmsHeader(origin, { full }) {
  const s = getSettings();
  const org = oneLine(s.org_name) || 'VIDYORA';
  const home = pageMeta(fileOfPage('/'));
  const lines = [
    `# ${org}`,
    '',
    `> ${org} is an Indian online coaching institute: small, interactive live classes with a maximum of 6 students per batch `
      + 'for school students (Classes 6–12), NEET and JEE aspirants and nursing students, with recordings, notes, tests and doubt support.',
    '',
  ];
  if (home?.description) lines.push(oneLine(home.description), '');
  lines.push(
    'Key facts:',
    `- Website: ${origin}/`,
    '- Classes are live and online, in batches of at most 6 students.',
    `- A free demo class can be booked at ${origin}/demo`,
    ...(s.tagline ? [`- Tagline: ${oneLine(s.tagline)}`] : []),
    ...contactLines(s),
    '',
  );
  if (full) lines.push(`This is the detailed version of ${origin}/llms.txt with every published course and its syllabus.`, '');
  return lines;
}

export function llmsTxt(origin) {
  const pages = new Map(staticPages().map((p) => [p.path, p]));
  const lines = llmsHeader(origin, { full: false });
  for (const [title, paths] of SECTIONS) {
    const items = paths.map((p) => pages.get(p)).filter(Boolean);
    if (items.length) lines.push(`## ${title}`, '', ...items.map((p) => pageLink(origin, p)), '');
  }
  const courses = publicCourseList();
  if (courses.length) {
    lines.push('## Courses', '', ...courses.map((c) => `- [${mdText(c.title)}](${origin}${coursePath(c.slug)})${courseFacts(c)}`
      + `${c.short_description ? `: ${oneLine(c.short_description)}` : ''}`), '');
  }
  const listed = new Set([...SECTIONS.flatMap(([, p]) => p), ...OPTIONAL]);
  const other = [...pages.values()].filter((p) => !listed.has(p.path));
  const optional = [...OPTIONAL.map((p) => pages.get(p)).filter(Boolean), ...other];
  lines.push('## Optional', '', ...optional.map((p) => pageLink(origin, p)),
    `- [Full course details for AI assistants](${origin}/llms-full.txt): every published course with its syllabus`,
    `- [Sitemap](${origin}/sitemap.xml)`, '');
  return lines.join('\n');
}

export function llmsFullTxt(origin) {
  const lines = llmsHeader(origin, { full: true });
  const courses = publicCourseList();
  const detail = db.prepare('SELECT description, overview, outcomes, requirements FROM courses WHERE id = ?');
  const subjects = db.prepare('SELECT name FROM subjects WHERE course_id = ? ORDER BY id');
  lines.push('## Courses', '');
  if (!courses.length) lines.push('No courses are published at the moment.', '');
  for (const c of courses) {
    const d = detail.get(c.id);
    lines.push(`### ${mdText(c.title)}`, '', `- URL: ${origin}${coursePath(c.slug)}`);
    if (c.category_name) lines.push(`- Category: ${oneLine(c.category_name)}`);
    if (c.level) lines.push(`- Level: ${oneLine(c.level)}`);
    if (c.language) lines.push(`- Language: ${oneLine(c.language)}`);
    const fee = formatFee(c.fee);
    if (fee || c.fee_text) lines.push(`- Fee: ${[fee, oneLine(c.fee_text)].filter(Boolean).join(' — ')}`);
    lines.push('- Batch size: maximum 6 students');
    const subj = subjects.all(c.id).map((r) => oneLine(r.name)).filter(Boolean);
    if (subj.length) lines.push(`- Subjects: ${subj.join(', ')}`);
    lines.push('');
    for (const t of [c.short_description, d?.description, d?.overview]) if (oneLine(t)) lines.push(oneLine(t), '');
    const outcomes = parseList(d?.outcomes).map(oneLine).filter(Boolean);
    if (outcomes.length) lines.push("What you'll learn:", ...outcomes.map((x) => `- ${x}`), '');
    const reqs = parseList(d?.requirements).map(oneLine).filter(Boolean);
    if (reqs.length) lines.push('Requirements:', ...reqs.map((x) => `- ${x}`), '');
    let outline = null;
    try { outline = publicOutline(c.slug); } catch { outline = null; }
    if (outline?.modules?.length) {
      lines.push('Syllabus:');
      outline.modules.forEach((m, i) => {
        lines.push(`${i + 1}. ${oneLine(m.title)}${m.description ? ` — ${oneLine(m.description)}` : ''}`);
        for (const l of m.lessons) lines.push(`   - ${oneLine(l.title)}${l.is_preview ? ' (free preview)' : ''}`);
      });
      lines.push('');
    }
  }
  return lines.join('\n');
}

/** §40: warn once at boot when the static pages' canonical origin differs from PUBLIC_ORIGIN (set-site-origin not run). */
export function staticOriginMismatch() {
  if (!config.publicOrigin) return null;
  try {
    const html = fs.readFileSync(fileOfPage('/'), 'utf8');
    const href = (html.match(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)["']/i) || [])[1];
    if (!href) return null;
    const origin = new URL(href).origin;
    return origin === config.publicOrigin ? null : origin;
  } catch { return null; }
}
