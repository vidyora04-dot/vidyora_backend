import { z } from 'zod';
import { name, email, phone, password, opt, nullable, text } from '../../utils/schemas.js';

export const registerSchema = z.object({
  name,
  email,
  phone,
  password,
  class_level: opt(text(50)),
  city: opt(text(80)),
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().min(1, 'Email is required').max(254),
  password: z.string().min(1, 'Password is required').max(128),
});

export const updateMeSchema = z.object({
  name: opt(name),
  phone: opt(phone),
  city: nullable(text(80)),
  class_level: nullable(text(50)),
  guardian_name: nullable(text(100)),
  guardian_phone: nullable(phone),
});

export const changePasswordSchema = z.object({
  current_password: z.string().min(1, 'Current password is required').max(128),
  new_password: password,
});

export const forgotPasswordSchema = z.object({ email });

export const resetPasswordSchema = z.object({
  token: z.string().trim().min(10, 'Reset token is required').max(200),
  new_password: password,
});
