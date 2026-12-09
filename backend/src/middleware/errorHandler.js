import { ApiError } from '../utils/ApiError.js';
import { fail } from '../utils/response.js';
import { config } from '../config/env.js';
import { logger, scrub } from '../utils/logger.js';

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err instanceof ApiError) {
    if (err.status === 503) res.set?.('Retry-After', err.code === 'OVERLOADED' ? '2' : '30'); // §34 retryable
    return fail(res, err.status, err.code, err.message, err.details);
  }

  // body-parser errors
  if (err.type === 'entity.parse.failed') return fail(res, 400, 'VALIDATION_ERROR', 'Malformed JSON body');
  if (err.type === 'entity.too.large') return fail(res, 400, 'VALIDATION_ERROR', 'Request body too large (max 1 MB)');

  // SQLite constraint errors that slipped past service checks
  const msg = String(err.message || '');
  // SQLITE_BUSY (5) / SQLITE_LOCKED (6), incl. extended codes: transient contention → retryable 503, never 500.
  if (err.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(Number(err.errcode) & 0xff)) {
    res.set?.('Retry-After', '2');
    logger.warn('sqlite busy', { request_id: req.id, method: req.method, path: String(req.originalUrl || '').split('?')[0] });
    return fail(res, 503, 'SERVICE_UNAVAILABLE', 'The server is busy. Please try again in a moment.');
  }
  if (err.code === 'ERR_SQLITE_ERROR' || /constraint failed/i.test(msg)) {
    if (/UNIQUE constraint failed/i.test(msg)) return fail(res, 409, 'CONFLICT', 'A record with these details already exists');
    if (/FOREIGN KEY constraint failed/i.test(msg)) return fail(res, 409, 'CONFLICT', 'Related record missing or still in use');
    if (/CHECK constraint failed/i.test(msg)) return fail(res, 400, 'VALIDATION_ERROR', 'Invalid value for a field');
  }

  // §25: path only (no query), request id, scrubbed; stack traces only in development.
  logger.error('unhandled error', {
    request_id: req.id, method: req.method, path: String(req.originalUrl || '').split('?')[0],
    error: { name: err.name || 'Error', message: err.message, code: err.code, ...(config.isDev && err.stack ? { stack: err.stack } : {}) },
  });
  return fail(res, 500, 'INTERNAL_ERROR', config.devErrors && err.message ? scrub(err.message) : 'Something went wrong');
}
