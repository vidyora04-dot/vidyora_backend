import { z } from 'zod';
import { id } from '../../utils/schemas.js';

export const setAttendanceSchema = z.object({
  records: z.array(z.object({
    student_id: id,
    status: z.enum(['present', 'late', 'absent']),
  })).min(1, 'Provide at least one record').max(50)
    .refine((rs) => new Set(rs.map((r) => r.student_id)).size === rs.length, 'Each student may appear only once'),
});
