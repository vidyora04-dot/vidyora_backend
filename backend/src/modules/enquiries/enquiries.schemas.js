import { z } from 'zod';
import { id, name, email, phone, password, opt, nullable, text } from '../../utils/schemas.js';

const status = z.enum(['new', 'contacted', 'converted', 'closed']);
const type = z.enum(['demo', 'contact', 'free_session']);

export const createEnquirySchema = z.object({
  name,
  phone,
  email: opt(email),
  course_interest: opt(text(150)),
  message: opt(text(2000)),
  type: type.default('contact'),
  class_id: opt(id),
});

export const convertSchema = z.object({
  email,
  password: opt(password),
  name: opt(name),
  phone: opt(phone),
});

export const enquiriesQuery = z.object({
  status: opt(status),
  type: opt(type),
}).loose();

export const updateEnquirySchema = z.object({
  status: opt(status),
  notes: nullable(text(2000)),
}).refine((d) => d.status !== undefined || d.notes !== undefined, 'Provide status and/or notes');
