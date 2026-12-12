// §40 Server-rendered course detail page: GET /course/<slug> fills website/course.html with the course so crawlers
// (and visitors without JavaScript) get the full page: title, meta, canonical, Open Graph / Twitter, H1, description,
// subjects, outcomes, curriculum outline and JSON-LD (Course + BreadcrumbList). The client script
// (assets/js/courses.js + curriculum.js) still runs on top of it and adds the interactive parts (free-preview dialog).
//
// Every value from the DB is HTML-escaped (utils/markdown.js escapeHtml) or JSON-encoded with "<", ">", "&" and
// U+2028/2029 escaped inside <script type="application/ld+json">. Replacements use functions, never "$" patterns.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config/env.js';
import { escapeHtml } from '../../utils/markdown.js';
import { publicCourseBySlug } from '../catalog/catalog.service.js';
import { publicOutline } from '../curriculum/learn.service.js';
import { getAll as getSettings } from '../settings/settings.service.js';
import { coursePath, formatFee } from './seo.service.js';

const esc = escapeHtml;
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

let template = { mtimeMs: -1, html: '' };
function loadTemplate() {
  const file = path.join(config.paths.website, 'course.html');
  const st = fs.statSync(file);
  if (st.mtimeMs !== template.mtimeMs) template = { mtimeMs: st.mtimeMs, html: fs.readFileSync(file, 'utf8') };
  return template.html;
}

// ---------------------------------------------------------------- template helpers
// Hooks are data-* attributes of course.html. A hook must be followed by whitespace, "=" or ">" so that
// data-course-lessons never matches data-course-lessons-row.
const hookRe = (hook) => `\\s${hook}(?=[\\s=>])`;
const openTagRe = (hook) => new RegExp(`<([a-z0-9]+)\\b([^>]*?${hookRe(hook)}[^>]*)>`, 'i');

/** Replace the content of the (non-nested) element carrying `hook` with `inner` (already-safe HTML). */
function setInner(html, hook, inner) {
  const m = openTagRe(hook).exec(html);
  if (!m) return html;
  const start = m.index + m[0].length;
  const close = html.indexOf(`</${m[1]}>`, start);
  if (close < 0) return html;
  return html.slice(0, start) + inner + html.slice(close);
}
/** Set / replace attribute `name` on the element carrying `hook` (value is escaped here). */
function setAttr(html, hook, name, value) {
  return html.replace(openTagRe(hook), (tag, tagName, attrs) => {
    const re = new RegExp(`\\s${name}="[^"]*"`);
    const a = re.test(attrs) ? attrs.replace(re, () => ` ${name}="${esc(value)}"`) : `${attrs} ${name}="${esc(value)}"`;
    return `<${tagName}${a}>`;
  });
}
const setHidden = (html, hook, hidden) => html.replace(openTagRe(hook), (tag, tagName, attrs) => {
  const clean = attrs.replace(/\shidden(?=[\s>]|$)/g, '');
  return `<${tagName}${clean}${hidden ? ' hidden' : ''}>`;
});
/** Head: replace the content attribute of <meta name|property="key">, or insert the tag before </head>. */
function setMeta(html, key, value, attr = 'name') {
  const re = new RegExp(`<meta\\s+${attr}="${key.replace(/[.:]/g, '\\$&')}"\\s+content="[^"]*">`, 'i');
  const tag = `<meta ${attr}="${key}" content="${esc(value)}">`;
  return re.test(html) ? html.replace(re, () => tag) : html.replace(/<\/head>/i, () => `  ${tag}\n</head>`);
}
const removeMeta = (html, key, attr = 'property') => html.replace(new RegExp(`\\s*<meta\\s+${attr}="${key.replace(/[.:]/g, '\\$&')}"\\s+content="[^"]*">`, 'i'), '');

/** JSON for a <script type="application/ld+json"> block: can never close the script element. */
export const jsonLd = (data) => JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

