// Reusable zod building blocks shared by module schemas.
import { z } from 'zod';

const blankToUndef = (v) => (v === '' || v === null ? undefined : v);
const blankToNull = (v) => (v === '' ? null : v);

/** Optional field: '' and null are treated as "not provided". */
export const opt = (schema) => z.preprocess(blankToUndef, schema.optional());
/** Optional + clearable: '' / null → null (clears the column), missing → untouched. */
export const nullable = (schema) => z.preprocess(blankToNull, schema.nullable().optional());

export const id = z.coerce.number({ message: 'Must be a number' }).int().positive();
export const idParam = z.object({ id });

export const text = (max = 200, min = 1) => z.string().trim().min(min, min === 1 ? 'Required' : `Must be at least ${min} characters`).max(max);

export const name = z.string().trim().min(2, 'Name must be at least 2 characters').max(100);
export const email = z.string().trim().toLowerCase().max(254).pipe(z.email({ message: 'Enter a valid email address' }));
export const phone = z.string().trim().regex(/^\+?[0-9][0-9\s-]{6,18}[0-9]$/, 'Enter a valid phone number');
/** New passwords (register / change / reset / admin-set): ≥ 8 chars with at least one letter and one number.
 *  Login never applies this rule, so existing accounts with older passwords keep working. */
export const password = z.string().min(8, 'Password must be at least 8 characters').max(128)
  .refine((v) => /[A-Za-z]/.test(v) && /[0-9]/.test(v), 'Password must contain at least one letter and one number');

export const bool = z.preprocess((v) => {
  if (v === 'true' || v === 1 || v === '1') return true;
  if (v === 'false' || v === 0 || v === '0') return false;
  return v;
}, z.boolean({ message: 'Must be true or false' }));

/** Any parseable date-time → normalised ISO-8601 UTC string. */
export const isoDateTime = z.string().trim().refine((s) => !Number.isNaN(Date.parse(s)), 'Must be a valid ISO 8601 date-time')
  .transform((s) => new Date(s).toISOString());

/** Calendar date YYYY-MM-DD (a full ISO date-time is accepted and truncated). */
export const isoDate = z.string().trim()
  .refine((s) => /^\d{4}-\d{2}-\d{2}/.test(s) && !Number.isNaN(Date.parse(s.slice(0, 10))), 'Must be a date (YYYY-MM-DD)')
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
