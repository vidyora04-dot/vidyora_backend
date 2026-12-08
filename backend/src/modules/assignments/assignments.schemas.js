import { z } from 'zod';
import { bool, id, isoDateTime, nullable, opt, text } from '../../utils/schemas.js';

const marks = z.coerce.number({ message: 'Must be a number' }).min(0.5).max(1000);

export const listQuery = z.object({
  course_id: opt(id),
  batch_id: opt(id),
  status: opt(z.enum(['draft', 'published', 'closed'])),
}).loose();

export const createSchema = z.object({
  course_id: id,
  batch_id: nullable(id),
  subject_id: nullable(id),
  title: text(150, 3),
  instructions: nullable(text(5000)),
  max_marks: opt(marks),
  due_at: isoDateTime,
  allow_late: opt(bool),
});

export const updateSchema = z.object({
  course_id: opt(id),
  batch_id: nullable(id),
  subject_id: nullable(id),
  title: opt(text(150, 3)),
  instructions: nullable(text(5000)),
  max_marks: opt(marks),
  due_at: opt(isoDateTime),
  allow_late: opt(bool),
  remove_attachment: opt(bool),
});

export const gradeSchema = z.object({
  marks: z.coerce.number({ message: 'Must be a number' }).min(0),
  feedback: nullable(text(5000)),
  status: z.enum(['graded', 'returned']).default('graded'),
});

export const submitSchema = z.object({
  text_answer: nullable(text(20000)),
});
