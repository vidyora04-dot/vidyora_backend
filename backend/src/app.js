import express from 'express';
import cookieParser from 'cookie-parser';
import { config } from './config/env.js';
import api from './routes.js';
import { apiLimiter } from './middleware/rateLimiters.js';
import { apiNotFound, pageNotFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';
import { ensureUploadDirs } from './utils/uploads.js';
import { csrfGuard, requestId, requestLogger, securityHeaders } from './middleware/security.js';
import { attachServerHooks } from './realtime.js';
import { loadShedder, startOverloadMonitor } from './middleware/overload.js';
import { publicCache } from './middleware/publicCache.js';
import { cleanUrls } from './middleware/cleanUrls.js';
import { compression, wwwToApex } from './middleware/delivery.js';
import { metricsMiddleware } from './metrics.js';
import { seoRoutes } from './modules/seo/seo.routes.js';

export function createApp() {
  ensureUploadDirs(); // uploads live outside every static root and are only served through the API
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy); // env TRUST_PROXY (default 'loopback')

  app.use(requestId);
  app.use(wwwToApex()); // §37: www.<PUBLIC_ORIGIN host> → 301 to PUBLIC_ORIGIN (path + query kept); off without PUBLIC_ORIGIN
  app.use(metricsMiddleware); // §34.6 request counts/latency by route template (GET /api/v1/metrics); counts shed requests too
  // §34: load shedding + heavy-work caps + per-request deadline run before everything else on /api (helmet headers,
  // access log, body parsing), so a shed request costs almost nothing. Shed requests are counted, not logged one by one.
  startOverloadMonitor();
  app.use('/api', loadShedder);
  app.use(securityHeaders); // §25: helmet + Permissions-Policy + per-area CSP (src/middleware/security.js)
  app.use(compression()); // §37: gzip/br for HTML/CSS/JS/JSON/SVG/XML ≥ 1 KB; never Range, media, downloads or SSE

  // §34: structured access log (LOG_LEVEL); path only — query strings (tokens, codes) are never logged.
  app.use(requestLogger);

  // ---------- API ----------
  // §38: the Zoom webhook signature covers the exact request bytes — keep them for that one path only.
  const keepRaw = (req, res, buf) => { if (req.originalUrl.startsWith('/api/v1/integrations/zoom/webhook')) req.rawBody = buf; };
  app.use('/api', express.json({ limit: '1mb', verify: keepRaw }), cookieParser(), csrfGuard, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', publicCache); // §34: short-TTL cache + Cache-Control for /api/v1/public/* GETs
  app.use('/api/v1', apiLimiter, api);
  app.use('/api', apiNotFound);

  // ---------- Static frontends ----------
  // §37 clean URLs: pages are served without ".html" (/about, /courses/neet, /portal/admin/users, /courses/, /portal/);
  // legacy *.html spellings, /index and the wrong trailing-slash form answer 301 to the canonical URL (query kept).
  // See src/middleware/cleanUrls.js. express.static below only serves assets (index/extensions/redirect off).
  // §34: HTML and the service worker always revalidate (deploys show at once; ETag → 304); assets requested with a
  // version query (?v=…) are immutable for a year; other assets 1 h in production.
  // §40 SEO: server-rendered /course/<slug> (+ 301 from /course?slug=), dynamic sitemap.xml / robots.txt / llms.txt,
  // IndexNow key file. Before cleanUrls so these paths never reach the static allow-list.
  app.use(seoRoutes());
  app.use(cleanUrls({ website: config.paths.website, portal: config.paths.portal, onNotFound: pageNotFound }));
  const staticOpts = {
    extensions: false,
    index: false,
    redirect: false,
    maxAge: config.isProd ? '1h' : 0,
    setHeaders(res, file) {
      if (/\.html$|sw\.js$|\.webmanifest$/.test(file)) res.setHeader('Cache-Control', 'no-cache');
      else if (/[?&]v=/.test(res.req?.originalUrl || '')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    },
  };
  app.use('/portal', express.static(config.paths.portal, staticOpts));
  app.use('/', express.static(config.paths.website, staticOpts));

  app.use(pageNotFound);
  app.use(errorHandler);

  // v4: every server created by app.listen() gets the VIDYORA Live WebSocket + scheduler hooks (src/realtime.js).
  const listen = app.listen.bind(app);
  app.listen = (...args) => attachServerHooks(listen(...args));
  return app;
}
