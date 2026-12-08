import { z } from 'zod';
import { id, opt, nullable, text } from '../../utils/schemas.js';
import { MATERIAL_TYPES } from '../materials/materials.schemas.js';

export const classesQuery = z.object({
  scope: z.enum(['upcoming', 'past']).default('upcoming'),
}).loose();

export const materialsQuery = z.object({
  course_id: opt(id),
  subject_id: opt(id),
  type: opt(z.enum(MATERIAL_TYPES)),
}).loose();

export const askDoubtSchema = z.object({
  course_id: id,
  subject_id: nullable(id),
  question: text(2000, 5),
});
