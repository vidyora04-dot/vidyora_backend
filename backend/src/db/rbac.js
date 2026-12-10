// Canonical roles & permissions (from docs/ARCHITECTURE.md §3).
export const ROLES = [
  { key: 'super_admin', name: 'Super Admin', description: 'Full access to everything. Permissions cannot be edited.' },
  { key: 'admin', name: 'Admin', description: 'Runs day-to-day operations: users, courses, batches, enquiries.' },
  { key: 'teacher', name: 'Teacher', description: 'Teaches assigned batches: classes, materials, doubts.' },
  { key: 'student', name: 'Student', description: 'Learner enrolled in batches.' },
];

// [key, module, description, roles that get it by default (super_admin implicit)]
export const PERMISSIONS = [
  ['dashboard.admin', 'dashboard', 'View admin dashboard', ['admin']],
  ['dashboard.teacher', 'dashboard', 'View teacher dashboard', ['teacher']],
  ['dashboard.student', 'dashboard', 'View student dashboard', ['student']],
  ['users.read', 'users', 'View users', ['admin']],
  ['users.create', 'users', 'Create users', ['admin']],
  ['users.update', 'users', 'Edit users, suspend/activate', ['admin']],
  ['users.delete', 'users', 'Delete users', []],
  ['roles.read', 'roles', 'View roles & permissions', ['admin']],
  ['roles.manage', 'roles', 'Edit role permissions', []],
  ['courses.read', 'catalog', 'View courses & subjects', ['admin', 'teacher']],
  ['courses.manage', 'catalog', 'Create/edit/delete courses & subjects', ['admin']],
  ['batches.read', 'batches', 'View batches', ['admin', 'teacher']],
  ['batches.manage', 'batches', 'Create/edit/delete batches', ['admin']],
  ['enrollments.manage', 'batches', 'Enrol / remove students in batches', ['admin']],
  ['classes.read', 'classes', 'View live class schedule', ['admin', 'teacher']],
  ['classes.manage', 'classes', 'Schedule / edit live classes', ['admin', 'teacher']],
  ['materials.read', 'materials', 'View study materials', ['admin', 'teacher']],
  ['materials.manage', 'materials', 'Upload / delete study materials', ['admin', 'teacher']],
  ['doubts.answer', 'doubts', 'View and answer student doubts', ['admin', 'teacher']],
  ['doubts.ask', 'doubts', 'Ask doubts', ['student']],
  ['enquiries.read', 'enquiries', 'View website enquiries', ['admin']],
  ['enquiries.manage', 'enquiries', 'Update enquiry status', ['admin']],
  ['audit.read', 'audit', 'View audit logs', []],
  ['student.self', 'student', 'Student self-service area', ['student']],
  // v2
  ['tests.read', 'tests', 'View tests, questions and results', ['admin', 'teacher']],
  ['tests.manage', 'tests', 'Create / edit / publish tests', ['admin', 'teacher']],
  ['tests.take', 'tests', 'Take tests', ['student']],
  ['attendance.manage', 'attendance', 'View and mark class attendance', ['admin', 'teacher']],
  ['reports.read', 'reports', 'View reports & analytics', ['admin']],
  ['notifications.broadcast', 'notifications', 'Send announcements', ['admin', 'teacher']],
  ['settings.manage', 'settings', 'Edit site settings', []],
  // v3
  ['assignments.read', 'assignments', 'View assignments and submissions', ['admin', 'teacher']],
  ['assignments.manage', 'assignments', 'Create / publish / grade assignments', ['admin', 'teacher']],
  ['assignments.submit', 'assignments', 'Submit assignments', ['student']],
  ['ai.use', 'ai', 'Use the AI study assistant', ['admin', 'teacher', 'student']],
  ['ai.manage', 'ai', 'Configure the AI assistant and view usage', []],
  ['reports.export', 'reports', 'Export CSV reports', ['admin']],
  // v4 (§23–24)
  ['recordings.read', 'recordings', 'View class recordings (teachers: own scope)', ['admin', 'teacher']],
  ['recordings.manage', 'recordings', 'Upload / edit / delete recordings (teachers: own)', ['admin', 'teacher']],
  ['recordings.record', 'recordings', 'Record live classes in the browser', ['admin', 'teacher']],
  ['recordings.publish', 'recordings', 'Publish recordings to YouTube / the website', ['admin']],
  ['youtube.manage', 'youtube', 'Connect and manage the YouTube channel', []],
  // §39 course builder (teachers: courses where they teach a batch)
  ['curriculum.edit', 'catalog', 'Edit course curriculum (modules & lessons) of courses you teach', ['admin', 'teacher']],
];
