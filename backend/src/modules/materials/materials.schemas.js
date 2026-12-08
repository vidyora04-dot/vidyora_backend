import { z } from 'zod';
import { id, opt, nullable, text, safeUrl, bool } from '../../utils/schemas.js';

export const MATERIAL_TYPES = ['pdf', 'ppt', 'worksheet', 'assignment', 'recording', 'link'];
const type = z.enum(MATERIAL_TYPES);

export const materialsQuery = z.object({
  course_id: opt(id),
  subject_id: opt(id),
  type: opt(type),
}).loose();

export const createMaterialSchema = z.object({
  course_id: id,
  subject_id: nullable(id),
  title: text(150, 3),
  type,
  url: safeUrl,
  description: nullable(text(1000)),
  is_downloadable: opt(bool),
});

/** Text fields of the multipart upload (file itself is validated by the upload middleware). */
export const uploadMaterialSchema = z.object({
  course_id: id,
  subject_id: nullable(id),
  title: text(150, 3),
  description: nullable(text(1000)),
  is_downloadable: opt(bool),
  type: opt(z.enum(MATERIAL_TYPES.filter((t) => t !== 'link'))),
});

export const fileQuery = z.object({ download: opt(bool) }).loose();
