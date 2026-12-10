// §37 delivery hardening: www → apex redirect, response compression, static extension allow-list.
import compressionMw from 'compression';
import { config } from '../config/env.js';

/**
 * www → apex: when PUBLIC_ORIGIN is set (e.g. https://vidyora.in) and the request Host is `www.` + that host,
 * answer 301 to the same path + query on PUBLIC_ORIGIN. Does nothing when PUBLIC_ORIGIN is empty or the host differs.
 * Host comes from req.host (honours X-Forwarded-Host only for trusted proxies, see TRUST_PROXY).
 */
export function wwwToApex(publicOrigin = config.publicOrigin) {
  let apex = null;
  let origin = null;
  try {
    if (publicOrigin) {
      const u = new URL(publicOrigin);
      if (!u.hostname.startsWith('www.')) { apex = u.host.toLowerCase(); origin = u.origin; }
    }
  } catch { /* invalid PUBLIC_ORIGIN → feature off */ }
  return function wwwToApexMiddleware(req, res, next) {
    if (!apex) return next();
    const host = String(req.host || '').toLowerCase();
    if (host !== `www.${apex}`) return next();
    const url = req.originalUrl || req.url || '/';
    // originalUrl always starts with "/" for origin-form requests; anything else (absolute-form) → just the root.
    const target = url.startsWith('/') && !url.startsWith('//') ? url : '/';
    res.set('Cache-Control', 'public, max-age=3600');
    return res.redirect(301, origin + target);
  };
}

// Only text-like, compressible types. Media, archives, PDFs, fonts (woff/woff2 are already compressed) and
// file downloads are never compressed; neither is the AI answer stream (text/event-stream).
const COMPRESSIBLE = /^(text\/(html|css|javascript|plain|xml|calendar|csv)|application\/(json|javascript|xml|manifest\+json|ld\+json|problem\+json)|image\/svg\+xml)\b/i;

export function shouldCompress(req, res) {
  if (req.headers.range) return false; // partial content (media seeking) stays byte-exact
  if (req.headers['x-no-compression']) return false;
  const type = String(res.getHeader('Content-Type') || '');
  if (!COMPRESSIBLE.test(type)) return false;
  if (/text\/event-stream/i.test(type)) return false;
  if (res.getHeader('Content-Disposition')) return false; // file downloads / exports are sent as-is
  if (res.getHeader('Content-Encoding')) return false;
  return true;
}

/** gzip / brotli (when the client accepts br) for responses ≥ 1 KB of the types above. ETag/Cache-Control untouched. */
export const compression = () => compressionMw({ filter: shouldCompress, threshold: 1024 });

// Extensions express.static may serve from the website/portal roots. Everything else (README.md, *.map, *.sh, *.mjs,
// *.json config, backups, …) is a 404 — even if such a file is shipped by mistake.
export const STATIC_EXTENSIONS = new Set([
  'css', 'js', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'woff', 'woff2', 'ttf', 'otf',
  'webmanifest', 'xml', 'txt', 'webm', 'mp4', 'mp3', 'pdf',
]);
export const isPublicAsset = (lastSegment) => {
  const dot = lastSegment.lastIndexOf('.');
  if (dot <= 0) return false; // no extension, or a dotfile
  const ext = lastSegment.slice(dot + 1).toLowerCase();
  if (ext === 'txt' || ext === 'xml') return /^(robots\.txt|sitemap\.xml)$/i.test(lastSegment);
  return STATIC_EXTENSIONS.has(ext);
};
