import { z } from 'zod';

export const overviewQuery = z.object({
  days: z.coerce.number({ message: 'Must be a number' }).int().min(1).max(365).default(30),
}).loose();
