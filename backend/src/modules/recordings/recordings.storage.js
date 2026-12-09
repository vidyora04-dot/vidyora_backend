// Recording files: <UPLOADS_DIR>/recordings/<uuid>.<ext> (outside every static root; served only via /recordings/:id/stream).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { uploadsRoot, resolveStored, extOf } from '../../utils/uploads.js';
import { ApiError } from '../../utils/ApiError.js';

export const DEFAULT_UPLOAD_MAX = 2 * 1024 ** 3; // 2 GB
export const DEFAULT_CHUNK_MAX = 16 * 1024 ** 2; // 16 MB

/** Limits are read per request so ops (and tests) can tune them with env vars. */
export const uploadMaxBytes = () => Number(process.env.RECORDING_UPLOAD_MAX_BYTES) || DEFAULT_UPLOAD_MAX;
export const chunkMaxBytes = () => Number(process.env.RECORDING_CHUNK_MAX_BYTES) || DEFAULT_CHUNK_MAX;

export const recordingsDir = () => path.join(uploadsRoot(), 'recordings');
export const ensureRecordingsDir = () => fs.mkdirSync(recordingsDir(), { recursive: true });

const EBML = (b) => b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
const FTYP = (b) => b.length >= 8 && b.subarray(4, 8).toString('latin1') === 'ftyp';
const QT_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);
const QT = (b) => b.length >= 8 && QT_ATOMS.has(b.subarray(4, 8).toString('latin1'));

/** ext → canonical mime, accepted client MIME types, magic check */
export const RECORDING_TYPES = {
  mp4: { mime: 'video/mp4', accept: ['video/mp4', 'application/mp4'], magic: FTYP },
  webm: { mime: 'video/webm', accept: ['video/webm', 'audio/webm'], magic: EBML },
  mov: { mime: 'video/quicktime', accept: ['video/quicktime'], magic: QT },
  m4a: { mime: 'audio/mp4', accept: ['audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac'], magic: FTYP },
};

/** Live capture MIME (MediaRecorder): base type must be webm or mp4 (codecs parameter allowed). */
export function captureType(mime) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  if (base === 'video/webm' || base === 'audio/webm') return { ext: 'webm', mime: base, magic: EBML };
  if (base === 'video/mp4' || base === 'audio/mp4') return { ext: 'mp4', mime: base, magic: FTYP };
  return null;
}

export const newRelPath = (ext) => `recordings/${crypto.randomUUID()}.${ext}`;
export const resolveRecording = (rel) => (typeof rel === 'string' && rel.startsWith('recordings/') ? resolveStored(rel) : null);

export function removeRecordingFile(rel) {
  const abs = resolveRecording(rel);
  if (abs) fs.rm(abs, { force: true }, () => {});
}

export function readHead(abs, n = 64) {
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

/** Multer (streamed to disk) for POST /recordings/upload — field "file", ≤ 2 GB. */
export function uploadRecordingFile(req, res, next) {
  const max = uploadMaxBytes();
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max + 1024 * 1024) {
    req.resume();
    return next(ApiError.validation(`File is too large (max ${formatBytes(max)})`, [{ field: 'file', message: 'File too large' }]));
  }
  const mw = multer({
    storage: multer.diskStorage({
      destination: (r, f, cb) => { fs.mkdir(recordingsDir(), { recursive: true }, (err) => cb(err, recordingsDir())); },
      filename: (r, f, cb) => cb(null, `${crypto.randomUUID()}.${extOf(f.originalname)}`),
    }),
    limits: { fileSize: max, files: 1, fields: 20, fieldSize: 16 * 1024 },
    defParamCharset: 'utf8', // non-ASCII (e.g. Hindi) file names arrive intact
    fileFilter: (r, f, cb) => {
      const ext = extOf(f.originalname);
      const t = RECORDING_TYPES[ext];
      if (!t) return cb(ApiError.validation(`File type ".${ext || '?'}" is not allowed. Allowed: ${Object.keys(RECORDING_TYPES).join(', ')}`, [{ field: 'file', message: 'File type not allowed' }]));
      if (!t.accept.includes(String(f.mimetype).toLowerCase())) return cb(ApiError.validation(`File content type "${f.mimetype}" does not match the .${ext} extension`, [{ field: 'file', message: 'MIME type does not match extension' }]));
      return cb(null, true);
    },
  }).single('file');

  return mw(req, res, (err) => {
    if (err) {
      if (req.file?.path) fs.rm(req.file.path, { force: true }, () => {});
      if (err instanceof ApiError) return next(err);
      if (err instanceof multer.MulterError) {
        const msg = err.code === 'LIMIT_FILE_SIZE' ? `File is too large (max ${formatBytes(max)})`
          : err.code === 'LIMIT_UNEXPECTED_FILE' ? 'Upload exactly one file in the "file" field' : `Upload error: ${err.message}`;
        return next(ApiError.validation(msg, [{ field: err.field || 'file', message: msg }]));
      }
      return next(ApiError.validation('Malformed upload', [{ field: 'file', message: 'Could not read the uploaded file' }]));
    }
    if (!req.file) return next(ApiError.validation('A file is required', [{ field: 'file', message: 'Required' }]));
    try {
      const t = RECORDING_TYPES[extOf(req.file.originalname)];
      if (!t.magic(readHead(req.file.path))) {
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

export function formatBytes(n) {
  if (n >= 1024 ** 3) return `${Math.round((n / 1024 ** 3) * 10) / 10} GB`;
  if (n >= 1024 ** 2) return `${Math.round((n / 1024 ** 2) * 10) / 10} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} bytes`;
}

/** Reads a raw request body up to `max` bytes. Rejects (400) when larger. */
export function readRawBody(req, max) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) {
      req.resume();
      reject(ApiError.validation(`Chunk is too large (max ${formatBytes(max)})`, [{ field: 'body', message: 'Chunk too large' }]));
      return;
    }
    const parts = [];
    let size = 0;
    let done = false;
    req.on('data', (d) => {
      if (done) return;
      size += d.length;
      if (size > max) {
        done = true;
        req.resume();
        reject(ApiError.validation(`Chunk is too large (max ${formatBytes(max)})`, [{ field: 'body', message: 'Chunk too large' }]));
        return;
      }
      parts.push(d);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(parts)); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
    // Client went away mid-body: settle so the request does not hang (nothing is appended).
    req.on('close', () => { if (!done) { done = true; reject(ApiError.validation('Upload was interrupted', [{ field: 'body', message: 'Incomplete body' }])); } });
  });
}
