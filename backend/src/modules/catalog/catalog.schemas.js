import { z } from 'zod';
import { id, opt, nullable, text, bool } from '../../utils/schemas.js';

const slug = z.string().trim().toLowerCase().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug may contain a-z, 0-9 and hyphens').max(80);
// §39 course-builder detail fields (lists = "what you'll learn" / requirements).
const list = z.array(text(200)).max(20, 'At most 20 items');
const details = (wrap) => ({
  overview: wrap(text(10_000)),
  outcomes: wrap(list),
  requirements: wrap(list),
  language: wrap(text(40)),
  fee_text: wrap(text(120)),
});
const fee = z.coerce.number({ message: 'Fee must be a number' }).int('Fee must be a whole number of rupees').min(0).max(10_000_000);

export const publicCoursesQuery = z.object({
  category: opt(z.string().trim().max(50)),
}).loose();

export const coursesQuery = z.object({
  category_id: opt(id),
  category: opt(z.string().trim().max(50)),
  is_active: opt(bool),
}).loose();

export const slugParam = z.object({ slug: z.string().trim().min(1).max(120) });

export const createCourseSchema = z.object({
  category_id: id,
  title: text(150, 3),
  slug: opt(slug),
  short_description: opt(text(300)),
  description: opt(text(5000)),
  level: opt(text(80)),
  fee: fee.default(0),
  is_active: bool.default(true),
  ...details(opt),
  status: opt(z.enum(['draft', 'published'])), // API default 'published' (compatibility); the builder sends 'draft'
});

export const updateCourseSchema = z.object({
  category_id: opt(id),
  title: opt(text(150, 3)),
  slug: opt(slug),
  short_description: nullable(text(300)),
  description: nullable(text(5000)),
  level: nullable(text(80)),
  fee: opt(fee),
  is_active: opt(bool),
  ...details(nullable),
}).refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');

export const subjectSchema = z.object({ name: text(100, 2) });
