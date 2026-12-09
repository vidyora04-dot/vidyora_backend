import { z } from 'zod';

const str = (max) => z.string().trim().max(max);
const blankOr = (schema, msg) => z.string().trim().max(2000).refine((s) => s === '' || schema.safeParse(s).success, msg);
const httpUrl = z.string().regex(/^https?:\/\/[^\s]+$/i);

export const updateSettingsSchema = z.object({
  org_name: z.string().trim().min(2, 'Organisation name is required').max(100).optional(),
  tagline: str(150).optional(),
  contact_phone: blankOr(z.string().regex(/^\+?[0-9][0-9\s-]{6,18}[0-9]$/), 'Enter a valid phone number').optional(),
  contact_email: blankOr(z.email(), 'Enter a valid email address').optional(),
  contact_address: str(300).optional(),
  whatsapp: blankOr(z.string().regex(/^\+?[0-9][0-9\s-]{6,18}[0-9]$/), 'Enter a valid WhatsApp number').optional(),
  youtube_url: blankOr(httpUrl, 'Must be an http(s) URL').optional(),
  instagram_url: blankOr(httpUrl, 'Must be an http(s) URL').optional(),
  support_hours: str(100).optional(),
  // v3 §17 (admin-only, not public). A number or numeric string; null/true/'' are rejected, not coerced to 0/1 (QA §31).
  reminder_minutes_before: z.preprocess((v) => (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v),
    z.number({ message: 'Must be a whole number of minutes' }).int().min(0, '0 turns reminders off').max(1440)).optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');
