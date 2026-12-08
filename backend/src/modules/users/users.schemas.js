import { z } from 'zod';
import { name, email, phone, password, opt, text } from '../../utils/schemas.js';

const roleKey = z.string().trim().min(1).max(50);
const status = z.enum(['active', 'suspended']);

export const listUsersQuery = z.object({
  role: opt(roleKey),
  status: opt(status),
}).loose();

export const createUserSchema = z.object({
  name,
  email,
  phone,
  password,
  role: roleKey,
  class_level: opt(text(50)),
  city: opt(text(80)),
});

export const updateUserSchema = z.object({
  name: opt(name),
  email: opt(email),
  phone: opt(phone),
  role: opt(roleKey),
  status: opt(status),
  password: opt(password),
}).refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');

export const resetPasswordSchema = z.object({ new_password: password });
