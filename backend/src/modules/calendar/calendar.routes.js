import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { selfOrigin } from '../../middleware/security.js';
import * as service from './calendar.service.js';

const r = Router();

function sendIcs(res, body) {
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="vidyora-classes.ics"');
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(body);
}

// Registered before /classes/:id routes so "calendar.ics" is never taken for an id.
r.get('/student/calendar.ics', authenticate, can('student.self'), (req, res) => sendIcs(res, service.studentIcs(req.user.id, selfOrigin(req))));
r.get('/classes/calendar.ics', authenticate, can('classes.read'), (req, res) => sendIcs(res, service.staffIcs(req.user, selfOrigin(req))));

export default r;
