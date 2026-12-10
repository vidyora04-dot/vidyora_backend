import { ApiError } from '../../utils/ApiError.js';
import { zodDetails } from '../../middleware/validate.js';

/** Validate a body against a schema chosen at runtime (per provider) with the same error shape as validate(). */
export function validateBody(schema, body) {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  const details = zodDetails(r.error);
  const first = details[0];
  throw ApiError.validation(first ? `${first.field ? `${first.field}: ` : ''}${first.message}` : 'Validation failed', details);
}
