import fs from 'node:fs';
import * as service from './recordings.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { zodDetails } from '../../middleware/validate.js';
import { contentDisposition } from '../../utils/uploads.js';
import { uploadSchema } from './recordings.schemas.js';
import { chunkMaxBytes, readRawBody } from './recordings.storage.js';

export function list(req, res) {
  const { rows, meta } = service.list(req.user, req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export function studentList(req, res) {
  const { rows, meta } = service.studentList(req.user, req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const get = (req, res) => ok(res, service.get(req.user, req.valid.params.id));
export const storage = (req, res) => ok(res, service.storage());
export const views = (req, res) => ok(res, service.views(req.user, req.valid.params.id));

export function startCapture(req, res) {
  const r = service.startCapture(req.user, req.body);
  audit(req, 'recording.start', 'recording', r.id, { class_id: r.class_id, mime: r.mime });
  return created(res, r);
}

export async function chunk(req, res) {
  const { id, index } = req.valid.params;
  service.precheckChunk(req.user, id, index);
  // A JSON/form content type makes the global body parser consume the stream first; reading it again would hang.
  if (req._body || req.readableEnded) {
    throw ApiError.validation('Send the chunk as raw bytes (Content-Type: application/octet-stream)', [{ field: 'body', message: 'Wrong content type' }]);
  }
  const buf = await readRawBody(req, chunkMaxBytes());
  return ok(res, service.appendChunk(req.user, id, index, buf));
}

export function complete(req, res) {
  const r = service.completeCapture(req.user, req.valid.params.id, req.body);
  audit(req, 'recording.complete', 'recording', r.id, { size_bytes: r.size_bytes, duration_sec: r.duration_sec });
  return ok(res, r);
}

export function abort(req, res) {
  const r = service.abortCapture(req.user, req.valid.params.id);
  audit(req, 'recording.abort', 'recording', r.id);
  return ok(res, r);
}

export function upload(req, res) {
  const cleanup = () => fs.rm(req.file.path, { force: true }, () => {});
  const parsed = uploadSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    cleanup();
    const details = zodDetails(parsed.error);
    throw ApiError.validation(`${details[0].field ? `${details[0].field}: ` : ''}${details[0].message}`, details);
  }
  let r;
  try {
    r = service.createFromUpload(req.user, parsed.data, req.file);
  } catch (err) {
    cleanup();
    throw err;
  }
  audit(req, 'recording.upload', 'recording', r.id, { title: r.title, course_id: r.course_id, size_bytes: r.size_bytes });
  return created(res, r);
}

export function external(req, res) {
  const r = service.createExternal(req.user, req.body);
  audit(req, 'recording.external', 'recording', r.id, { title: r.title, course_id: r.course_id });
  return created(res, r);
}

export function update(req, res) {
  const r = service.update(req.user, req.valid.params.id, req.body);
  audit(req, 'recording.update', 'recording', r.id, { changes: Object.keys(req.body) });
  return ok(res, r);
}

export function remove(req, res) {
  const r = service.remove(req.user, req.valid.params.id);
  audit(req, 'recording.delete', 'recording', r.id, { title: r.title, size_bytes: r.size_bytes });
  return ok(res, { id: r.id, deleted: true });
}

/** Range-capable streaming (206) via res.sendFile; strict headers so the file can never act as a page. */
export function stream(req, res, next) {
  const f = service.streamFor(req.user, req.valid.params.id);
  if (f.firstView) audit(req, 'recording.view', 'recording', f.recording.id);
  res.sendFile(f.abs, {
    dotfiles: 'deny',
    acceptRanges: true,
    cacheControl: false,
    lastModified: false,
    etag: true,
    headers: {
      'Content-Type': f.mime,
      'Content-Disposition': contentDisposition('inline', f.name),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  }, (err) => {
    if (!err || res.headersSent) return;
    if (err.status === 416 || err.statusCode === 416) {
      res.status(416);
      if (err.headers?.['Content-Range']) res.set('Content-Range', err.headers['Content-Range']);
      res.json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Requested range not satisfiable' } });
      return;
    }
    next(err);
  });
}
