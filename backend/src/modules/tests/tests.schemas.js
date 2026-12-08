import { z } from 'zod';
import { id, opt, nullable, text, bool, isoDateTime } from '../../utils/schemas.js';

const type = z.enum(['chapter', 'weekly', 'monthly', 'mock', 'practice']);
const status = z.enum(['draft', 'published', 'closed']);
const duration = z.coerce.number({ message: 'Must be a number' }).int().min(1, 'At least 1 minute').max(600, 'At most 600 minutes');
const negative = z.coerce.number({ message: 'Must be a number' }).min(0, 'Cannot be negative').max(100);
const marks = z.coerce.number({ message: 'Must be a number' }).positive('Must be more than 0').max(100);
const options = z.array(z.string().trim().min(1, 'Options cannot be empty').max(500)).min(2, 'At least 2 options').max(6, 'At most 6 options');
const idx = z.coerce.number({ message: 'Must be a number' }).int().min(0);
const order = z.coerce.number().int().min(0).max(10000);

export const testsQuery = z.object({
  course_id: opt(id),
  batch_id: opt(id),
  status: opt(status),
}).loose();

export const createTestSchema = z.object({
  course_id: id,
  batch_id: nullable(id),
  subject_id: nullable(id),
  title: text(150, 3),
  type: type.default('chapter'),
  instructions: nullable(text(3000)),
  duration_min: duration.default(30),
  negative_marks: negative.default(0),
  available_from: nullable(isoDateTime),
  available_until: nullable(isoDateTime),
  show_answers: opt(bool),
  // review MED 5: when students see correct answers + explanations. Default 'after_close'.
  answers_visibility: opt(z.enum(['after_close', 'immediately', 'never'])),
});

export const updateTestSchema = z.object({
  course_id: opt(id),
  batch_id: nullable(id),
  subject_id: nullable(id),
  title: opt(text(150, 3)),
  type: opt(type),
  instructions: nullable(text(3000)),
  duration_min: opt(duration),
  negative_marks: opt(negative),
  available_from: nullable(isoDateTime),
  available_until: nullable(isoDateTime),
  show_answers: opt(bool),
  answers_visibility: opt(z.enum(['after_close', 'immediately', 'never'])),
}).refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');

export const createQuestionSchema = z.object({
  question: text(3000, 3),
  options,
  correct_index: idx,
  marks: marks.default(4),
  explanation: nullable(text(3000)),
  sort_order: opt(order),
});

export const updateQuestionSchema = z.object({
  question: opt(text(3000, 3)),
  options: opt(options),
  correct_index: opt(idx),
  marks: opt(marks),
  explanation: nullable(text(3000)),
  sort_order: opt(order),
}).refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');

const answersMap = z.record(z.string().regex(/^\d+$/, 'Keys must be question ids'), z.union([z.number().int(), z.null()]));

export const saveAnswersSchema = z.object({ answers: answersMap });
export const submitSchema = z.object({ answers: answersMap.optional() });
