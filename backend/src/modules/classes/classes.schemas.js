import { z } from 'zod';
import { id, opt, nullable, text, bool, isoDateTime, safeUrl } from '../../utils/schemas.js';

const status = z.enum(['scheduled', 'live', 'completed', 'cancelled']);
// §38: where the class happens (omitted = previous behaviour: custom meeting_url → external, else VIDYORA Live/Jitsi).
const meetingProvider = z.enum(['vidyora_live', 'zoom', 'google_meet', 'teams', 'external'], { message: 'Choose VIDYORA Live, Zoom, Google Meet, Microsoft Teams or Other link' });
const duration = z.coerce.number({ message: 'Must be a number' }).int().min(15, 'At least 15 minutes').max(300, 'At most 300 minutes');

export const classesQuery = z.object({
  from: opt(isoDateTime),
  to: opt(isoDateTime),
  batch_id: opt(id),
  course_id: opt(id),
  status: opt(status),
  sort: z.enum(['asc', 'desc']).default('asc'), // QA §31: order by starts_at
}).loose();

export const createClassSchema = z.object({
  batch_id: id,
  subject_id: nullable(id),
  title: text(150, 3),
  starts_at: isoDateTime,
  duration_min: duration.default(60),
  meeting_url: nullable(safeUrl),
  meeting_provider: opt(meetingProvider),
  is_free: bool.default(false),
});

export const updateClassSchema = z.object({
  batch_id: opt(id),
  subject_id: nullable(id),
  title: opt(text(150, 3)),
  starts_at: opt(isoDateTime),
  duration_min: opt(duration),
  meeting_url: nullable(safeUrl),
  meeting_provider: opt(meetingProvider),
  recording_url: nullable(safeUrl),
  is_free: opt(bool),
  status: opt(status),
}).refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');
