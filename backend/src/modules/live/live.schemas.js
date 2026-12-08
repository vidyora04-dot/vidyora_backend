import { z } from 'zod';
import { opt } from '../../utils/schemas.js';

export const chatQuery = z.object({
  after_id: opt(z.coerce.number().int().min(0)),
  limit: opt(z.coerce.number().int().min(1).max(500)),
}).loose();

export const mediaSettingsSchema = z.object({
  meeting_provider: z.enum(['vidyora_live', 'jitsi']).optional(),
  recording_quota_gb: z.coerce.number().min(1).max(100_000).optional(),
  recording_retention_days: z.coerce.number().int().min(0).max(3650).optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');