// ---------------------------------------------------------------- course helpers (mirror assets/js/courses.js)
const LANDING = { school: '/courses/school', nursing: '/courses/nursing', neet: '/courses/neet', jee: '/courses/jee' };
const CATEGORY_NAMES = { school: 'School Education', competitive: 'Competitive Exams', nursing: 'Nursing Education' };
export function landingFor(course) {
  const text = `${course.slug || ''} ${course.title || ''}`.toLowerCase();
  if (course.category_slug === 'competitive') {
    if (text.includes('neet')) return LANDING.neet;
    if (text.includes('jee')) return LANDING.jee;
    return '/courses/';
  }
  return LANDING[course.category_slug] || '/courses/';
}

// og:image per program landing page (files in website/assets/img, alt texts as on those pages).
const OG_IMAGES = {
  '/courses/school': { path: '/assets/img/og-school.png', alt: 'VIDYORA online tuition for Classes 6–12 – CBSE, ICSE, State Boards' },
  '/courses/neet': { path: '/assets/img/og-neet.png', alt: 'VIDYORA online NEET coaching in batches of 6 – Physics, Chemistry, Biology' },
  '/courses/jee': { path: '/assets/img/og-jee.png', alt: 'VIDYORA online JEE coaching in batches of 6 – Physics, Chemistry, Mathematics' },
  '/courses/nursing': { path: '/assets/img/og-nursing.png', alt: 'VIDYORA online classes for B.Sc. Nursing, GNM and ANM students' },
  default: { path: '/assets/img/og-default.png', alt: 'VIDYORA – live online classes with just 6 students per batch' },
};

/** ≤ max chars, cut at a word boundary, with an ellipsis when shortened. */
export function clip(text, max = 160) {
  const t = oneLine(text);
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:–—-]+$/, '')}…`;
}

/** Meta description / lead: short description, else the start of the description, else a factual default. */
export const courseSummary = (c) => oneLine(c.short_description) || clip(c.description)
  || `Small live batches (max 6 students) for ${oneLine(c.title)} at VIDYORA.`;

function fmtMinutes(min) {
  const n = Math.round(Number(min));
  if (!Number.isFinite(n) || n <= 0) return '';
  const h = Math.floor(n / 60);
  const m = n % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}
function isoDuration(min) {
  const n = Math.round(Number(min));
  if (!Number.isFinite(n) || n <= 0) return null;
  const h = Math.floor(n / 60);
  const m = n % 60;
  return `PT${h ? `${h}H` : ''}${m ? `${m}M` : ''}`;
}
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const LANG_CODES = { english: 'en', hindi: 'hi', punjabi: 'pa', bengali: 'bn', tamil: 'ta', telugu: 'te', marathi: 'mr', gujarati: 'gu', kannada: 'kn', malayalam: 'ml', urdu: 'ur', odia: 'or' };
function languages(text) {
  if (typeof text !== 'string' || !text.trim()) return 'en-IN';
  const codes = [...new Set(text.toLowerCase().split(/[^a-z]+/).map((w) => LANG_CODES[w]).filter(Boolean))];
  if (!codes.length) return text.trim();
  return codes.length === 1 ? codes[0] : codes;
}

const TYPES = {
  video: { label: 'Video', paths: ['M23 7l-7 5 7 5V7z', 'M1 5h15v14H1z'] },
  notes: { label: 'Notes', paths: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h8'] },
  live_class: { label: 'Live class', paths: ['M3 4h18v18H3z', 'M16 2v4', 'M8 2v4', 'M3 10h18'] },
  test: { label: 'Test', paths: ['M9 2h6v4H9z', 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2', 'M9 14l2 2 4-4'] },
  assignment: { label: 'Assignment', paths: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'] },
  text: { label: 'Reading', paths: ['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'] },
};
const svgIcon = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths.map((d) => `<path d="${d}"/>`).join('')}</svg>`;

