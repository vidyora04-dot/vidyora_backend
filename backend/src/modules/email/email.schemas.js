import { z } from 'zod';
import { email, opt } from '../../utils/schemas.js';
import { MAIL_KINDS } from '../../utils/mailer.js';

export const outboxQuery = z.object({
  page: opt(z.coerce.number().int().min(1)),
  limit: opt(z.coerce.number().int().min(1)),
  kind: opt(z.enum(MAIL_KINDS)),
  status: opt(z.enum(['queued', 'sent', 'failed', 'outbox'])),
}).loose();

export const testSchema = z.object({ to: email });
