// §40 SEO routes (website area, mounted before the clean-URL middleware and express.static):
//   GET /course/<slug>         server-rendered course page (404 page unless the course is public)
//   GET /course?slug=<slug>    301 → /course/<slug> (also /course.html?slug=…); without a slug 301 → /courses/
//   GET /sitemap.xml           static pages (lastmod = file mtime) + every public course (lastmod = updated_at)
//   GET /robots.txt            crawl rules + Sitemap line on the public origin
//   GET /llms.txt, /llms-full.txt   llmstxt.org summary for AI answer engines (settings + published courses)
//   GET /<INDEXNOW_KEY>.txt    IndexNow key file (only when INDEXNOW_KEY is set)
// Origin = PUBLIC_ORIGIN, else the request origin (development). GET/HEAD only; never rate-limited or shed (§34 applies
// to /api only), so crawlers are not throttled.
import { config } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { pageNotFound } from '../../middleware/notFound.js';
import { renderCoursePage } from './course-page.js';
import { COURSE_SLUG, coursePath, isPublicCourse, llmsFullTxt, llmsTxt, robotsTxt, siteOrigin, sitemapXml, staticOriginMismatch } from './seo.service.js';

const TEXT_CACHE = 'public, max-age=300';

function queryWithout(req, drop) {
  const url = req.originalUrl || req.url;
  const q = url.indexOf('?');
  if (q < 0) return '';
  const params = new URLSearchParams(url.slice(q + 1));
  params.delete(drop);
  const s = params.toString();
  return s ? `?${s}` : '';
}

function redirect(res, location) {
  res.set('Cache-Control', 'public, max-age=3600');
  return res.redirect(301, location);
}

const sendText = (res, type, body) => res.set('Cache-Control', TEXT_CACHE).type(type).send(body);

export function seoRoutes() {
  const keyPath = config.indexNowKey ? `/${config.indexNowKey}.txt` : null;
  const mismatch = staticOriginMismatch();
  if (mismatch) {
    logger.warn('website canonical origin differs from PUBLIC_ORIGIN: run scripts/set-site-origin.mjs', { website_origin: mismatch, public_origin: config.publicOrigin });
  }

  return function seoMiddleware(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const p = req.path;
    try {
      switch (p) {
        case '/sitemap.xml': return sendText(res, 'application/xml; charset=utf-8', sitemapXml(siteOrigin(req)));
        case '/robots.txt': return sendText(res, 'text/plain; charset=utf-8', robotsTxt(siteOrigin(req)));
        case '/llms.txt': return sendText(res, 'text/plain; charset=utf-8', llmsTxt(siteOrigin(req)));
        case '/llms-full.txt': return sendText(res, 'text/plain; charset=utf-8', llmsFullTxt(siteOrigin(req)));
        case '/course':
        case '/course.html':
        case '/course/': {
          // Legacy client-rendered URL /course?slug=x → the crawlable /course/x (other query parameters kept).
          const raw = req.query?.slug;
          const slug = String(Array.isArray(raw) ? raw[0] : raw ?? '').trim().toLowerCase();
          if (!slug) return redirect(res, '/courses/');
          // Like §37: a legacy URL only redirects when the page exists; otherwise it is a 404 directly (no hop).
          if (!COURSE_SLUG.test(slug) || slug.length > 120 || !isPublicCourse(slug)) return pageNotFound(req, res);
          return redirect(res, coursePath(slug) + queryWithout(req, 'slug'));
        }
        default: break;
      }
      if (keyPath && p === keyPath) return sendText(res, 'text/plain; charset=utf-8', config.indexNowKey);
      if (p.startsWith('/course/')) return coursePage(req, res);
    } catch (err) {
      return next(err);
    }
    return next();
  };
}

function coursePage(req, res) {
  let rest;
  try { rest = decodeURIComponent(req.path.slice('/course/'.length)); } catch { return pageNotFound(req, res); }
  const trailing = rest.endsWith('/');
  const raw = trailing ? rest.slice(0, -1) : rest;
  const slug = raw.toLowerCase();
  if (!slug || slug.length > 120 || !COURSE_SLUG.test(slug)) return pageNotFound(req, res);
  // One URL per course: lower case, no trailing slash, no ".html" (the slug pattern already refuses dots).
  if (trailing || raw !== slug) return redirect(res, coursePath(slug) + queryWithout(req, '__none__'));
  const html = renderCoursePage(slug, siteOrigin(req));
  if (!html) return pageNotFound(req, res);
  // Like every HTML page (§34/§37): always revalidate; express adds an ETag, so unchanged pages answer 304.
  return res.set('Cache-Control', 'no-cache').type('html').send(html);
}
