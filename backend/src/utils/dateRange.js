// §36 date-range query parameters (`from` / `to`) shared by the audit log, its CSV export and /reports/insights.
// ISO 8601 like every other date-time (QA §31); a date-only `to` (YYYY-MM-DD) is inclusive: it means the end of that
// UTC day. The portal sends IST boundaries with an explicit +05:30 offset.
import { z } from 'zod';
import { opt, parseIsoDateTime } from './schemas.js';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const MSG = 'Must be a valid ISO 8601 date or date-time (e.g. 2026-12-01 or 2026-12-01T00:00:00+05:30)';

/** Lower (`end=false`) or upper (`end=true`) bound → normalised UTC ISO string. */
export const rangeBound = (end = false) => z.string().trim()
  .refine((s) => parseIsoDateTime(s) !== null, MSG)
  .transform((s) => {
    const iso = parseIsoDateTime(s);
    return end && DATE_ONLY.test(s) ? new Date(Date.parse(iso) + 86_400_000 - 1).toISOString() : iso;
  });

/** { from?, to? } shape fragment (both optional). */
export const rangeShape = { from: opt(rangeBound(false)), to: opt(rangeBound(true)) };

/** Adds the `from ≤ to` rule (and an optional maximum span in days) to an object schema. */
export function withRange(schema, { maxDays } = {}) {
  return schema
    .refine((v) => !v.from || !v.to || v.from <= v.to, { message: '`from` must not be after `to`', path: ['to'] })
    .refine((v) => !maxDays || !v.from || !v.to || Date.parse(v.to) - Date.parse(v.from) <= maxDays * 86_400_000,
      { message: `The date range can be at most ${maxDays} days`, path: ['from'] });
}
