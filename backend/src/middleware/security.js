// §25 security middleware: request ids, CSRF (Origin/Referer) guard, security headers, scrubbed request logging.
import crypto from 'node:crypto';
import helmet from 'helmet';
import morgan from 'morgan';
import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/** X-Request-Id: keeps a sane incoming id (from a proxy) or generates one; exposed as req.id. */
export function requestId(req, res, next) {
  const incoming = req.get('x-request-id');
  req.id = incoming && /^[\w.:-]{1,64}$/.test(incoming) ? incoming : crypto.randomUUID();
  res.set('X-Request-Id', req.id);
  next();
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
  if (req.cookies?.[config.cookieName]) return reject();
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
const apiCsp = csp();

const baseHeaders = helmet({
  contentSecurityPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  strictTransportSecurity: config.isProd,
  crossOriginEmbedderPolicy: false,
  xFrameOptions: { action: 'deny' },
});

export const PERMISSIONS_POLICY = 'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()';

/** Helmet headers + Permissions-Policy + per-area CSP (website / portal / api). */
export function securityHeaders(req, res, next) {
  baseHeaders(req, res, (err) => {
    if (err) return next(err);
    res.set('Permissions-Policy', PERMISSIONS_POLICY);
    const p = req.path;
    const area = p.startsWith('/api/') || p === '/api' ? apiCsp : p.startsWith('/portal') ? portalCsp : websiteCsp;
    return area(req, res, next);
  });
}

/** Headers for user-uploaded files served by the API (never rendered as active content). */
export function servedFileHeaders(res) {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'");
}

// ---------- logging ----------
const SECRET_KEYS = /(token|code|state|password|secret|key|session|signature|sig)=([^&#\s]*)/gi;

/** Remove secrets from a string before it is logged (query values, bearer tokens, cookies). */
export function scrub(text) {
  return String(text ?? '')
    .replace(SECRET_KEYS, '$1=[redacted]')
    .replace(/(authorization|cookie|vid_token)(["':=\s]+)[^\s"',;]+/gi, '$1$2[redacted]')
    .replace(/sk-ant-[\w-]+/g, '[redacted-key]');
}

morgan.token('path', (req) => String(req.originalUrl || req.url).split('?')[0]);
morgan.token('rid', (req) => req.id || '-');
/** Dev request log: path only (never the query string, which can hold reset tokens / OAuth codes). */
export const requestLogger = morgan(':method :path :status :response-time ms - :res[content-length] [:rid]');
