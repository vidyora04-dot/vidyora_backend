import { z } from 'zod';
import { id, opt, nullable, text, bool } from '../../utils/schemas.js';

export const listQuery = z.object({
  unread: opt(bool),
}).loose();

export const broadcastSchema = z.object({
  title: text(150, 3),
  body: nullable(text(2000)),
  // Portal-relative path only (review LOW 12): no external or javascript: links in announcements.
  link: nullable(z.string().trim().max(500).regex(/^\/portal\/[A-Za-z0-9/_\-.?=&%#]*$/, 'Link must be a portal path starting with /portal/')
    .refine((v) => !/(^|\/)\.\.?(\/|$|[?#])|%2e|%2f|%5c/i.test(v), 'Link must be a portal path starting with /portal/')),
  audience: z.enum(['all_students', 'all_teachers', 'everyone', 'batch']),
  batch_id: opt(id),
}).refine((d) => d.audience !== 'batch' || d.batch_id !== undefined, { message: 'batch_id is required for audience "batch"', path: ['batch_id'] });
