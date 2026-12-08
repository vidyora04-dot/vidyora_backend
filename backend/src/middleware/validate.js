import { ApiError } from '../utils/ApiError.js';

export const zodDetails = (error) => error.issues.map((i) => ({
  field: i.path.join('.') || null,
  message: i.message,
}));

/**
 * validate(schema, source = 'body')
 * Parses req[source] with a zod schema. Parsed body replaces req.body;
 * parsed query/params are stored on req.valid[source] (req.query is read-only in Express 5).
 */
export const validate = (schema, source = 'body') => (req, res, next) => {
  const result = schema.safeParse(req[source] ?? {});
  if (!result.success) {
    const details = zodDetails(result.error);
    const first = details[0];
    const message = first ? `${first.field ? `${first.field}: ` : ''}${first.message}` : 'Validation failed';
    return next(ApiError.validation(message, details));
  }
  req.valid = req.valid || {};
  req.valid[source] = result.data;
  if (source === 'body') req.body = result.data;
  return next();
};
