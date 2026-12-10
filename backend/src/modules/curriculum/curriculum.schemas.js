// §39 request schemas (builder, learning, public). Multipart lesson forms arrive as strings: ints/bools are coerced.
import { z } from 'zod';
import { id, opt, nullable, text, bool } from '../../utils/schemas.js';

export const LESSON_TYPES = ['video', 'notes', 'live_class', 'test', 'assignment', 'text'];
export const SOURCE_TYPES = ['recording', 'material', 'test', 'assignment', 'class'];

/** Non-negative integer that also accepts a decimal string (multipart). */
const intIn = (min, max, label = 'Must be a whole number') => z.preprocess(
  (v) => (typeof v === 'string' ? (/^\s*\d+\s*$/.test(v) ? Number(v) : Number.NaN) : v),
  z.number({ message: label }).int(label).min(min).max(max),
);

export const slugParam = z.object({ slug: z.string().trim().min(1).max(120) });

export const builderCoursesQuery = z.object({
  search: opt(z.string().trim().max(100)),
  status: opt(z.enum(['draft', 'published', 'archived'])),
}).loose();

export const duplicateSchema = z.object({
  title: opt(text(150, 3)),
}).strict();

export const moduleCreateSchema = z.object({
  title: text(150, 2),
  description: opt(text(2000)),
  subject_id: opt(id),
}).strict();

export const moduleUpdateSchema = z.object({
  title: opt(text(150, 2)),
  description: nullable(text(2000)),
  subject_id: nullable(id),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');

export const orderSchema = z.object({
  modules: z.array(z.object({
    id,
    lessons: z.array(id).max(500),
  }).strict()).max(200),
}).strict();

const lessonFields = {
  title: text(150, 2),
  status: z.enum(['draft', 'published']),
  is_preview: bool,
  duration_min: intIn(0, 1440, 'Duration must be 0–1440 minutes'),
  recording_id: id,
  youtube_url: z.string().trim().min(1).max(500),
  material_id: id,
  class_id: id,
  test_id: id,
  assignment_id: id,
  body: z.string().max(50_000, 'Text must be at most 50 000 characters'),
  public_file: bool,
};

export const lessonCreateSchema = z.object({
  title: lessonFields.title,
  type: z.enum(LESSON_TYPES),
  status: opt(lessonFields.status),
  is_preview: opt(lessonFields.is_preview),
  duration_min: opt(lessonFields.duration_min),
  recording_id: opt(lessonFields.recording_id),
  youtube_url: opt(lessonFields.youtube_url),
  material_id: opt(lessonFields.material_id),
  class_id: opt(lessonFields.class_id),
  test_id: opt(lessonFields.test_id),
  assignment_id: opt(lessonFields.assignment_id),
  body: opt(lessonFields.body),
  public_file: opt(lessonFields.public_file),
}).strict();

export const lessonUpdateSchema = z.object({
  title: opt(lessonFields.title),
  type: opt(z.enum(LESSON_TYPES)),
  status: opt(lessonFields.status),
  is_preview: opt(lessonFields.is_preview),
  duration_min: nullable(lessonFields.duration_min),
  recording_id: nullable(lessonFields.recording_id),
  youtube_url: nullable(lessonFields.youtube_url),
  material_id: nullable(lessonFields.material_id),
  class_id: nullable(lessonFields.class_id),
  test_id: nullable(lessonFields.test_id),
  assignment_id: nullable(lessonFields.assignment_id),
  body: nullable(lessonFields.body),
  public_file: opt(lessonFields.public_file),
  remove_video: opt(bool),
}).strict();

export const sourcesQuery = z.object({
  type: z.enum(SOURCE_TYPES),
  search: opt(z.string().trim().max(100)),
}).loose();

export const progressSchema = z.object({
  position_seconds: opt(intIn(0, 864_000)),
  duration_seconds: opt(intIn(1, 864_000)),
  watched_seconds: opt(intIn(0, 864_000)),
  completed: opt(bool),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to record');

export const fileQuery = z.object({ download: opt(bool) }).loose();

export const progressExportQuery = z.object({ batch_id: id }).loose();
