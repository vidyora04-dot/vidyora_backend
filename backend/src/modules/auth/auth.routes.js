import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { loginLimiter, registerLimiter, passwordResetLimiter } from '../../middleware/rateLimiters.js';
import * as c from './auth.controller.js';
import * as s from './auth.schemas.js';

const r = Router();

// Logout works even with an expired/invalid cookie: authenticate errors are ignored.
const optionalAuth = (req, res, next) => authenticate(req, res, () => next());

r.post('/auth/register', registerLimiter, validate(s.registerSchema), c.register);
r.post('/auth/login', loginLimiter, validate(s.loginSchema), c.login);
r.post('/auth/logout', optionalAuth, c.logout);
r.post('/auth/forgot-password', passwordResetLimiter, validate(s.forgotPasswordSchema), c.forgotPassword);
r.post('/auth/reset-password', passwordResetLimiter, validate(s.resetPasswordSchema), c.resetPassword);
r.get('/auth/me', authenticate, c.me);
r.patch('/auth/me', authenticate, validate(s.updateMeSchema), c.updateMe);
r.post('/auth/change-password', authenticate, validate(s.changePasswordSchema), c.changePassword);

export default r;
