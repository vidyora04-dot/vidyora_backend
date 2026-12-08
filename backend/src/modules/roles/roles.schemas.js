import { z } from 'zod';

export const updatePermissionsSchema = z.object({
  permissions: z.array(z.string().trim().min(1).max(100)).max(500),
});
