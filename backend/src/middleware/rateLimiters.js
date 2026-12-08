import jwt from 'jsonwebtoken';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { config } from '../config/env.js';
import { fail } from '../utils/response.js';

const handler = (message) => (req, res) => fail(res, 429, 'RATE_LIMITED', message);

const base = { standardHeaders: 'draft-7', legacyHeaders: false };

/** Login: 10 failed attempts / 15 min per IP (successful logins are not counted). */
export const loginLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  handler: handler('Too many login attempts. Please try again in 15 minutes.'),
});

export const registerLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 20,
  handler: handler('Too many registrations from this network. Please try again later.'),
});

export const enquiryLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 30,
  handler: handler('Too many enquiries submitted. Please try again later.'),
});

/** Forgot / reset password: 10 requests / 15 min per IP. */
export const passwordResetLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  handler: handler('Too many password reset attempts. Please try again in 15 minutes.'),
});

/** Per signed-in user (falls back to the client IP). */
const userKey = (req) => (req.user ? `u:${req.user.id}` : `ip:${ipKeyGenerator(req.ip)}`);

/**
 * Global API limiter runs before route-level authentication, so it identifies the user from a *validly signed*
 * session cookie (signature + expiry checked; a forged/expired cookie counts against the IP). A school or family
 * behind one NAT address therefore gets one budget per signed-in user instead of one shared budget.
 */
const sessionKey = (req) => {
  const token = req.cookies?.[config.cookieName];
  if (token) {
    try {
      const { sub } = jwt.verify(token, config.jwt.secret, { algorithms: ['HS256'] });
      if (sub) return `u:${sub}`;
    } catch { /* invalid or expired → IP */ }
  }
  return `ip:${ipKeyGenerator(req.ip)}`;
};

/** Every /api/v1 request: 2000 / 15 min per signed-in user, else per IP (`API_RATE_LIMIT`). */
export const apiLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.API_RATE_LIMIT) || 2000,
  keyGenerator: sessionKey,
  handler: handler('Too many requests. Please slow down.'),
});

/** File uploads (materials, assignments, submissions, doubt images, avatars): 60 / 15 min per user. */
export const uploadLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.UPLOAD_RATE_LIMIT) || 60,
  keyGenerator: userKey,
  handler: handler('Too many uploads. Please wait a few minutes and try again.'),
});

/** AI assistant messages: 10 / minute per user (the daily quota is enforced separately). */
export const aiLimiter = rateLimit({
  ...base,
  windowMs: 60 * 1000,
  limit: Number(process.env.AI_RATE_LIMIT_PER_MIN) || 10,
  keyGenerator: userKey,
  handler: handler('You are sending messages too quickly. Please wait a moment.'),
});

/** CSV exports and personal data export: 30 / 15 min per user. */
export const exportLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: userKey,
  handler: handler('Too many export requests. Please try again later.'),
});

/** v5 §28.1 `POST /email/test`: 10 / hour per user (`EMAIL_TEST_RATE_LIMIT`). */
export const emailTestLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: Number(process.env.EMAIL_TEST_RATE_LIMIT) || 10,
  keyGenerator: userKey,
  handler: handler('Too many test emails. Please try again in an hour.'),
});
