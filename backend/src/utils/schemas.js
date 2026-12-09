// Reusable zod building blocks shared by module schemas.
import { z } from 'zod';

const blankToUndef = (v) => (v === '' || v === null ? undefined : v);
const blankToNull = (v) => (v === '' ? null : v);

/** Optional field: '' and null are treated as "not provided". */
export const opt = (schema) => z.preprocess(blankToUndef, schema.optional());
/** Optional + clearable: '' / null → null (clears the column), missing → untouched. */
export const nullable = (schema) => z.preprocess(blankToNull, schema.nullable().optional());

// Ids are plain decimal integers: strings such as "0x10", "1e2" or " 1.0" are rejected instead of being coerced (QA §31).
export const id = z.preprocess((v) => (typeof v === 'string' ? (/^\s*\d+\s*$/.test(v) ? Number(v) : Number.NaN) : v),
  z.number({ message: 'Must be a number' }).int().positive());
export const idParam = z.object({ id });

export const text = (max = 200, min = 1) => z.string().trim().min(min, min === 1 ? 'Required' : `Must be at least ${min} characters`).max(max);

export const name = z.string().trim().min(2, 'Name must be at least 2 characters').max(100);
export const email = z.string().trim().toLowerCase().max(254).pipe(z.email({ message: 'Enter a valid email address' }));
export const phone = z.string().trim().regex(/^\+?[0-9][0-9\s-]{6,18}[0-9]$/, 'Enter a valid phone number');
/** New passwords (register / change / reset / admin-set): ≥ 8 chars with at least one letter and one number.
 *  Login never applies this rule, so existing accounts with older passwords keep working. */
export const password = z.string().min(8, 'Password must be at least 8 characters').max(128)
  .refine((v) => /[A-Za-z]/.test(v) && /[0-9]/.test(v), 'Password must contain at least one letter and one number')
  // bcrypt only uses the first 72 bytes; longer passwords would be silently truncated (QA §31).
  .refine((v) => Buffer.byteLength(v, 'utf8') <= 72, 'Password must be at most 72 bytes (about 72 Latin characters)');

export const bool = z.preprocess((v) => {
  if (v === 'true' || v === 1 || v === '1') return true;
  if (v === 'false' || v === 0 || v === '0') return false;
  return v;
}, z.boolean({ message: 'Must be true or false' }));

/** True when YYYY-MM-DD names a real calendar day (rejects 2026-02-30, which Date.parse silently rolls over). */
const realDay = (y, m, d) => {
  const t = new Date(Date.UTC(+y, +m - 1, +d));
  return t.getUTCFullYear() === +y && t.getUTCMonth() === +m - 1 && t.getUTCDate() === +d;
};

const ISO_DT = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * ISO 8601 date-time → normalised ISO-8601 UTC string (QA §31). Only ISO shapes are accepted (no "12/10/2026" or
 * "1"), the calendar day must exist, and a value without an offset is taken as UTC (never the server's local zone).
 * Returns null when invalid.
 */
export function parseIsoDateTime(input) {
  const m = ISO_DT.exec(String(input).trim());
  if (!m) return null;
  const [, y, mo, d, hh = '00', mi = '00', ss = '00', frac = '', off = 'Z'] = m;
  if (!realDay(y, mo, d) || +hh > 23 || +mi > 59 || +ss > 59) return null;
  const zone = off.toUpperCase() === 'Z' ? 'Z' : `${off.slice(0, 3)}:${off.slice(-2)}`;
  if (zone !== 'Z' && (+off.slice(1, 3) > 23 || +off.slice(-2) > 59)) return null;
  const ms = Date.parse(`${y}-${mo}-${d}T${hh}:${mi}:${ss}${frac.slice(0, 4)}${zone}`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export const isoDateTime = z.string().trim()
  .refine((s) => parseIsoDateTime(s) !== null, 'Must be a valid ISO 8601 date-time (e.g. 2026-12-10T11:30:00Z or 2026-12-10T17:00:00+05:30)')
  .transform((s) => parseIsoDateTime(s));

/** Calendar date YYYY-MM-DD (a full ISO date-time is accepted and truncated); the day must exist. */
export const isoDate = z.string().trim()
  .refine((s) => /^\d{4}-\d{2}-\d{2}/.test(s) && realDay(s.slice(0, 4), s.slice(5, 7), s.slice(8, 10)), 'Must be a date (YYYY-MM-DD)')
  .transform((s) => s.slice(0, 10));

/** URL safe to render as a link: http(s)://, site-relative "/..." or the "#" placeholder. */
export const safeUrl = z.string().trim().max(2000)
  .refine((s) => /^https?:\/\/[^\s]+$/i.test(s) || /^\/(?!\/)[^\s]*$/.test(s) || /^#[^\s]*$/.test(s),
    'Must be an http(s) URL, a /relative path or "#"');

export const listQuery = z.object({
  page: opt(z.coerce.number().int().min(1)),
  limit: opt(z.coerce.number().int().min(1)),
  search: opt(z.string().trim().max(100)),
}).loose();
