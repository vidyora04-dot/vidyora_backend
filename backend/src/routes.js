import { Router } from 'express';
import { apiNotFound } from './middleware/notFound.js';
import authRoutes from './modules/auth/auth.routes.js';
import usersRoutes from './modules/users/users.routes.js';
import rolesRoutes from './modules/roles/roles.routes.js';
import catalogRoutes from './modules/catalog/catalog.routes.js';
import batchesRoutes from './modules/batches/batches.routes.js';
import classesRoutes from './modules/classes/classes.routes.js';
import materialsRoutes from './modules/materials/materials.routes.js';
import doubtsRoutes from './modules/doubts/doubts.routes.js';
import enquiriesRoutes from './modules/enquiries/enquiries.routes.js';
import dashboardRoutes from './modules/dashboard/dashboard.routes.js';
import studentRoutes from './modules/student/student.routes.js';
import auditRoutes from './modules/audit/audit.routes.js';
import attendanceRoutes from './modules/attendance/attendance.routes.js';
import testsRoutes from './modules/tests/tests.routes.js';
import notificationsRoutes from './modules/notifications/notifications.routes.js';
import reportsRoutes from './modules/reports/reports.routes.js';
import settingsRoutes from './modules/settings/settings.routes.js';
import liveRoutes from './modules/live/live.routes.js'; // v4 §22 (WebSocket attached in src/realtime.js)
import recordingsRoutes from './modules/recordings/recordings.routes.js'; // v4 §23
import youtubeRoutes from './modules/youtube/youtube.routes.js'; // v4 §24
import emailRoutes from './modules/email/email.routes.js'; // v5 §28.1
import integrationsRoutes from './modules/integrations/integrations.routes.js'; // §38 Zoom / Google Meet / Teams
import securityRoutes from './modules/security/security.routes.js'; // §35 2FA + sessions
import { v3Routes } from './routes-v3.js'; // v3 §16–18
import curriculumRoutes from './modules/curriculum/curriculum.routes.js'; // §39 course builder & curriculum
import { healthHandler, readyHandler } from './health.js';
import { openapiHandler } from './openapi.js';
import { metricsHandler } from './metrics.js';

const api = Router();

// Contract: GET /health → { "status": "ok" } (also wrapped-compatible: success flag added).
api.get('/health', healthHandler); // v3: adds db + version, 503 when the database is unreachable
api.get('/health/ready', readyHandler); // §34 readiness: DB writable, schema current, uploads writable; 503 while draining
api.get('/metrics', metricsHandler); // §34.6 Prometheus text; loopback (un-proxied) or Bearer METRICS_TOKEN only, else 404
api.get('/openapi.yaml', openapiHandler); // §34 docs/openapi.yaml — only outside production or with DOCS_PUBLIC=1

for (const r of v3Routes) api.use(r); // before v1/v2 so /classes/calendar.ics wins over /classes/:id

api.use(curriculumRoutes); // §39 (literal sub-paths of /courses/:id, /batches/:id, /exports/…)
api.use(securityRoutes); // §35 (before users/settings: /users/:id/sessions, /settings/security)
for (const r of [authRoutes, usersRoutes, rolesRoutes, catalogRoutes, batchesRoutes, classesRoutes, materialsRoutes,
  doubtsRoutes, enquiriesRoutes, dashboardRoutes, studentRoutes, auditRoutes,
  attendanceRoutes, testsRoutes, notificationsRoutes, reportsRoutes, settingsRoutes]) {
  api.use(r);
}
for (const r of [liveRoutes, recordingsRoutes, youtubeRoutes]) api.use(r); // v4
api.use(emailRoutes); // v5
api.use(integrationsRoutes); // §38 meeting integrations (+ public signature-verified Zoom webhook)

api.use(apiNotFound);

export default api;
