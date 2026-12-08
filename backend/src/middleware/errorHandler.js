import { ApiError } from '../utils/ApiError.js';
import { fail } from '../utils/response.js';
import { config } from '../config/env.js';
import { scrub } from './security.js';

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err instanceof ApiError) return fail(res, err.status, err.code, err.message, err.details);

  // body-parser errors
  if (err.type === 'entity.parse.failed') return fail(res, 400, 'VALIDATION_ERROR', 'Malformed JSON body');
  if (err.type === 'entity.too.large') return fail(res, 400, 'VALIDATION_ERROR', 'Request body too large (max 1 MB)');

  // SQLite constraint errors that slipped past service checks
  const msg = String(err.message || '');
  if (err.code === 'ERR_SQLITE_ERROR' || /constraint failed/i.test(msg)) {
    if (/UNIQUE constraint failed/i.test(msg)) return fail(res, 409, 'CONFLICT', 'A record with these details already exists');
    if (/FOREIGN KEY constraint failed/i.test(msg)) return fail(res, 409, 'CONFLICT', 'Related record missing or still in use');
    if (/CHECK constraint failed/i.test(msg)) return fail(res, 400, 'VALIDATION_ERROR', 'Invalid value for a field');
  }

  // §25: path only (no query), request id, scrubbed; stack traces only in development.
  const where = `${req.method} ${String(req.originalUrl || '').split('?')[0]} [${req.id || '-'}]`;
  console.error('[error]', where, scrub(config.isDev ? (err.stack || err.message) : `${err.name || 'Error'}: ${err.message}`));
  return fail(res, 500, 'INTERNAL_ERROR', config.devErrors && err.message ? scrub(err.message) : 'Something went wrong');
}
