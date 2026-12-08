import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate.js';
import { requireAnyPermission } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { exportLimiter } from '../../middleware/rateLimiters.js';
import { id, opt } from '../../utils/schemas.js';
import { sendCsv } from '../../utils/csv.js';
import { audit } from '../../utils/audit.js';
import * as service from './exports.service.js';

const r = Router();
const day = () => new Date().toISOString().slice(0, 10);

function handler(name, fn) {
  return (req, res) => {
    const out = fn(req.user, req.valid.query);
    audit(req, `export.${name}`, 'export', null, { query: req.valid.query, rows: out.rows.length });
    sendCsv(res, `vidyora-${name}-${day()}.csv`, out.header, out.rows);
  };
}

const q = (shape) => validate(z.object(shape).loose(), 'query');
const base = [authenticate, exportLimiter];

r.get('/exports/users.csv', ...base, requireAnyPermission('reports.export'),
  q({ role: opt(z.enum(['super_admin', 'admin', 'teacher', 'student'])) }), handler('users', service.users));
r.get('/exports/enquiries.csv', ...base, requireAnyPermission('reports.export'),
  q({ status: opt(z.enum(['new', 'contacted', 'converted', 'closed'])), type: opt(z.enum(['demo', 'contact', 'free_session'])) }),
  handler('enquiries', service.enquiries));
r.get('/exports/attendance.csv', ...base, requireAnyPermission('reports.export', 'attendance.manage'),
  q({ batch_id: opt(id) }), handler('attendance', service.attendance));
r.get('/exports/test-results.csv', ...base, requireAnyPermission('reports.export', 'tests.read'),
  q({ test_id: id }), handler('test-results', service.testResults));
r.get('/exports/assignment-grades.csv', ...base, requireAnyPermission('reports.export', 'assignments.read'),
  q({ assignment_id: id }), handler('assignment-grades', service.assignmentGrades));

export default r;
