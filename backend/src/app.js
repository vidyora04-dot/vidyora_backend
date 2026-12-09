import fs from 'node:fs';
import path from 'node:path';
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
import { metricsMiddleware } from './metrics.js';

export function createApp() {
  ensureUploadDirs(); // uploads live outside every static root and are only served through the API
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy); // env TRUST_PROXY (default 'loopback')

  app.use(requestId);
  app.use(metricsMiddleware); // §34.6 request counts/latency by route template (GET /api/v1/metrics); counts shed requests too
  // §34: load shedding + heavy-work caps + per-request deadline run before everything else on /api (helmet headers,
  // access log, body parsing), so a shed request costs almost nothing. Shed requests are counted, not logged one by one.
  startOverloadMonitor();
  app.use('/api', loadShedder);
  app.use(securityHeaders); // §25: helmet + Permissions-Policy + per-area CSP (src/middleware/security.js)

  // §34: structured access log (LOG_LEVEL); path only — query strings (tokens, codes) are never logged.
  app.use(requestLogger);

  // ---------- API ----------
  app.use('/api', express.json({ limit: '1mb' }), cookieParser(), csrfGuard, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', publicCache); // §34: short-TTL cache + Cache-Control for /api/v1/public/* GETs
  app.use('/api/v1', apiLimiter, api);
  app.use('/api', apiNotFound);

  // ---------- Static frontends ----------
  // §34: HTML and the service worker always revalidate (deploys show at once; ETag → 304); assets requested with a
  // version query (?v=…) are immutable for a year; other assets 1 h in production.
  const staticOpts = {
    extensions: ['html'],
    index: 'index.html',
    maxAge: config.isProd ? '1h' : 0,
    setHeaders(res, file) {
      if (/\.html$|sw\.js$|\.webmanifest$/.test(file)) res.setHeader('Cache-Control', 'no-cache');
      else if (/[?&]v=/.test(res.req?.originalUrl || '')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    },
  };
  const portalIndex = path.join(config.paths.portal, 'index.html');
  const sendPortalIndex = (req, res, next) => (fs.existsSync(portalIndex) ? res.sendFile(portalIndex) : next());

  app.get(['/portal', '/portal/'], sendPortalIndex);
  app.use('/portal', express.static(config.paths.portal, staticOpts));
  app.use('/', express.static(config.paths.website, staticOpts));

  app.use(pageNotFound);
  app.use(errorHandler);

  // v4: every server created by app.listen() gets the VIDYORA Live WebSocket + scheduler hooks (src/realtime.js).
  const listen = app.listen.bind(app);
  app.listen = (...args) => attachServerHooks(listen(...args));
  return app;
}
