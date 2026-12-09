import { z } from 'zod';
import { id, opt } from '../../utils/schemas.js';
import { rangeShape, withRange } from '../../utils/dateRange.js';

export const overviewQuery = z.object({
  days: z.coerce.number({ message: 'Must be a number' }).int().min(1).max(365).default(30),
}).loose();

/** §36 GET /reports/insights — range ≤ 366 days (defaults: last 30 days), optional course / batch narrowing. */
export const insightsQuery = withRange(z.object({
  ...rangeShape,
  course_id: opt(id),
  batch_id: opt(id),
}).loose(), { maxDays: 366 });
