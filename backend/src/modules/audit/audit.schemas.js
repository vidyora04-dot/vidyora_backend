import { z } from 'zod';
import { id, opt } from '../../utils/schemas.js';
import { rangeShape, withRange } from '../../utils/dateRange.js';

/** GET /audit-logs and GET /exports/audit-logs.csv filters (§36: + from/to date range, inclusive). */
export const auditQuery = withRange(z.object({
  action: opt(z.string().trim().max(60)),
  entity: opt(z.string().trim().max(40)),
  user_id: opt(id),
  ...rangeShape,
}).loose());
