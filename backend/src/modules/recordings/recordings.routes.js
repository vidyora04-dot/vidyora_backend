import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can, requireAnyPermission as canAny } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import { fail } from '../../utils/response.js';
import * as c from './recordings.controller.js';
import * as s from './recordings.schemas.js';
import { uploadRecordingFile } from './recordings.storage.js';
import { storage as storageUsage } from './recordings.service.js';
import { ApiError } from '../../utils/ApiError.js';

/** Refuse an upload that cannot fit in the quota before streaming (up to 2 GB) to disk. */
const quotaPrecheck = (req, res, next) => {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > 0) {
    const s = storageUsage();
    if (s.bytes + declared - 64 * 1024 > s.quota_bytes) {
      req.resume();
      return next(ApiError.conflict('Recording storage quota exceeded. Delete old recordings or raise the quota in Settings.'));
    }
  }
  return next();
};

const r = Router();
const params = validate(idParam, 'params');

const limiter = (windowMs, limit, message) => rateLimit({
  windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => `u${req.user?.id ?? 0}`,
  handler: (req, res) => fail(res, 429, 'RATE_LIMITED', message),
});
// MediaRecorder chunks every ~5–10 s; 60/min leaves plenty of headroom while stopping floods.
const chunkLimiter = limiter(60_000, 60, 'Too many recording chunks; slow down');
const uploadLimiter = limiter(60 * 60_000, 30, 'Too many uploads; try again later');

r.get('/recordings', authenticate, canAny('recordings.read', 'recordings.manage'), validate(s.listQuery, 'query'), c.list);
r.get('/recordings/storage', authenticate, canAny('recordings.manage', 'recordings.read'), c.storage);
r.post('/recordings', authenticate, can('recordings.record'), validate(s.startCaptureSchema), c.startCapture);
r.post('/recordings/upload', authenticate, can('recordings.manage'), uploadLimiter, quotaPrecheck, uploadRecordingFile, c.upload);
r.post('/recordings/external', authenticate, can('recordings.manage'), validate(s.externalSchema), c.external);
r.put('/recordings/:id/chunks/:index', authenticate, can('recordings.record'), chunkLimiter, validate(s.chunkParams, 'params'), c.chunk);
r.post('/recordings/:id/complete', authenticate, can('recordings.record'), params, validate(s.completeSchema), c.complete);
r.post('/recordings/:id/abort', authenticate, params, c.abort);
r.get('/recordings/:id', authenticate, params, c.get);
r.get('/recordings/:id/stream', authenticate, params, c.stream);
r.get('/recordings/:id/views', authenticate, canAny('recordings.read', 'recordings.manage'), params, c.views);
r.patch('/recordings/:id', authenticate, can('recordings.manage'), params, validate(s.updateSchema), c.update);
r.delete('/recordings/:id', authenticate, can('recordings.manage'), params, c.remove);
r.get('/student/recordings', authenticate, can('student.self'), validate(s.studentListQuery, 'query'), c.studentList);

export default r;
