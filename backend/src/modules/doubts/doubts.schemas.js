import { z } from 'zod';
import { id, opt, text } from '../../utils/schemas.js';

export const doubtsQuery = z.object({
  status: opt(z.enum(['open', 'answered'])),
  course_id: opt(id),
}).loose();

export const answerSchema = z.object({ answer: text(5000, 2) });
