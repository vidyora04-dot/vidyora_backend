import { z } from 'zod';
import { opt, text } from '../../utils/schemas.js';

export const configSchema = z.object({
  client_id: z.string().trim().min(10, 'Paste the OAuth client ID').max(200).regex(/^[A-Za-z0-9._-]+$/, 'Client ID has unexpected characters'),
  client_secret: opt(z.string().trim().min(10, 'Paste the OAuth client secret').max(200).regex(/^[\x21-\x7e]+$/, 'Client secret has unexpected characters')),
}).strict();

export const callbackQuery = z.object({
  code: opt(z.string().max(2000)),
  state: opt(z.string().max(200)),
  error: opt(z.string().max(200)),
}).loose();

export const connectQuery = z.object({ format: opt(z.enum(['json', 'redirect'])) }).loose();

export const publishSchema = z.object({
  title: text(100, 3),
  description: opt(z.string().trim().max(5000)),
  privacy: z.enum(['private', 'unlisted', 'public']),
  checklist: z.object({
    teacher_consent: z.literal(true, { message: 'Confirm the teacher agreed to publishing' }),
    no_student_personal_data: z.literal(true, { message: 'Confirm the video shows no student personal data' }),
    not_paid_content: z.literal(true, { message: 'Confirm this is not paid-only course content' }),
  }, { message: 'The publish checklist is required' }),
}).strict();
