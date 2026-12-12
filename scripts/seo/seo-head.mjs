// Regenerates the <head> SEO block (title, meta, Open Graph, Twitter, JSON-LD) of every public website page.
// Idempotent: run again after editing page bodies (FAQ + breadcrumb JSON-LD are built from the visible HTML).
// Usage: node seo-head.mjs [/path/to/website]
import fs from 'node:fs';
import path from 'node:path';

const W = process.argv[2] || '/Users/mac/Desktop/vidyora/website';
const ORIGIN = (fs.readFileSync(path.join(W, 'index.html'), 'utf8').match(/<link rel="canonical" href="(https?:\/\/[^/"]+)\//) || [])[1];
if (!ORIGIN) throw new Error('origin not found in index.html canonical');
const O = ORIGIN;
const PHONE = '+91-70151-32711';
const ORG_ID = `${O}/#organization`;
const SITE_ID = `${O}/#website`;
const ORG_DESC = 'VIDYORA is an India-based online coaching institute teaching live, interactive classes in small batches of at most 6 students: school tuition for Classes 6–12 (CBSE, ICSE, State Boards), NEET-UG and JEE Main & Advanced preparation, and classes for B.Sc. Nursing, GNM and ANM students.';
const img = (name) => `${O}/assets/img/${name}`;
const orgRef = { '@type': 'EducationalOrganization', '@id': ORG_ID, name: 'VIDYORA', url: `${O}/` };
const siteRef = { '@type': 'WebSite', '@id': SITE_ID, name: 'VIDYORA', url: `${O}/` };
const ORG_FULL = {
  '@context': 'https://schema.org',
  '@type': 'EducationalOrganization',
  '@id': ORG_ID,
  name: 'VIDYORA',
  url: `${O}/`,
  logo: { '@type': 'ImageObject', url: img('icon-512.png'), width: 512, height: 512 },
  image: img('og-default.png'),
  slogan: 'Learn. Grow. Achieve.',
  description: ORG_DESC,
  telephone: PHONE,
  contactPoint: [{ '@type': 'ContactPoint', telephone: PHONE, contactType: 'customer support', areaServed: 'IN' }],
  areaServed: { '@type': 'Country', name: 'India' },
  knowsLanguage: ['en', 'hi'],
  knowsAbout: ['Online tuition for Classes 6–12', 'CBSE, ICSE and State Board syllabus', 'NEET-UG preparation', 'JEE Main and JEE Advanced preparation', 'B.Sc. Nursing', 'GNM nursing', 'ANM nursing'],
};

const course = (url, name, description, educationalLevel, teaches, audienceType, image) => ({
  '@context': 'https://schema.org',
  '@type': 'Course',
  '@id': `${url}#course`,
  name,
  description,
  url,
  image,
  provider: orgRef,
  inLanguage: 'en-IN',
  educationalLevel,
  teaches,
  audience: { '@type': 'EducationalAudience', educationalRole: 'student', audienceType },
  hasCourseInstance: [{ '@type': 'CourseInstance', courseMode: 'Online', courseWorkload: 'Live online classes in batches of at most 6 students, with recordings, notes, tests and doubt support' }],
});

