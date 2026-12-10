import { z } from 'zod';
import { opt, bool } from '../../utils/schemas.js';

const token = (label, min = 6) => z.string().trim().min(min, `Paste the ${label}`).max(500).regex(/^[\x21-\x7e]+$/, `${label} has unexpected characters`);
const ident = (label) => z.string().trim().min(3, `Enter the ${label}`).max(200).regex(/^[A-Za-z0-9._@-]+$/, `${label} has unexpected characters`);
const guid = (label) => z.string().trim().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$|^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/, `Enter the ${label} (a GUID like 1b2c…-… or a domain)`);
const user = (label) => z.string().trim().min(3).max(254).regex(/^[0-9a-fA-F-]{36}$|^[^\s@]+@[^\s@]+\.[^\s@]+$/, `Enter the ${label}: an email / UPN or an Object ID`);

export const providerParam = z.object({ provider: z.enum(['zoom', 'google_meet', 'teams'], { message: 'Unknown integration' }) });

export const configSchemas = {
  zoom: z.object({
    account_id: ident('Account ID'),
    client_id: ident('Client ID'),
    client_secret: opt(token('Client secret', 10)),
    host_user: z.string().trim().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$|^me$/, 'Enter the email of the Zoom user who hosts the meetings'),
    webhook_secret: z.preprocess((v) => (v === '' ? undefined : v), token('Secret Token', 10).nullable().optional()),
  }).strict(),
  google_meet: z.object({
    client_id: z.string().trim().min(10, 'Paste the OAuth client ID').max(200).regex(/^[A-Za-z0-9._-]+$/, 'Client ID has unexpected characters'),
    client_secret: opt(token('Client secret', 10)),
  }).strict(),
  teams: z.object({
    tenant_id: guid('Directory (tenant) ID'),
    client_id: z.string().trim().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, 'Enter the Application (client) ID (a GUID)'),
    client_secret: opt(token('Client secret value', 10)),
    organizer: user('organiser'),
  }).strict(),
};

export const settingsSchema = z.object({
  auto_import_recordings: opt(bool),
  auto_youtube_privacy: opt(z.enum(['off', 'private', 'unlisted'])),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');

export const callbackQuery = z.object({
  code: opt(z.string().max(2000)),
  state: opt(z.string().max(200)),
  error: opt(z.string().max(200)),
}).loose();

export const connectQuery = z.object({ format: opt(z.enum(['json', 'redirect'])) }).loose();
