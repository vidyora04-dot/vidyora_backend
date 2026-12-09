export function ok(res, data, meta, status = 200) {
  const body = { success: true, data };
  if (meta) body.meta = meta;
  return res.status(status).json(body);
}

export const created = (res, data) => ok(res, data, undefined, 201);

export function fail(res, status, code, message, details) {
  const error = { code, message };
  if (details !== undefined) error.details = details;
  // §34 (additive): the request id (same as the X-Request-Id response header) so users can quote it to support.
  const rid = res.req?.id;
  if (rid) error.request_id = rid;
  return res.status(status).json({ success: false, error });
}
