import { z } from 'zod';
import { email, opt } from '../../utils/schemas.js';
import { MAIL_KINDS } from '../../utils/mailer.js';

// page/limit are clamped by getPagination like every other list (QA §31: page=0 → page 1, limit>100 → 100).
export const outboxQuery = z.object({
  kind: opt(z.enum(MAIL_KINDS)),
  status: opt(z.enum(['queued', 'sent', 'failed', 'outbox'])),
}).loose();

export const testSchema = z.object({ to: email });
