import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { aiLimiter } from '../../middleware/rateLimiters.js';
import { bool, id, idParam, nullable, opt, text } from '../../utils/schemas.js';
import * as c from './ai.controller.js';

const r = Router();
const params = validate(idParam, 'params');
const use = [authenticate, can('ai.use')];
const manage = [authenticate, can('ai.manage')];

const createSchema = z.object({ course_id: nullable(id), subject_id: nullable(id), title: opt(text(100)) });
const messageSchema = z.object({ content: z.string().trim().min(1, 'Required').max(4000, 'Messages can be at most 4000 characters') });
const escalateSchema = z.object({ message_id: opt(id) });
const usageQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).loose();
const settingsSchema = z.object({
  ai_enabled: opt(bool),
  ai_daily_limit_student: opt(z.coerce.number().int().min(0).max(1000)),
  ai_daily_limit_staff: opt(z.coerce.number().int().min(0).max(1000)),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), 'Nothing to update');

r.get('/ai/status', authenticate, c.status);
r.get('/ai/conversations', ...use, c.listConversations);
r.post('/ai/conversations', ...use, validate(createSchema), c.createConversation);
r.get('/ai/conversations/:id', ...use, params, c.getConversation);
r.delete('/ai/conversations/:id', ...use, params, c.deleteConversation);
r.post('/ai/conversations/:id/messages', ...use, aiLimiter, params, validate(messageSchema), c.sendMessage);
r.post('/ai/conversations/:id/escalate', ...use, can('doubts.ask'), params, validate(escalateSchema), c.escalate);
r.get('/ai/usage', ...manage, validate(usageQuery, 'query'), c.usage);
r.get('/ai/settings', ...manage, c.getSettings);
r.put('/ai/settings', ...manage, validate(settingsSchema), c.updateSettings);

export default r;