const PAGES = [
  { file: 'index.html', title: 'Online Coaching in Batches of 6 – NEET, JEE, 6–12 | VIDYORA',
    desc: 'Live online classes in batches of max 6 for Classes 6–12 (CBSE, ICSE, State Boards), NEET, JEE and Nursing. Recordings, notes, tests. Free demo.',
    type: 'WebPage', image: 'og-default.png', alt: 'VIDYORA – live online classes with just 6 students per batch', home: true, org: true },
  { file: 'about.html', title: 'About VIDYORA – Small-Batch Online Coaching in India',
    desc: 'VIDYORA is an India-based online coaching institute teaching live batches of max 6 students. Our mission, teaching approach and how classes work.',
    type: 'AboutPage', image: 'og-default.png', alt: 'VIDYORA – live online classes with just 6 students per batch', org: true, mainEntityOrg: true },
  { file: 'contact.html', title: 'Contact VIDYORA – Courses, Fees & Free Demo Enquiries',
    desc: 'Contact VIDYORA about courses, batch timings and fees, or get help with your student account. Call or send a message – or book a free demo class.',
    type: 'ContactPage', image: 'og-default.png', alt: 'VIDYORA – live online classes with just 6 students per batch', org: true, mainEntityOrg: true },
  { file: 'demo.html', title: 'Book a Free Demo Class – NEET, JEE, School | VIDYORA',
    desc: 'Book a free live demo class for Classes 6–12, NEET, JEE or Nursing. Meet the teacher and try a 6-student batch – no payment needed. We call to fix a time.',
    type: 'WebPage', image: 'og-default.png', alt: 'VIDYORA – book a free live demo class' },
  { file: 'free-sessions.html', title: 'Free Live Online Classes – NEET, JEE, School | VIDYORA',
    desc: 'Free live online sessions for School, NEET, JEE and Nursing students. See upcoming dates and times in IST and reserve your seat – no payment needed.',
    type: 'CollectionPage', image: 'og-default.png', alt: 'VIDYORA – free live online sessions' },
  { file: 'teachers.html', title: 'Our Teachers – NEET, JEE, School & Nursing | VIDYORA',
    desc: 'Meet VIDYORA teachers for Classes 6–12, NEET, JEE and Nursing: subjects, qualifications and experience. Every teacher takes live batches of max 6.',
    type: 'CollectionPage', image: 'og-default.png', alt: 'VIDYORA teachers – live batches of at most 6 students' },
  { file: 'videos.html', title: 'Free Video Lessons – NEET, JEE, School, Nursing | VIDYORA',
    desc: 'Free video lessons by VIDYORA teachers for School, NEET, JEE and Nursing students. Watch in privacy-enhanced mode, then ask doubts in a free live session.',
    type: 'CollectionPage', image: 'og-default.png', alt: 'VIDYORA – free video lessons' },
  { file: 'privacy.html', title: 'Privacy Policy (Draft) | VIDYORA',
    desc: 'Draft privacy policy for VIDYORA: what we collect for enquiries and student accounts, class recordings, the AI study assistant and your data rights.',
    type: 'WebPage', image: 'og-default.png', alt: 'VIDYORA – Learn. Grow. Achieve.' },
  { file: 'terms.html', title: 'Terms of Use (Draft) | VIDYORA',
    desc: 'Draft terms of use for the VIDYORA website, student portal, live classes, free demos and free sessions. Pending legal review.',
    type: 'WebPage', image: 'og-default.png', alt: 'VIDYORA – Learn. Grow. Achieve.' },
  { file: '404.html', title: 'Page Not Found | VIDYORA',
    desc: 'The page you are looking for could not be found. Explore VIDYORA courses or book a free demo class.',
    type: null, image: 'og-default.png', alt: 'VIDYORA – Learn. Grow. Achieve.', noindex: true },
  { file: 'courses/index.html', title: 'Online Courses: Classes 6–12, NEET, JEE, Nursing | VIDYORA',
    desc: 'Compare VIDYORA online courses: Classes 6–12, NEET, JEE, B.Sc. Nursing, GNM and ANM. Live batches of max 6 with recordings, notes and tests.',
    type: 'CollectionPage', image: 'og-default.png', alt: 'VIDYORA online courses – School, NEET, JEE and Nursing',
    extra: (url) => [{
      '@context': 'https://schema.org',
      '@type': 'ItemList',
      '@id': `${url}#programs`,
      name: 'VIDYORA online programs',
      numberOfItems: 4,
      itemListOrder: 'https://schema.org/ItemListUnordered',
      itemListElement: [
        ['School tuition for Classes 6–12', '/courses/school'],
        ['NEET-UG coaching', '/courses/neet'],
        ['JEE Main & Advanced coaching', '/courses/jee'],
        ['Nursing classes (B.Sc. Nursing, GNM, ANM)', '/courses/nursing'],
      ].map(([name, p], i) => ({ '@type': 'ListItem', position: i + 1, name, url: `${O}${p}` })),
    }], mainEntityId: '#programs' },
  { file: 'courses/school.html', title: 'Online Tuition for Classes 6–12 (CBSE, ICSE) | VIDYORA',
    desc: 'Online tuition for Classes 6–12 (CBSE, ICSE, State Boards) in live batches of max 6. Subject-wise 6–10; PCB, PCM, Commerce, Arts 11–12. Free demo.',
    type: 'WebPage', image: 'og-school.png', alt: 'VIDYORA online tuition for Classes 6–12 – CBSE, ICSE, State Boards',
    extra: (url) => [course(url, 'Online Tuition for Classes 6–12 in Small Live Batches',
      'Live online tuition for school students in Classes 6–12 (CBSE, ICSE and State Boards) in batches of at most 6 students. Classes 6–10 subject-wise (Mathematics, Science, English, Social Science); Classes 11–12 stream-wise (Medical PCB, Non-Medical PCM, Commerce, Arts/Humanities). Includes recordings, notes, worksheets, tests and doubt support.',
      'Classes 6–12 (school)', ['Mathematics', 'Science', 'English', 'Social Science', 'Physics', 'Chemistry', 'Biology', 'Accountancy', 'Business Studies', 'Economics', 'History', 'Political Science', 'Geography'],
      'School students in Classes 6–12', img('og-school.png'))], mainEntityId: '#course' },
  { file: 'courses/neet.html', title: 'Online NEET Coaching in Small Batches of 6 | VIDYORA',
    desc: 'Online NEET-UG coaching in live batches of max 6 students: Physics, Chemistry, Biology, mock tests, notes and teacher doubt support. Book a free demo.',
    type: 'WebPage', image: 'og-neet.png', alt: 'VIDYORA online NEET coaching in batches of 6 – Physics, Chemistry, Biology',
    extra: (url) => [course(url, 'Online NEET-UG Coaching in Small Live Batches',
      'Live online NEET-UG preparation in batches of at most 6 students: Physics, Chemistry and Biology (Botany and Zoology) on the Class 11–12 syllabus, with a study plan and target dates, NCERT-focused notes, chapter tests, full-length mock tests in the NEET pattern and teacher doubt support.',
      'Class 11–12 and NEET-UG aspirants', ['NEET Physics', 'NEET Chemistry', 'NEET Biology (Botany and Zoology)'],
      'NEET-UG aspirants', img('og-neet.png'))], mainEntityId: '#course' },
  { file: 'courses/jee.html', title: 'JEE Main & Advanced Online Coaching, Batch of 6 | VIDYORA',
    desc: 'JEE Main & Advanced online coaching in live batches of max 6: Physics, Chemistry, Maths, problem sets, mock tests and doubt support. Free demo class.',
    type: 'WebPage', image: 'og-jee.png', alt: 'VIDYORA online JEE coaching in batches of 6 – Physics, Chemistry, Mathematics',
    extra: (url) => [course(url, 'Online JEE Main & Advanced Coaching in Small Live Batches',
      'Live online JEE Main and JEE Advanced preparation in batches of at most 6 students: Physics, Chemistry and Mathematics on the Class 11–12 syllabus, with a study plan and target dates, graded problem sets, chapter tests, full-length mock tests and teacher doubt support.',
      'Class 11–12 and JEE aspirants', ['JEE Physics', 'JEE Chemistry', 'JEE Mathematics'],
      'JEE Main and JEE Advanced aspirants', img('og-jee.png'))], mainEntityId: '#course' },
  { file: 'courses/nursing.html', title: 'B.Sc. Nursing, GNM & ANM Online Coaching | VIDYORA',
    desc: 'Online coaching for B.Sc. Nursing, GNM and ANM students: live lectures, notes, PPTs, practice questions and exam revision. Max 6 per batch. Free demo.',
    type: 'WebPage', image: 'og-nursing.png', alt: 'VIDYORA online classes for B.Sc. Nursing, GNM and ANM students',
    extra: (url) => [course(url, 'Online Classes for B.Sc. Nursing, GNM and ANM Students',
      'Live online classes for B.Sc. Nursing, GNM and ANM students in batches of at most 6 students: lectures with recordings, subject-wise notes, presentations, practice questions, revision before university and council exams, and teacher doubt support.',
      'Nursing (B.Sc. Nursing degree, GNM and ANM diploma)', ['Anatomy and Physiology', 'Nursing Foundations', 'Medical-Surgical Nursing', 'Community Health Nursing', 'Midwifery', 'Pharmacology'],
      'B.Sc. Nursing, GNM and ANM students', img('og-nursing.png'))], mainEntityId: '#course' },
];

