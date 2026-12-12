// §25 security middleware: request ids, CSRF (Origin/Referer) guard, security headers, scrubbed request logging.
import crypto from 'node:crypto';
import helmet from 'helmet';
import { logger, requestContext } from '../utils/logger.js';
import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/** X-Request-Id: keeps a sane incoming id (from a proxy) or generates one; exposed as req.id. */
export function requestId(req, res, next) {
  const incoming = req.get('x-request-id');
  req.id = incoming && /^[\w.:-]{1,64}$/.test(incoming) ? incoming : crypto.randomUUID();
  res.set('X-Request-Id', req.id);
  requestContext.run({ id: req.id, method: req.method }, next); // §34: log lines written while handling this request carry its id
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The request's own origin (scheme://host[:port]); honours X-Forwarded-* only for trusted proxies. */
export const selfOrigin = (req) => `${req.protocol}://${req.host}`;

export function isAllowedOrigin(req, origin) {
  if (!origin || origin === 'null') return false;
  return origin === selfOrigin(req) || config.allowedOrigins.includes(origin);
}

/**
 * CSRF guard for every state-changing API request (only GET/HEAD/OPTIONS are exempt — so multipart uploads are
 * covered too). A present Origin (or, without Origin, Referer) must be this site's own origin. A request carrying
 * neither header is only allowed when it has no session cookie (non-browser client without ambient credentials).
 */
export function csrfGuard(req, res, next) {
  if (SAFE_METHODS.has(req.method)) return next();
  let source = req.get('origin');
  if (!source) {
    const ref = req.get('referer');
    if (ref) {
      try { source = new URL(ref).origin; } catch { source = 'invalid'; }
    }
  }
  const reject = () => next(new ApiError('FORBIDDEN', 'CSRF_REJECTED: cross-site request blocked. Reload the page and try again.'));
  if (source) return isAllowedOrigin(req, source) ? next() : reject();
  if (req.cookies?.[config.cookieName] || req.cookies?.vid_2fa) return reject(); // §35: the 2FA challenge cookie too
  return next();
}

const BASE_CSP = {
  'default-src': ["'self'"],
  'script-src': ["'self'"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'img-src': ["'self'", 'data:'],
  'font-src': ["'self'", 'data:'],
  'connect-src': ["'self'"],
  'media-src': ["'self'"],
  'frame-src': ["'none'"],
  'object-src': ["'none'"],
  'frame-ancestors': ["'none'"],
  'form-action': ["'self'"],
  'base-uri': ["'self'"],
  'worker-src': ["'self'"],
  'manifest-src': ["'self'"],
  // Plain-HTTP localhost must not be force-upgraded in development.
  ...(config.isProd ? { 'upgrade-insecure-requests': [] } : {}),
};

const csp = (extra = {}) => helmet.contentSecurityPolicy({ useDefaults: false, directives: { ...BASE_CSP, ...extra } });

const websiteCsp = csp({ 'frame-src': ['https://www.youtube-nocookie.com'] }); // click-to-load video embeds (website only)
const portalCsp = csp({ 'media-src': ["'self'", 'blob:'] }); // live classroom + recording player use blob: media
// §39 course player only: click-to-load youtube-nocookie lessons (every other portal page keeps frame-src 'none').
const learnCsp = csp({ 'media-src': ["'self'", 'blob:'], 'frame-src': ['https://www.youtube-nocookie.com'] });
const apiCsp = csp();

const baseHeaders = helmet({
  contentSecurityPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  strictTransportSecurity: config.isProd,
  crossOriginEmbedderPolicy: false,
  xFrameOptions: { action: 'deny' },
});

export const PERMISSIONS_POLICY = 'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()';

/**
 * §34: the helmet output is static (no nonces, no per-request directives), so it is computed ONCE per area by running
 * the helmet middlewares against a recording response, then replayed with setHeader — same headers, ~10 % less CPU
 * per request than running ~13 helmet middlewares every time.
 */
function precompute(cspMw) {
  const set = new Map();
  const removed = new Set();
  const rec = {
    setHeader(k, v) { set.set(k, v); removed.delete(k.toLowerCase()); },
    removeHeader(k) { removed.add(k.toLowerCase()); set.delete(k); },
    getHeader(k) { return set.get(k); },
  };
  const fake = { method: 'GET', headers: {}, path: '/', url: '/' };
  let failed = null;
  baseHeaders(fake, rec, (err) => { if (err) failed = err; });
  rec.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
  cspMw(fake, rec, (err) => { if (err) failed = err; });
  if (failed) throw failed;
  return { headers: [...set.entries()], removed: [...removed] };
}
const AREA_HEADERS = { api: precompute(apiCsp), portal: precompute(portalCsp), learn: precompute(learnCsp), website: precompute(websiteCsp) };

const PUBLIC_IMAGE = /^\/api\/v1\/public\/courses\/[^/]+\/cover$/;

/** Helmet headers + Permissions-Policy + per-area CSP (website / portal / api). */
export function securityHeaders(req, res, next) {
  const p = req.path;
  const area = p.startsWith('/api/') || p === '/api' ? AREA_HEADERS.api
    : (p === '/portal/learn' || p === '/portal/learn.html') ? AREA_HEADERS.learn
      : p.startsWith('/portal') ? AREA_HEADERS.portal : AREA_HEADERS.website;
  for (const k of area.removed) res.removeHeader(k);
  for (const [k, v] of area.headers) res.setHeader(k, v);
  // §40: the portal and the API are never search results (public website pages carry no X-Robots-Tag). Public course
  // covers stay indexable: they are the og:image / JSON-LD image of the /course/<slug> pages.
  if (area !== AREA_HEADERS.website && !PUBLIC_IMAGE.test(p)) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
}

/** Headers for user-uploaded files served by the API (never rendered as active content). */
export function servedFileHeaders(res) {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'");
}

// ---------- logging (§34: structured, see src/utils/logger.js) ----------
export { scrub } from '../utils/logger.js';

/**
 * Access log: one record per finished request — method, path WITHOUT query string (it can hold reset tokens / OAuth
 * codes), status, duration, bytes, request id, user id. Never headers, cookies or bodies. Health probes log at debug.
 * Level: 5xx → error; slow (> SLOW_REQUEST_MS, default 1000 ms) → warn; health probes → debug; everything else → info.
 */
const SLOW_MS = Number(process.env.SLOW_REQUEST_MS) || 1000;
export function requestLogger(req, res, next) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const path = String(req.originalUrl || req.url).split('?')[0];
    const fields = {
      request_id: req.id, method: req.method, path, status: res.statusCode, duration_ms: Math.round(ms * 10) / 10,
      bytes: Number(res.getHeader('content-length')) || undefined, user_id: req.user?.id,
    };
    const lvl = res.statusCode >= 500 ? 'error' : ms > SLOW_MS ? 'warn' : path.startsWith('/api/v1/health') ? 'debug' : 'info';
    logger[lvl]('request', fields);
  });
  next();
}
