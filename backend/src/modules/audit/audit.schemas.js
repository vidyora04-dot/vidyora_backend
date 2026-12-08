import { z } from 'zod';
import { id, opt } from '../../utils/schemas.js';

export const auditQuery = z.object({
  action: opt(z.string().trim().max(60)),
  entity: opt(z.string().trim().max(40)),
  user_id: opt(id),
}).loose();