/** Same markup as curriculum.js moduleBlock()/lessonRow(), minus the preview buttons (added by the client script). */
function curriculumHtml(modules) {
  return modules.map((m, i) => {
    const n = Number(m.lesson_count) || m.lessons.length;
    const dur = fmtMinutes(m.duration_min);
    const lessons = m.lessons.map((l) => {
      const t = TYPES[l.type] || { label: 'Lesson', paths: TYPES.text.paths };
      const ld = fmtMinutes(l.duration_min);
      return `<li class="curriculum__lesson" data-lesson="${esc(l.id)}" data-type="${esc(l.type)}">`
        + `<span class="curriculum__icon" title="${esc(t.label)}">${svgIcon(t.paths)}</span>`
        + `<div class="curriculum__lesson-main"><span class="curriculum__lesson-title">${esc(l.title)}</span>`
        + `<span class="curriculum__lesson-meta"><span>${esc(t.label)}</span>${ld ? `<span>· ${esc(ld)}</span>` : ''}</span></div>`
        + `${l.is_preview ? '<div class="curriculum__lesson-side"><span class="badge badge--preview">Free preview</span></div>' : ''}</li>`;
    }).join('');
    return `<details class="curriculum__module" data-module="${esc(m.id)}"${i === 0 ? ' open' : ''}><summary><span class="curriculum__module-head">`
      + `<span class="curriculum__module-num">Module ${i + 1}</span><span class="curriculum__module-title">${esc(m.title)}</span>`
      + `<span class="curriculum__module-meta">${esc(`${plural(n, 'lesson', 'lessons')}${dur ? ` · ${dur}` : ''}`)}</span></span></summary>`
      + `${m.description ? `<p class="curriculum__module-desc">${esc(m.description)}</p>` : ''}`
      + `<ol class="curriculum__lessons">${lessons}</ol></details>`;
  }).join('');
}

// ---------------------------------------------------------------- structured data
function courseJsonLd({ course, outline, url, origin, org, summary }) {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Course',
    '@id': `${url}#course`,
    name: course.title,
    description: clip(course.description || course.overview || summary, 500),
    url,
    inLanguage: languages(course.language),
    courseCode: course.slug,
    provider: { '@type': 'EducationalOrganization', '@id': `${origin}/#organization`, name: org, url: `${origin}/`, logo: `${origin}/assets/img/icon-512.png` },
  };
  if (course.cover_url) data.image = origin + course.cover_url;
  if (course.category_name) data.about = course.category_name;
  if (course.outcomes?.length) data.teaches = course.outcomes;
  if (course.requirements?.length) data.coursePrerequisites = course.requirements;
  if (course.level) data.educationalLevel = course.level;
  const instance = { '@type': 'CourseInstance', courseMode: 'Online', name: `${course.title} — live small-batch classes` };
  const workload = isoDuration(outline?.totals?.duration_min ?? course.curriculum_summary?.duration_min);
  if (workload) instance.courseWorkload = workload;
  data.hasCourseInstance = [instance];
  const fee = Number(course.fee);
  if (Number.isFinite(fee) && fee > 0) data.offers = [{ '@type': 'Offer', category: 'Paid', price: fee, priceCurrency: 'INR', url }];
  if (outline?.modules?.length) {
    data.syllabusSections = outline.modules.map((m) => {
      const s = { '@type': 'Syllabus', name: m.title };
      if (m.description) s.description = m.description;
      const t = isoDuration(m.duration_min);
      if (t) s.timeRequired = t;
      return s;
    });
  }
  return data;
}

function breadcrumbJsonLd({ course, url, origin, landing, categoryName }) {
  const items = [['Home', `${origin}/`], ['Courses', `${origin}/courses/`]];
  if (landing !== '/courses/') items.push([categoryName, origin + landing]);
  items.push([course.title, url]);
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map(([name, item], i) => ({ '@type': 'ListItem', position: i + 1, name, item })),
  };
}

