import { z } from 'zod';
import { id, opt, nullable, text, bool, isoDateTime } from '../../utils/schemas.js';

export const VISIBILITY = ['enrolled', 'staff', 'public'];
const visibility = z.enum(VISIBILITY);
const duration = z.coerce.number().int().min(0).max(24 * 3600);

export const listQuery = z.object({
  course_id: opt(id),
  batch_id: opt(id),
  class_id: opt(id),
  status: opt(z.enum(['recording', 'processing', 'ready', 'failed'])),
  source: opt(z.enum(['live_capture', 'upload', 'external'])),
  visibility: opt(visibility),
  youtube_status: opt(z.enum(['queued', 'uploading', 'published', 'failed'])),
}).loose();

export const studentListQuery = z.object({ course_id: opt(id), subject_id: opt(id) }).loose();

export const startCaptureSchema = z.object({
  class_id: id,
  title: opt(text(150, 3)),
  description: nullable(text(2000)),
  consent_confirmed: z.literal(true, { message: 'Confirm that participants have been told the class is recorded' }),
  mime: z.string().trim().min(3).max(100),
}).strict();

export const chunkParams = z.object({ id, index: z.coerce.number().int().min(0).max(100_000) });

export const completeSchema = z.object({ duration_sec: opt(duration) }).strict();

const target = {
  class_id: opt(id),
  batch_id: opt(id),
  course_id: opt(id),
  subject_id: nullable(id),
  title: text(150, 3),
  description: nullable(text(2000)),
  visibility: opt(visibility),
  duration_sec: opt(duration),
  recorded_at: opt(isoDateTime),
  consent_confirmed: opt(bool),
};

/** Text fields of the multipart upload. */
export const uploadSchema = z.object(target);

export const externalSchema = z.object({
  ...target,
  url: z.string().trim().max(2000).regex(/^https:\/\/[^\s]+$/i, 'Must be an https:// link'),
}).strict();

export const updateSchema = z.object({
  title: opt(text(150, 3)),
  description: nullable(text(2000)),
  visibility: opt(visibility),
  subject_id: nullable(id),
  retention_until: nullable(isoDateTime),
  youtube_url: nullable(z.string().trim().max(500).regex(/^https?:\/\/[^\s]+$/i, 'Must be a link')),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');
