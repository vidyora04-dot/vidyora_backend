// Generic single-file multipart upload (v3: assignments, submissions, doubt images/answers, avatars).
// Same safety rules as materials: extension allow-list + MIME must match + magic-byte sniffing, server-generated
// names, stored under UPLOADS_DIR/<subdir> (outside every static root), served only through permission-checked routes.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { ApiError } from './ApiError.js';
import { FILE_TYPES, INLINE_MIME, contentDisposition, extOf, resolveStored, safeFileName, uploadsRoot } from './uploads.js';
import { uploadLimiter } from '../middleware/rateLimiters.js';

const MB = 1024 * 1024;

export const isMultipart = (req) => !!req.is('multipart/form-data');

/**
 * Middleware factory. JSON requests pass straight through (file optional unless `required`).
 * On success: req.upload = { rel, abs, name, size, mime, ext } (or undefined when no file was sent).
 */
export function fileUpload({ field, subdir, exts, maxMb, required = false }) {
  const allowed = new Set(exts);
  const storage = multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join(uploadsRoot(), subdir);
      fs.mkdir(dir, { recursive: true, mode: 0o700 }, (err) => cb(err, dir));
    },
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.${extOf(file.originalname)}`),
  });
  const m = multer({
    storage,
    limits: { fileSize: maxMb * MB, files: 1, fields: 30, fieldSize: 128 * 1024 },
    defParamCharset: 'utf8', // non-ASCII (e.g. Hindi) file names arrive intact
    fileFilter: (req, file, cb) => {
      const ext = extOf(file.originalname);
      if (!allowed.has(ext)) {
        return cb(ApiError.validation(`File type ".${ext || '?'}" is not allowed. Allowed: ${exts.join(', ')}`, [{ field, message: 'File type not allowed' }]));
      }
      if (!FILE_TYPES[ext].accept.includes(String(file.mimetype).toLowerCase())) {
        return cb(ApiError.validation(`File content type "${file.mimetype}" does not match the .${ext} extension`, [{ field, message: 'MIME type does not match extension' }]));
      }
      return cb(null, true);
    },
  }).single(field);

  const missing = () => ApiError.validation('A file is required', [{ field, message: 'Required' }]);

  const run = (req, res, next) => {
    if (!isMultipart(req)) return next(required ? missing() : undefined);
    return m(req, res, (err) => {
      const drop = () => { if (req.file?.path) fs.rm(req.file.path, { force: true }, () => {}); };
      if (err) {
        drop();
        if (err instanceof ApiError) return next(err);
        if (err instanceof multer.MulterError) {
          const msg = err.code === 'LIMIT_FILE_SIZE' ? `File is too large (max ${maxMb} MB)`
            : err.code === 'LIMIT_UNEXPECTED_FILE' ? `Upload one file in the "${field}" field`
              : `Upload error: ${err.message}`;
          return next(ApiError.validation(msg, [{ field: err.field || field, message: msg }]));
        }
        return next(ApiError.validation('Malformed upload', [{ field, message: 'Could not read the uploaded file' }]));
      }
      if (!req.file) return next(required ? missing() : undefined);
      try {
        const fd = fs.openSync(req.file.path, 'r');
        const head = Buffer.alloc(4096);
        const n = fs.readSync(fd, head, 0, head.length, 0);
        fs.closeSync(fd);
        const ext = extOf(req.file.originalname);
        if (n === 0 || !FILE_TYPES[ext].magic(head.subarray(0, n))) {
          drop();
          return next(ApiError.validation('The file content does not match its type', [{ field, message: 'File content does not match its extension' }]));
        }
        req.upload = {
          rel: `${subdir}/${req.file.filename}`, abs: req.file.path, name: safeFileName(req.file.originalname),
          size: req.file.size, mime: FILE_TYPES[ext].mime, ext,
        };
      } catch (e) {
        drop();
        return next(e);
      }
      return next();
    });
  };
  // Rate-limit only real uploads (multipart); JSON variants of the same endpoint are not counted.
  return (req, res, next) => (isMultipart(req) ? uploadLimiter(req, res, () => run(req, res, next)) : run(req, res, next));
}

/** Remove a just-uploaded file when the request fails after the upload middleware. */
export const discardUpload = (req) => { if (req.upload?.abs) fs.rm(req.upload.abs, { force: true }, () => {}); };

/** Wrap a controller so a thrown error also deletes the uploaded file. */
export const withUploadCleanup = (fn) => (req, res, next) => {
  try {
    return fn(req, res, next);
  } catch (err) {
    discardUpload(req);
    throw err;
  }
};

/**
 * Stream a stored upload with safe headers (nosniff + CSP sandbox, never cached by shared caches).
 * Only allow-listed types are ever stored, so SVG/HTML can never be served.
 */
export function sendStored(res, next, { rel, name, mime, download = false, cache = 'private, no-store' }) {
  const abs = resolveStored(rel);
  if (!abs || !fs.existsSync(abs)) throw ApiError.notFound('File');
  const type = mime || 'application/octet-stream';
  const inline = !download && INLINE_MIME.has(type);
  res.sendFile(abs, {
    dotfiles: 'deny',
    cacheControl: false,
    lastModified: false,
    headers: {
      'Content-Type': type === 'text/plain' ? 'text/plain; charset=utf-8' : type,
      'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', name || 'file'),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
      'Cache-Control': cache,
    },
  }, (err) => { if (err && !res.headersSent) next(err); });
}

/** Parse multipart text fields with a zod schema (multipart values are strings). Deletes the upload on failure. */
export function parseFields(req, schema) {
  const r = schema.safeParse(req.body ?? {});
  if (r.success) return r.data;
  discardUpload(req);
  const details = r.error.issues.map((i) => ({ field: i.path.join('.') || null, message: i.message }));
  const first = details[0];
  throw ApiError.validation(`${first.field ? `${first.field}: ` : ''}${first.message}`, details);
}

/** validate() for routes that ran fileUpload first: a validation failure also deletes the uploaded file. */
export const validateUpload = (schema) => (req, res, next) => {
  try {
    req.body = parseFields(req, schema);
    req.valid = { ...(req.valid || {}), body: req.body };
    return next();
  } catch (err) {
    return next(err);
  }
};