// ---------------------------------------------------------------- render
/** Full HTML of /course/<slug>, or null when the course is not publicly visible (unknown / draft / archived / inactive). */
export function renderCoursePage(slug, origin) {
  let course;
  try { course = publicCourseBySlug(slug); } catch (err) {
    if (err?.status === 404 || err?.code === 'NOT_FOUND') return null;
    throw err;
  }
  let outline = null;
  try { outline = publicOutline(slug); } catch { outline = null; }
  const modules = (outline?.modules || []).filter((m) => m.lessons?.length);

  const settings = getSettings();
  const org = oneLine(settings.org_name) || 'VIDYORA';
  const title = oneLine(course.title) || 'Course';
  const summary = courseSummary(course);
  const url = origin + coursePath(course.slug);
  const categoryName = oneLine(course.category_name) || CATEGORY_NAMES[course.category_slug] || 'Courses';
  const landing = landingFor(course);
  const fee = formatFee(course.fee);
  const feeText = oneLine(course.fee_text);
  const coverAbs = course.cover_url ? origin + course.cover_url : '';

  let html = loadTemplate();
  // <html data-ssr>: the client script keeps the server's head (title, meta, canonical, JSON-LD) as it is.
  html = html.replace(/<html\b([^>]*)>/i, (m, attrs) => `<html${attrs} data-ssr>`);

  // ---- head
  const pageTitle = `${title} — Live Classes in Small Batches | ${org}`;
  html = html.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${esc(pageTitle)}</title>`);
  html = setMeta(html, 'description', summary);
  html = html.replace(/<link\s+rel="canonical"\s+href="[^"]*">/i, () => `<link rel="canonical" href="${esc(url)}">`);
  html = setMeta(html, 'og:title', `${title} | ${org}`, 'property');
  html = setMeta(html, 'og:description', summary, 'property');
  html = setMeta(html, 'og:url', url, 'property');
  // Social image: the course cover when uploaded, else the program image of the course's landing page (1200×630,
  // same files and alt texts as the static pages), else the site default.
  const program = OG_IMAGES[landing] || OG_IMAGES.default;
  const image = coverAbs || origin + program.path;
  const imageAlt = coverAbs ? `${title} cover image` : program.alt;
  html = setMeta(html, 'og:image', image, 'property');
  if (coverAbs) {
    html = removeMeta(html, 'og:image:type');
    html = removeMeta(html, 'og:image:width');
    html = removeMeta(html, 'og:image:height');
  } else {
    html = setMeta(html, 'og:image:type', 'image/png', 'property');
    html = setMeta(html, 'og:image:width', '1200', 'property');
    html = setMeta(html, 'og:image:height', '630', 'property');
  }
  html = setMeta(html, 'og:image:alt', imageAlt, 'property');
  html = setMeta(html, 'twitter:card', 'summary_large_image');
  html = setMeta(html, 'twitter:image', image);
  html = setMeta(html, 'twitter:image:alt', imageAlt);
  html = setMeta(html, 'twitter:title', `${title} | ${org}`);
  html = setMeta(html, 'twitter:description', summary);
  const ld = courseJsonLd({ course, outline: modules.length ? { ...outline, modules } : outline, url, origin, org, summary });
  const crumbs = breadcrumbJsonLd({ course: { ...course, title }, url, origin, landing, categoryName });
  html = html.replace(/<\/head>/i, () => `  <script type="application/ld+json" id="course-jsonld" data-ssr>${jsonLd(ld)}</script>\n`
    + `  <script type="application/ld+json" id="breadcrumb-jsonld">${jsonLd(crumbs)}</script>\n</head>`);

  // ---- hero
  html = setInner(html, 'data-crumb-category', esc(categoryName));
  html = setAttr(html, 'data-crumb-category', 'href', landing);
  html = setInner(html, 'data-crumb-current', esc(title));
  html = setInner(html, 'data-course-badges', `<span class="badge">${esc(categoryName)}</span>`
    + `${course.level ? `<span class="badge badge--navy">${esc(course.level)}</span>` : ''}<span class="badge badge--gold">Max 6 students per batch</span>`);
  html = setInner(html, 'data-course-title', esc(title));
  html = setInner(html, 'data-course-lead', esc(summary));

  // ---- body
  html = setHidden(html, 'data-detail-loading', true);
  html = setHidden(html, 'data-detail-body', false);
  html = html.replace(/\s*<noscript>[\s\S]*?<\/noscript>/i, ''); // the content is right here without JavaScript
  if (course.cover_url) {
    html = setHidden(html, 'data-course-cover-wrap', false);
    html = setAttr(html, 'data-course-cover', 'src', course.cover_url);
    html = setAttr(html, 'data-course-cover', 'alt', `${title} cover image`);
  }
  html = setInner(html, 'data-course-desc', esc(oneLine(course.description) ? course.description : summary));
  const overview = typeof course.overview === 'string' ? course.overview.trim() : '';
  if (overview) {
    html = setInner(html, 'data-course-overview', overview.split(/\n{2,}/).filter((p) => p.trim()).map((p) => `<p>${esc(p)}</p>`).join(''));
    html = setHidden(html, 'data-course-overview', false);
  }
  const list = (wrap, hook, items) => {
    const arr = (items || []).filter((x) => typeof x === 'string' && x.trim());
    if (!arr.length) return;
    html = setInner(html, hook, arr.map((t) => `<li>${esc(t)}</li>`).join(''));
    html = setHidden(html, wrap, false);
  };
  list('data-course-outcomes-wrap', 'data-course-outcomes', course.outcomes);
  list('data-course-requirements-wrap', 'data-course-requirements', course.requirements);
  const subjects = (course.subjects || []).map((s) => oneLine(s.name)).filter(Boolean);
  html = setInner(html, 'data-course-subjects', subjects.length
    ? subjects.map((s) => `<li>${esc(s)}</li>`).join('') : '<li>Subject list will be shared during your free demo.</li>');

  html = setInner(html, 'data-course-level', esc(course.level || '—'));
  if (oneLine(course.language)) {
    html = setInner(html, 'data-course-language', esc(oneLine(course.language)));
    html = setHidden(html, 'data-course-language-row', false);
  }
  if (fee) {
    html = setInner(html, 'data-course-fee', esc(fee));
    if (feeText) { html = setInner(html, 'data-course-fee-note', esc(feeText)); html = setHidden(html, 'data-course-fee-note', false); }
  } else html = setInner(html, 'data-course-fee', esc(feeText || 'Shared after your free demo'));
  const sum = course.curriculum_summary;
  if (sum && Number(sum.lessons) > 0) {
    const dur = fmtMinutes(sum.duration_min);
    html = setInner(html, 'data-course-lessons', esc(`${plural(Number(sum.modules) || 0, 'module', 'modules')} · ${plural(Number(sum.lessons), 'lesson', 'lessons')}${dur ? ` · ${dur}` : ''}`));
    html = setHidden(html, 'data-course-lessons-row', false);
  }
  html = setAttr(html, 'data-course-demo', 'href', `/demo?course=${encodeURIComponent(title)}`);
  html = setAttr(html, 'data-preview-demo', 'href', `/demo?course=${encodeURIComponent(title)}`);
  html = setAttr(html, 'data-course-landing', 'href', landing);

  // ---- curriculum outline (published lessons only, as the public API)
  if (modules.length) {
    const totals = outline.totals || {};
    const lessons = Number(totals.lessons) || modules.reduce((s, m) => s + m.lessons.length, 0);
    const dur = fmtMinutes(totals.duration_min);
    const previews = Number(totals.previews) || 0;
    html = setInner(html, 'data-curriculum-summary', esc([plural(modules.length, 'module', 'modules'), plural(lessons, 'lesson', 'lessons'),
      dur ? `${dur} total` : '', previews ? plural(previews, 'free preview', 'free previews') : ''].filter(Boolean).join(' · ')));
    html = setInner(html, 'data-curriculum-list', curriculumHtml(modules));
    html = html.replace(/(<section\b[^>]*\bid="course-curriculum"[^>]*?)\shidden(?=[\s>])/i, (m, a) => a);
    if (!previews) html = html.replace(/<p class="curriculum__note">/, () => '<p class="curriculum__note" hidden>');
  }
  return html;
}
