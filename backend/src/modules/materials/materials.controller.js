import fs from 'node:fs';
import * as service from './materials.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { zodDetails } from '../../middleware/validate.js';
import { FILE_TYPES, INLINE_MIME, contentDisposition, extOf } from '../../utils/uploads.js';
import { uploadMaterialSchema } from './materials.schemas.js';

export function list(req, res) {
  const { rows, meta } = service.list(req.user, req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export function create(req, res) {
  const m = service.create(req.user, req.body);
  audit(req, 'material.create', 'material', m.id, { title: m.title, course_id: m.course_id, type: m.type });
  return created(res, m);
}

export function remove(req, res) {
  const m = service.remove(req.user, req.valid.params.id);
  audit(req, 'material.delete', 'material', m.id, { title: m.title, course_id: m.course_id });
  return ok(res, { id: m.id, deleted: true });
}

export function upload(req, res) {
  const cleanup = () => fs.rm(req.file.path, { force: true }, () => {});
  const parsed = uploadMaterialSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    cleanup();
    const details = zodDetails(parsed.error);
    throw ApiError.validation(`${details[0].field ? `${details[0].field}: ` : ''}${details[0].message}`, details);
  }
  const ext = extOf(req.file.originalname);
  let m;
  try {
    m = service.createFromUpload(req.user, parsed.data, req.file, ext, FILE_TYPES[ext].mime);
  } catch (err) {
    cleanup();
    throw err;
  }
  audit(req, 'material.upload', 'material', m.id, { title: m.title, course_id: m.course_id, file_name: m.file_name, file_size: m.file_size });
  return created(res, m);
}

export function file(req, res, next) {
  const download = !!req.valid.query.download;
  const f = service.fileFor(req.user, req.valid.params.id, download);
  const inline = !download && INLINE_MIME.has(f.mime);
  res.sendFile(f.abs, {
    dotfiles: 'deny',
    cacheControl: false,
    lastModified: false,
    headers: {
      'Content-Type': f.mime === 'text/plain' ? 'text/plain; charset=utf-8' : f.mime,
      'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', f.name),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
    },
  }, (err) => { if (err && !res.headersSent) next(err); });
}
