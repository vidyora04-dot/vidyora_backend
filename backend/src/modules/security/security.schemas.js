import { z } from 'zod';
import { id } from '../../utils/schemas.js';

const code = z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from your authenticator app');
const recoveryCode = z.string().trim().min(10, 'Enter a recovery code').max(32);
const password = z.string().min(1, 'Password is required').max(128);

const oneOf = (d, ctx) => {
  const n = (d.code !== undefined ? 1 : 0) + (d.recovery_code !== undefined ? 1 : 0);
  if (n !== 1) ctx.addIssue({ code: 'custom', path: ['code'], message: 'Send either a code or a recovery_code' });
};

export const verifySchema = z.object({ code: code.optional(), recovery_code: recoveryCode.optional() }).strict().superRefine(oneOf);
export const setupSchema = z.object({ password }).strict();
export const enableSchema = z.object({ code }).strict();
export const disableSchema = z.object({ password, code: code.optional(), recovery_code: recoveryCode.optional() }).strict().superRefine(oneOf);
export const regenerateSchema = z.object({ password, code }).strict();
export const securitySettingsSchema = z.object({
  require_2fa_roles: z.array(z.string().trim().min(1).max(50)).max(50),
}).strict();
export const userSessionParams = z.object({ id, sessionId: id });
