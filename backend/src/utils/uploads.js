// File upload helpers: multer disk storage outside any static root, extension + MIME + magic-byte checks,
// path-traversal-safe resolution and cleanup.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { config } from '../config/env.js';
import { ApiError } from './ApiError.js';

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const OLE = (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
const ZIP = (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07);

/** ext → { mime (canonical, stored and served), accepted client MIME types, magic-byte check } */
export const FILE_TYPES = {
  pdf: { mime: 'application/pdf', accept: ['application/pdf'], magic: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  ppt: { mime: 'application/vnd.ms-powerpoint', accept: ['application/vnd.ms-powerpoint'], magic: OLE },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', accept: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'], magic: ZIP },
  doc: { mime: 'application/msword', accept: ['application/msword'], magic: OLE },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', accept: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'], magic: ZIP },
  xls: { mime: 'application/vnd.ms-excel', accept: ['application/vnd.ms-excel'], magic: OLE },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', accept: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'], magic: ZIP },
  txt: { mime: 'text/plain', accept: ['text/plain'], magic: (b) => !b.includes(0) },
  png: { mime: 'image/png', accept: ['image/png'], magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  jpg: { mime: 'image/jpeg', accept: ['image/jpeg', 'image/pjpeg'], magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  jpeg: { mime: 'image/jpeg', accept: ['image/jpeg', 'image/pjpeg'], magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  webp: { mime: 'image/webp', accept: ['image/webp'], magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  mp4: { mime: 'video/mp4', accept: ['video/mp4'], magic: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp' },
};

/** Inline-viewable in the browser; everything else is always sent as an attachment. */
export const INLINE_MIME = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'text/plain']);

/** Display name of an upload: last path segment only, no control characters, ≤ 255 chars (never used on disk). */
export function safeFileName(name, fallback = 'file') {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (base && base !== '.' && base !== '..' ? base : fallback).slice(0, 255);
}

export const extOf = (filename) => path.extname(String(filename || '')).slice(1).toLowerCase();

export const uploadsRoot = () => config.uploadsDir;

export function ensureUploadDirs() {
  fs.mkdirSync(path.join(uploadsRoot(), 'materials'), { recursive: true, mode: 0o700 });
}

/**
 * Resolve a stored relative path ("materials/<uuid>.<ext>") to an absolute path inside the uploads root.
 * Returns null for anything that would escape the root.
 */
export function resolveStored(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0')) return null;
  const root = path.resolve(uploadsRoot());
  const abs = path.resolve(root, relPath);
  if (!abs.startsWith(root + path.sep)) return null;
  return abs;
}

export function removeStored(relPath) {
  const abs = resolveStored(relPath);
  if (abs) fs.rm(abs, { force: true }, () => {});
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(uploadsRoot(), 'materials');
    fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
  },
  // Server-generated name only — the client's filename never touches the filesystem.
  filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.${extOf(file.originalname)}`),
});

const multerSingle = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 20, fieldSize: 64 * 1024 },
  defParamCharset: 'utf8', // non-ASCII (e.g. Hindi) file names arrive intact
  fileFilter: (req, file, cb) => {
    const ext = extOf(file.originalname);
    const t = FILE_TYPES[ext];
    if (!t) return cb(ApiError.validation(`File type ".${ext || '?'}" is not allowed. Allowed: ${Object.keys(FILE_TYPES).join(', ')}`, [{ field: 'file', message: 'File type not allowed' }]));
    if (!t.accept.includes(String(file.mimetype).toLowerCase())) {
      return cb(ApiError.validation(`File content type "${file.mimetype}" does not match the .${ext} extension`, [{ field: 'file', message: 'MIME type does not match extension' }]));
    }
    return cb(null, true);
  },
}).single('file');

/** Middleware: runs multer and maps its errors to 400 VALIDATION_ERROR; then sniffs the file's first bytes. */
export function uploadSingleFile(req, res, next) {
  multerSingle(req, res, (err) => {
    if (err) {
      if (req.file?.path) fs.rm(req.file.path, { force: true }, () => {});
      if (err instanceof ApiError) return next(err);
      if (err instanceof multer.MulterError) {
        const msg = err.code === 'LIMIT_FILE_SIZE' ? `File is too large (max ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB)`
          : err.code === 'LIMIT_UNEXPECTED_FILE' ? 'Upload exactly one file in the "file" field'
            : `Upload error: ${err.message}`;
        return next(ApiError.validation(msg, [{ field: err.field || 'file', message: msg }]));
      }
      return next(ApiError.validation('Malformed upload', [{ field: 'file', message: 'Could not read the uploaded file' }]));
    }
    if (!req.file) return next(ApiError.validation('A file is required', [{ field: 'file', message: 'Required' }]));
    try {
      const fd = fs.openSync(req.file.path, 'r');
      const head = Buffer.alloc(4096);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      fs.closeSync(fd);
      const t = FILE_TYPES[extOf(req.file.originalname)];
      if (n === 0 || !t.magic(head.subarray(0, n))) {
        fs.rm(req.file.path, { force: true }, () => {});
        return next(ApiError.validation('The file content does not match its type', [{ field: 'file', message: 'File content does not match its extension' }]));
      }
    } catch (e) {
      fs.rm(req.file.path, { force: true }, () => {});
      return next(e);
    }
    return next();
  });
}

/** RFC 6266 Content-Disposition with an ASCII fallback. */
export function contentDisposition(type, filename) {
  const ascii = String(filename).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
