// v3 (ARCHITECTURE §16–18, §25) routes. Mounted in routes.js before the v1/v2 modules so that literal paths
// such as /classes/calendar.ics win over parameterised ones (/classes/:id).
import calendarRoutes from './modules/calendar/calendar.routes.js';
import profilesRoutes from './modules/profiles/profiles.routes.js';
import assignmentsRoutes from './modules/assignments/assignments.routes.js';
import exportsRoutes from './modules/exports/exports.routes.js';
import aiRoutes from './modules/ai/ai.routes.js';

export const v3Routes = [calendarRoutes, profilesRoutes, assignmentsRoutes, exportsRoutes, aiRoutes];
