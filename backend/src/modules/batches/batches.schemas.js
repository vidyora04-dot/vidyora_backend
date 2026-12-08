import { z } from 'zod';
import { id, opt, nullable, text, isoDate } from '../../utils/schemas.js';

const status = z.enum(['planned', 'active', 'completed']);
const maxStudents = z.coerce.number({ message: 'Must be a number' }).int().min(1, 'A batch needs at least 1 seat').max(6, 'A batch can have at most 6 students');

export const batchesQuery = z.object({
  course_id: opt(id),
  teacher_id: opt(id),
  status: opt(status),
}).loose();

export const createBatchSchema = z.object({
  course_id: id,
  name: text(100, 2),
  teacher_id: nullable(id),
  max_students: maxStudents.default(6),
  start_date: nullable(isoDate),
  schedule_note: nullable(text(300)),
  status: status.default('planned'),
});

export const updateBatchSchema = z.object({
  course_id: opt(id),
  name: opt(text(100, 2)),
  teacher_id: nullable(id),
  max_students: opt(maxStudents),
  start_date: nullable(isoDate),
  schedule_note: nullable(text(300)),
  status: opt(status),
}).refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');

export const enrollSchema = z.object({ student_id: id });
