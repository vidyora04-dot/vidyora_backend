import { z } from 'zod';
import { bool, nullable, text } from '../../utils/schemas.js';

const fields = {
  headline: nullable(text(120)),
  bio: nullable(text(2000)),
  qualification: nullable(text(200)),
  experience_years: nullable(z.coerce.number().int().min(0).max(60)),
  subjects: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
};

export const teacherProfileSchema = z.object(fields).strict();

export const adminTeacherProfileSchema = z.object({
  ...fields,
  is_public: bool.optional(),
  sort_order: z.coerce.number().int().min(0).max(10000).optional(),
}).strict();

export const userIdParam = z.object({ userId: z.coerce.number().int().positive() });
