import { verifySession } from '../utils/sessionToken.js';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { config } from '../config/env.js';
import { fail } from '../utils/response.js';
import { SqliteRateLimitStore, BatchedSqliteRateLimitStore, useSharedStore, rateLimitInstances } from './rateLimitStore.js';

const handler = (message) => (req, res) => fail(res, 429, 'RATE_LIMITED', message);

const base = { standardHeaders: 'draft-7', legacyHeaders: false };
/**
 * §34 multi-instance (src/middleware/rateLimitStore.js): with RATE_LIMIT_INSTANCES > 1 every limiter uses ONE exact
 * shared budget in the DB (one UPSERT per limited request) unless RATE_LIMIT_STORE=memory, in which case each process
 * enforces 1/N of the budget (approximate: depends on the balancer spreading a client evenly).
 */
const store = (name) => (useSharedStore() ? { store: new SqliteRateLimitStore(name) } : {});
const INSTANCES = rateLimitInstances();
const share = (n) => (useSharedStore() ? n : Math.max(1, Math.ceil(n / INSTANCES)));

/** Login: 10 failed attempts / 15 min per IP (successful logins are not counted). */
export const loginLimiter = rateLimit({
  ...base,
  ...store('login'),
  windowMs: 15 * 60 * 1000,
  limit: share(10),
  skipSuccessfulRequests: true,
  handler: handler('Too many login attempts. Please try again in 15 minutes.'),
});

/** §35 2FA codes (verify / setup / enable / disable / regenerate): 10 failed requests / 15 min per IP. */
export const twoFactorLimiter = rateLimit({
  ...base,
  ...store('twofa'),
  windowMs: 15 * 60 * 1000,
  limit: share(Number(process.env.TWO_FACTOR_RATE_LIMIT) || 10),
  skipSuccessfulRequests: true,
  handler: handler('Too many verification attempts. Please try again in 15 minutes.'),
});

export const registerLimiter = rateLimit({
  ...base,
  ...store('register'),
  windowMs: 60 * 60 * 1000,
  limit: share(20),
  handler: handler('Too many registrations from this network. Please try again later.'),
});

export const enquiryLimiter = rateLimit({
  ...base,
  ...store('enquiry'),
  windowMs: 60 * 60 * 1000,
  limit: share(30),
  handler: handler('Too many enquiries submitted. Please try again later.'),
});

/** Forgot / reset password: 10 requests / 15 min per IP. */
export const passwordResetLimiter = rateLimit({
  ...base,
  ...store('pwreset'),
  windowMs: 15 * 60 * 1000,
  limit: share(10),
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
  const sub = verifySession(req, token)?.sub; // invalid or expired → IP
  if (sub) return `u:${sub}`;
  return `ip:${ipKeyGenerator(req.ip)}`;
};

/** Every /api/v1 request: 2000 / 15 min per signed-in user, else per IP (`API_RATE_LIMIT`). */
export const apiLimiter = rateLimit({
  ...base,
  // §34.x: hit on EVERY request → write-batched shared store (one transaction per instance per second), not one
  // cross-process UPSERT per request (see BatchedSqliteRateLimitStore).
  ...(useSharedStore() ? { store: new BatchedSqliteRateLimitStore('api') } : {}),
  windowMs: 15 * 60 * 1000,
  limit: share(Number(process.env.API_RATE_LIMIT) || 2000),
  keyGenerator: sessionKey,
  passOnStoreError: true, // coarse abuse guard: a busy shared store must not turn every request into an error
  handler: handler('Too many requests. Please slow down.'),
});

/** File uploads (materials, assignments, submissions, doubt images, avatars): 60 / 15 min per user. */
export const uploadLimiter = rateLimit({
  ...base,
  ...store('upload'),
  windowMs: 15 * 60 * 1000,
  limit: share(Number(process.env.UPLOAD_RATE_LIMIT) || 60),
  keyGenerator: userKey,
  handler: handler('Too many uploads. Please wait a few minutes and try again.'),
});

/** AI assistant messages: 10 / minute per user (the daily quota is enforced separately). */
export const aiLimiter = rateLimit({
  ...base,
  ...store('ai'),
  windowMs: 60 * 1000,
  limit: share(Number(process.env.AI_RATE_LIMIT_PER_MIN) || 10),
  keyGenerator: userKey,
  handler: handler('You are sending messages too quickly. Please wait a moment.'),
});

/** CSV exports and personal data export: 30 / 15 min per user. */
export const exportLimiter = rateLimit({
  ...base,
  ...store('export'),
  windowMs: 15 * 60 * 1000,
  limit: share(30),
  keyGenerator: userKey,
  handler: handler('Too many export requests. Please try again later.'),
});

/** v5 §28.1 `POST /email/test`: 10 / hour per user (`EMAIL_TEST_RATE_LIMIT`). */
export const emailTestLimiter = rateLimit({
  ...base,
  ...store('emailtest'),
  windowMs: 60 * 60 * 1000,
  limit: share(Number(process.env.EMAIL_TEST_RATE_LIMIT) || 10),
  keyGenerator: userKey,
  handler: handler('Too many test emails. Please try again in an hour.'),
});