const ENT = { amp: '&', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', middot: '·', nbsp: ' ', hellip: '…', times: '×', rarr: '→', lt: '<', gt: '>', quot: '"', apos: "'" };
const toText = (html) => html.replace(/<[^>]+>/g, '').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&([a-z]+);/g, (m, e) => ENT[e] ?? m).replace(/\s+/g, ' ').trim();
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const ld = (obj) => `  <script type="application/ld+json">${JSON.stringify(obj, null, 2).replace(/</g, '\\u003c').replace(/\n/g, '\n  ')}</script>`;

function pageUrl(file) {
  if (file === 'index.html') return `${O}/`;
  if (file === 'courses/index.html') return `${O}/courses/`;
  return `${O}/${file.replace(/\.html$/, '')}`;
}

const problems = [];
for (const p of PAGES) {
  const fp = path.join(W, p.file);
  let html = fs.readFileSync(fp, 'utf8');
  const url = pageUrl(p.file);
  if (p.desc.length > 155) problems.push(`${p.file}: description ${p.desc.length} chars`);
  if (p.title.length > 60) problems.push(`${p.file}: title ${p.title.length} chars (warning)`);
  const body = html.slice(html.indexOf('<body'));

  // FAQ from visible HTML
  const faqs = [];
  for (const block of body.match(/<div class="faq">[\s\S]*?<\/details>\s*<\/div>/g) || []) {
    for (const m of block.matchAll(/<summary>([\s\S]*?)<\/summary>\s*<div class="faq__body">([\s\S]*?)<\/div>\s*<\/details>/g)) faqs.push([toText(m[1]), toText(m[2])]);
  }
  // Breadcrumb from visible HTML
  const crumbs = [];
  const bc = body.match(/<nav class="breadcrumb"[^>]*>([\s\S]*?)<\/nav>/);
  if (bc) {
    for (const m of bc[1].matchAll(/<li>(?:<a href="([^"]+)">([\s\S]*?)<\/a>|<span aria-current="page">([\s\S]*?)<\/span>)<\/li>/g)) {
      crumbs.push(m[1] ? [toText(m[2]), `${O}${m[1]}`] : [toText(m[3]), url]);
    }
  }

  const blocks = [];
  if (p.org) blocks.push(ORG_FULL);
  if (p.home) blocks.push({ '@context': 'https://schema.org', '@type': 'WebSite', '@id': SITE_ID, name: 'VIDYORA', alternateName: 'VIDYORA – Learn. Grow. Achieve.', url: `${O}/`, inLanguage: 'en-IN', publisher: { '@id': ORG_ID } });
  if (p.type) {
    const wp = {
      '@context': 'https://schema.org',
      '@type': p.type,
      '@id': `${url}#webpage`,
      url,
      name: p.title,
      description: p.desc,
      inLanguage: 'en-IN',
      isPartOf: p.home ? { '@id': SITE_ID } : siteRef,
      publisher: p.org ? { '@id': ORG_ID } : orgRef,
      primaryImageOfPage: { '@type': 'ImageObject', url: img(p.image), width: 1200, height: 630 },
    };
    if (p.home) wp.about = { '@id': ORG_ID };
    if (p.mainEntityOrg) wp.mainEntity = { '@id': ORG_ID };
    if (p.mainEntityId) wp.mainEntity = { '@id': `${url}${p.mainEntityId}` };
    if (crumbs.length) wp.breadcrumb = { '@id': `${url}#breadcrumb` };
    blocks.push(wp);
  }
  if (crumbs.length) {
    blocks.push({ '@context': 'https://schema.org', '@type': 'BreadcrumbList', '@id': `${url}#breadcrumb`,
      itemListElement: crumbs.map(([name, item], i) => ({ '@type': 'ListItem', position: i + 1, name, item })) });
  }
  if (p.extra) blocks.push(...p.extra(url));
  if (faqs.length) {
    for (const [q, a] of faqs) { const n = a.split(/\s+/).length; if (n < 30 || n > 70) problems.push(`${p.file}: FAQ "${q}" ${n} words (info)`); }
    blocks.push({ '@context': 'https://schema.org', '@type': 'FAQPage', '@id': `${url}#faq`, url,
      mainEntity: faqs.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) });
  }

  const T = esc(p.title); const D = esc(p.desc); const IMG = img(p.image); const ALT = esc(p.alt);
  const head = `<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${T}</title>
  <meta name="description" content="${D}">
  <meta name="robots" content="${p.noindex ? 'noindex, follow' : 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1'}">
${p.noindex ? '' : `  <link rel="canonical" href="${url}">\n`}  <meta name="theme-color" content="#17344A">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="VIDYORA">
  <meta property="og:locale" content="en_IN">
  <meta property="og:title" content="${T}">
  <meta property="og:description" content="${D}">
${p.noindex ? '' : `  <meta property="og:url" content="${url}">\n`}  <meta property="og:image" content="${IMG}">
  <meta property="og:image:type" content="image/png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${ALT}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${T}">
  <meta name="twitter:description" content="${D}">
  <meta name="twitter:image" content="${IMG}">
  <meta name="twitter:image:alt" content="${ALT}">
  <link rel="icon" href="/assets/img/favicon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/assets/img/apple-touch-icon.png">
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="stylesheet" href="/assets/css/tokens.css">
  <link rel="stylesheet" href="/assets/css/base.css">
  <link rel="stylesheet" href="/assets/css/components.css">
  <link rel="stylesheet" href="/assets/css/pages.css">
  <script type="module" src="/assets/js/main.js"></script>
${blocks.map(ld).join('\n')}${blocks.length ? '\n' : ''}</head>`;
  html = html.replace(/<head>[\s\S]*?<\/head>/, () => head);
  fs.writeFileSync(fp, html);
  console.log(`${p.file}: ${blocks.map((b) => b['@type']).join(', ')}${faqs.length ? ` (${faqs.length} FAQs)` : ''}`);
}
if (problems.length) console.log('\nNotes:\n  ' + problems.join('\n  '));
