import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BACKEND_ROOT = path.resolve(__dirname, '..', '..');
export const PROJECT_ROOT = path.resolve(BACKEND_ROOT, '..');

dotenv.config({ path: path.join(BACKEND_ROOT, '.env'), quiet: true });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(5000),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('8h'),
  DB_PATH: z.string().optional(),
  UPLOADS_DIR: z.string().optional(),
  // Frontend folders: default <project>/website and <project>/portal, else a sibling vidyora_frontend checkout.
  WEBSITE_DIR: z.string().optional(),
  PORTAL_DIR: z.string().optional(),
  // v3 / §25
  TRUST_PROXY: z.string().default('loopback'),
  ALLOWED_ORIGINS: z.string().default(''),
  DEV_RESET_LINKS: z.string().default('0'),
  DEV_ERRORS: z.string().default('0'),
  ANTHROPIC_API_KEY: z.string().default(''),
  ANTHROPIC_BASE_URL: z.string().default(''),
  AI_MODEL: z.string().default('claude-opus-5-5'),
  AI_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('low'),
  AI_MAX_TOKENS: z.coerce.number().int().min(256).max(64000).default(4000),
  AI_FALLBACKS: z.enum(['default', 'off']).default('default'),
});

/** Placeholder values shipped in .env.example (or obviously default) — never accepted. */
const isPlaceholderSecret = (s) => /change-me|changeme|your-secret|^secret$/i.test(s);

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  console.error('Copy backend/.env.example to backend/.env and fill it in.');
  process.exit(1);
}

const e = parsed.data;

if (isPlaceholderSecret(e.JWT_SECRET)) {
  console.error('JWT_SECRET is still the placeholder from .env.example. Generate one: openssl rand -hex 48');
  console.error('(scripts/start.sh creates backend/.env with a random secret automatically.)');
  process.exit(1);
}
if (e.NODE_ENV === 'production' && new Set(e.JWT_SECRET).size < 10) {
  console.error('JWT_SECRET is too weak for production. Generate one: openssl rand -hex 48');
  process.exit(1);
}

/** TRUST_PROXY: 'false' | 'true' | hop count | comma list of subnets/names (default 'loopback'). */
function trustProxy(v) {
  const t = String(v).trim();
  if (t === 'false' || t === '0' || t === '') return false;
  if (t === 'true') return true;
  if (/^\d+$/.test(t)) return Number(t);
  return t.split(',').map((x) => x.trim()).filter(Boolean);
}
/** Explicit env path, else <project>/<name>, else ../vidyora_frontend/<name> (two-repo layout). */
function frontendDir(override, name) {
  if (override) return path.resolve(BACKEND_ROOT, override);
  const local = path.join(PROJECT_ROOT, name);
  const sibling = path.resolve(PROJECT_ROOT, '..', 'vidyora_frontend', name);
  return !fs.existsSync(local) && fs.existsSync(sibling) ? sibling : local;
}

const on = (v) => v === '1' || v === 'true';

export const config = Object.freeze({
  env: e.NODE_ENV,
  isProd: e.NODE_ENV === 'production',
  isDev: e.NODE_ENV === 'development',
  port: e.PORT,
  jwt: { secret: e.JWT_SECRET, expiresIn: e.JWT_EXPIRES_IN },
  cookieName: 'vid_token',
  dbPath: e.DB_PATH ? path.resolve(BACKEND_ROOT, e.DB_PATH) : path.join(BACKEND_ROOT, 'data', 'vidyora.db'),
  uploadsDir: e.UPLOADS_DIR ? path.resolve(BACKEND_ROOT, e.UPLOADS_DIR) : path.join(BACKEND_ROOT, 'uploads'),
  trustProxy: trustProxy(e.TRUST_PROXY),
  allowedOrigins: e.ALLOWED_ORIGINS.split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean),
  // Password-reset links in the API response: opt-in, never in production, loopback requests only.
  devResetLinks: e.NODE_ENV !== 'production' && on(e.DEV_RESET_LINKS),
  // Raw 500 messages in responses: development + explicit opt-in only.
  devErrors: e.NODE_ENV === 'development' && on(e.DEV_ERRORS),
  ai: {
    apiKey: e.ANTHROPIC_API_KEY,
    baseURL: e.ANTHROPIC_BASE_URL || undefined,
    model: e.AI_MODEL,
    effort: e.AI_EFFORT,
    maxTokens: e.AI_MAX_TOKENS,
    fallbacks: e.AI_FALLBACKS,
  },
  paths: {
    website: frontendDir(e.WEBSITE_DIR, 'website'),
    portal: frontendDir(e.PORTAL_DIR, 'portal'),
  },
});
