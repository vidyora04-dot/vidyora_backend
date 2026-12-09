const STATUS = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  TWO_FACTOR_REQUIRED: 403, // §35.3 role policy: enrol in 2FA first
  NOT_FOUND: 404,
  CONFLICT: 409,
  BATCH_FULL: 409,
  RATE_LIMITED: 429,
  AI_DISABLED: 503,
  SERVICE_UNAVAILABLE: 503,
  OVERLOADED: 503, // §34 load shedding (with Retry-After)
  INTERNAL_ERROR: 500,
};

export class ApiError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = STATUS[code] ?? 500;
    if (details !== undefined) this.details = details;
  }

  static validation(message = 'Validation failed', details) { return new ApiError('VALIDATION_ERROR', message, details); }
  static unauthenticated(message = 'Please log in to continue') { return new ApiError('UNAUTHENTICATED', message); }
  static forbidden(message = 'You do not have permission to do this') { return new ApiError('FORBIDDEN', message); }
  static notFound(what = 'Resource') { return new ApiError('NOT_FOUND', `${what} not found`); }
  static conflict(message) { return new ApiError('CONFLICT', message); }
  static batchFull(message = 'This batch is full') { return new ApiError('BATCH_FULL', message); }
}
