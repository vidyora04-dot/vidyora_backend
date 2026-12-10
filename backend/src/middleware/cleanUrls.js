// §37 Clean URLs: every HTML page of the website and the portal is served WITHOUT the .html extension.
//
//   /about            → website/about.html            /portal/login        → portal/login.html
//   /courses/neet     → website/courses/neet.html     /portal/admin/users  → portal/admin/users.html
//   /courses/         → website/courses/index.html    /portal/             → portal/index.html
//   /                 → website/index.html            /portal/admin/       → portal/admin/index.html
//
// Canonical form (one URL per page; the other spellings answer 301 with the query string preserved):
//   - pages: no extension, no trailing slash             /about.html, /about/            → /about
//   - directory indexes: trailing slash                  /courses, /courses/index(.html) → /courses/
//   - root: "/" and "/portal/"                           /index.html → /     /portal, /portal/index.html → /portal/
// When both <name>.html and <name>/index.html exist, /<name> is the file and /<name>/ the directory index.
//
// Only GET/HEAD of extension-less paths and *.html paths are handled here; anything with another extension (css, js,
// images, manifest, sw.js, sitemap.xml, robots.txt) falls through to express.static, and /api never reaches this
// middleware. A *.html path that matches no page, a dot-segment / dotfile / empty segment / backslash / NUL in the
// decoded path, or a malformed escape → the real 404 page. Redirect targets are rebuilt from validated segments only,
// so `//evil.example/x.html` can never become an open redirect.
import fs from 'node:fs';
import path from 'node:path';
import { isPublicAsset } from './delivery.js';

const isFile = (p) => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
};

/** Decoded, validated path segments of `rawPath` (leading "/" removed; a trailing "/" gives a final ''), or null. */
function segmentsOf(rawPath) {
  let decoded;
  try { decoded = decodeURIComponent(rawPath); } catch { return null; }
  if (!decoded.startsWith('/') || /[\\\0]/.test(decoded)) return null;
  const segs = decoded.slice(1).split('/');
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (s === '' && i === segs.length - 1) continue; // trailing slash
    if (s === '' || s.startsWith('.')) return null; // empty segment ("//"), ".", "..", dotfiles
  }
  return segs;
}

const encodePath = (segs) => segs.map((s) => encodeURIComponent(s)).join('/');

/**
 * @param {{ website: string, portal: string, onNotFound: Function, htmlHeaders?: object }} opts
 */
export function cleanUrls({ website, portal, onNotFound, htmlHeaders = { 'Cache-Control': 'no-cache' } }) {
  const roots = { website: path.resolve(website), portal: path.resolve(portal) };

  return function cleanUrlsMiddleware(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const rawPath = req.path;
    if (rawPath === '/api' || rawPath.startsWith('/api/')) return next();

    // Anything whose last segment has an extension other than .html is an asset → express.static.
    const last = rawPath.slice(rawPath.lastIndexOf('/') + 1);
    const isHtml = /\.html$/i.test(last);
    if (!isHtml && last.includes('.')) {
      // Refuse traversal-looking paths and any non-public extension (README.md, *.map, *.sh, dotfiles…) → real 404.
      return segmentsOf(rawPath) && isPublicAsset(decodeURIComponent(last)) ? next() : onNotFound(req, res, next);
    }

    const segs = segmentsOf(rawPath);
    if (!segs) return onNotFound(req, res, next);

    // Area: /portal and /portal/… → portal root, everything else → website root.
    let area = 'website';
    let rel = segs;
    let prefix = [];
    if (segs[0] === 'portal') {
      area = 'portal';
      prefix = ['portal'];
      if (segs.length === 1) return redirect(req, res, ['portal', '']); // /portal → /portal/
      rel = segs.slice(1);
    }
    const root = roots[area];
    const fileOf = (parts) => {
      const abs = path.resolve(root, ...parts);
      // Belt and braces: the segments are already validated, but never leave the area root.
      return abs.startsWith(root + path.sep) ? abs : null;
    };
    const canonical = (relParts) => redirect(req, res, [...prefix, ...relParts]);
    // `root` makes send() check only the in-root part of the path (the deploy folder itself may contain dot dirs).
    const serve = (abs) => res.sendFile(path.relative(root, abs), { root, headers: htmlHeaders, lastModified: true, etag: true }, (err) => {
      if (!err) return;
      if (err.code === 'ENOENT' || err.status === 404) return onNotFound(req, res, next);
      if (!res.headersSent) return next(err);
    });

    const trailingSlash = rel[rel.length - 1] === '';
    const name = trailingSlash ? rel.slice(0, -1) : rel.slice();

    // 1. Legacy / explicit spellings → 301 to the canonical clean URL (only when the page exists).
    if (isHtml || (!trailingSlash && name[name.length - 1] === 'index')) {
      if (trailingSlash) return onNotFound(req, res, next); // "/about.html/" is not a page
      const base = name[name.length - 1].replace(/\.html$/i, '');
      if (base === 'index') {
        const dir = name.slice(0, -1);
        const idx = fileOf([...dir, 'index.html']);
        return idx && isFile(idx) ? canonical([...dir, '']) : onNotFound(req, res, next);
      }
      const page = [...name.slice(0, -1), base];
      if (!base) return onNotFound(req, res, next);
      const f = fileOf([...page.slice(0, -1), `${base}.html`]);
      if (f && isFile(f) && !isErrorPage(area, page)) return canonical(page);
      return onNotFound(req, res, next);
    }

    // 2. Directory index: "/", "/courses/", "/portal/", "/portal/admin/".
    if (trailingSlash) {
      const idx = name.length ? fileOf([...name, 'index.html']) : path.join(root, 'index.html');
      if (idx && isFile(idx)) return serve(idx);
      // "/about/" → "/about" when about.html exists.
      if (name.length && name[name.length - 1] !== 'index') {
        const f = fileOf([...name.slice(0, -1), `${name[name.length - 1]}.html`]);
        if (f && isFile(f) && !isErrorPage(area, name)) return canonical(name);
      }
      return onNotFound(req, res, next);
    }

    // 3. Page: "/about" → about.html; "/courses" (a directory with an index) → "/courses/".
    const f = fileOf([...name.slice(0, -1), `${name[name.length - 1]}.html`]);
    if (f && isFile(f)) return isErrorPage(area, name) ? onNotFound(req, res, next) : serve(f);
    const idx = fileOf([...name, 'index.html']);
    if (idx && isFile(idx)) return canonical([...name, '']);
    return onNotFound(req, res, next);
  };
}

// website/404.html is the not-found page itself: it is only ever rendered with status 404, never as a 200 page.
const isErrorPage = (area, parts) => area === 'website' && parts.length === 1 && parts[0] === '404';

function redirect(req, res, segs) {
  const url = req.originalUrl || req.url;
  const q = url.indexOf('?');
  const query = q >= 0 ? url.slice(q) : '';
  res.set('Cache-Control', 'public, max-age=3600');
  return res.redirect(301, `/${encodePath(segs)}${query}`);
}
