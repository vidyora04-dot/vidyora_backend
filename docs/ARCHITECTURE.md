# VIDYORA — Architecture & Shared Contract

This file is the single source of truth that the backend, website and portal follow.
Changing anything here means changing it in every part that uses it.

## 1. Folder layout (strict separation — no mixing)

```
vidyora/
├── backend/      Node.js + Express REST API, SQLite DB, auth, RBAC. Serves the two frontends as static files.
├── website/      Public marketing website (static, SEO-friendly HTML/CSS/JS). No login logic inside.
├── portal/       Logged-in application: login/register + admin, teacher, student areas (vanilla JS ES modules).
├── docs/         Architecture, API contract, decisions.
└── scripts/      Developer scripts (start, reset DB).
```

Rules
- `website/` never calls protected APIs. It only uses public APIs (`/api/v1/public/*`, `/api/v1/auth/register`).
- `portal/` talks to the backend only through `portal/assets/js/core/api.js`.
- `backend/` has no HTML. It only mounts the two folders as static roots.
- Each frontend has its own CSS/JS. Nothing is imported across `website/` ↔ `portal/`.

## 2. Runtime

- Node.js 22 LTS at `~/.local/node/bin` (not on the global PATH; scripts prepend it).
- Built-in `node:sqlite` (`DatabaseSync`), DB file `backend/data/vidyora.db`. No native npm modules.
- One server, port **5000** (env `PORT`):
  - `http://localhost:5000/`          → `website/`
  - `http://localhost:5000/portal/`   → `portal/`
  - `http://localhost:5000/api/v1/*`  → REST API
  - `http://localhost:5000/api/v1/health` → `{ "status": "ok" }`

## 3. Roles & permissions (RBAC)

Roles (system roles, `key`): `super_admin`, `admin`, `teacher`, `student`.

Permissions (`key` — module):

| key | module | super_admin | admin | teacher | student |
|---|---|---|---|---|---|
| dashboard.admin | dashboard | ✓ | ✓ | | |
| dashboard.teacher | dashboard | | | ✓ | |
| dashboard.student | dashboard | | | | ✓ |
| users.read | users | ✓ | ✓ | | |
| users.create | users | ✓ | ✓ | | |
| users.update | users | ✓ | ✓ | | |
| users.delete | users | ✓ | | | |
| roles.read | roles | ✓ | ✓ | | |
| roles.manage | roles | ✓ | | | |
| courses.read | catalog | ✓ | ✓ | ✓ | |
| courses.manage | catalog | ✓ | ✓ | | |
| batches.read | batches | ✓ | ✓ | ✓ | |
| batches.manage | batches | ✓ | ✓ | | |
| enrollments.manage | batches | ✓ | ✓ | | |
| classes.read | classes | ✓ | ✓ | ✓ | |
| classes.manage | classes | ✓ | ✓ | ✓ | |
| materials.read | materials | ✓ | ✓ | ✓ | |
| materials.manage | materials | ✓ | ✓ | ✓ | |
| doubts.answer | doubts | ✓ | ✓ | ✓ | |
| doubts.ask | doubts | | | | ✓ |
| enquiries.read | enquiries | ✓ | ✓ | | |
| enquiries.manage | enquiries | ✓ | ✓ | | |
| audit.read | audit | ✓ | | | |
| student.self | student | | | | ✓ |

- `super_admin` always has every permission (enforced in code, not just in the table), and its permission set cannot be edited.
- Permissions of other roles are editable from the admin "Roles & Permissions" screen (`roles.manage`).
- A user with `status = 'suspended'` cannot log in, and existing sessions are rejected.
- Teachers only see/manage batches, classes, materials and doubts for batches where `batches.teacher_id = them` (row-level check in services).
- Students only see data for batches they are actively enrolled in.

## 4. Auth

- Password hashing: `bcryptjs`, cost 10. Min password length 8.
- JWT (HS256, secret from env `JWT_SECRET`), expiry 8h, payload `{ sub: userId, role: roleKey }`.
- Sent as **httpOnly cookie** `vid_token` (`SameSite=Lax`, `Secure` in production). No token in localStorage.
- Permissions are re-loaded from DB on every request (so changes apply immediately).
- Login rate-limited: 10 attempts / 15 min per IP.
- Public registration always creates a `student` (role cannot be chosen by the client).

## 5. API conventions

- Base: `/api/v1`. JSON in, JSON out.
- Success: `{ "success": true, "data": ..., "meta"?: { page, limit, total } }`
- Error:   `{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "...", "details"?: [...] } }`
- Error codes → HTTP: `VALIDATION_ERROR` 400, `UNAUTHENTICATED` 401, `FORBIDDEN` 403, `NOT_FOUND` 404, `CONFLICT` 409, `BATCH_FULL` 409, `RATE_LIMITED` 429, `INTERNAL_ERROR` 500.
- List endpoints accept `?page=1&limit=20&search=` (limit max 100).
- Dates: ISO 8601 strings (UTC). IDs: integers.
- Field names: snake_case in JSON.

## 6. Endpoints

Legend: 🌐 public · 🔐 logged in · `perm` required permission.

### Health / public
- 🌐 `GET  /health`
- 🌐 `GET  /public/categories` → `[{id, slug, name, description}]`
- 🌐 `GET  /public/courses?category=school|competitive|nursing` → `[{id, slug, title, short_description, level, category_slug, category_name, fee}]`
- 🌐 `GET  /public/courses/:slug` → course + `subjects:[{id,name}]`
- 🌐 `POST /public/enquiries` body `{name, phone, email?, course_interest?, message?, type: 'demo'|'contact'}`

### Auth
- 🌐 `POST /auth/register` `{name, email, phone, password, class_level?, city?}` → user (logs in, sets cookie)
- 🌐 `POST /auth/login` `{email, password}` → `{user}` + cookie
- 🔐 `POST /auth/logout`
- 🔐 `GET  /auth/me` → `{id, name, email, phone, role, role_name, status, permissions:[keys], profile?}`
- 🔐 `PATCH /auth/me` `{name?, phone?, city?, class_level?, guardian_name?, guardian_phone?}`
- 🔐 `POST /auth/change-password` `{current_password, new_password}`

### Users (admin)
- `users.read`   `GET    /users?role=student|teacher|admin|super_admin&status=&search=`
- `users.read`   `GET    /users/:id`
- `users.create` `POST   /users` `{name, email, phone, password, role}` (only super_admin may create admin/super_admin)
- `users.update` `PATCH  /users/:id` `{name?, phone?, role?, status?: 'active'|'suspended'}` (cannot change own role/status; only super_admin may touch admins)
- `users.delete` `DELETE /users/:id` (cannot delete self)

### Roles & permissions
- `roles.read`   `GET /roles` → `[{id, key, name, description, is_system, user_count, permissions:[keys]}]`
- `roles.read`   `GET /permissions` → `[{key, module, description}]`
- `roles.manage` `PUT /roles/:id/permissions` `{permissions:[keys]}` (refused for super_admin)

### Catalog
- `courses.read`   `GET /categories`, `GET /courses`, `GET /courses/:id` (with subjects)
- `courses.manage` `POST /courses` `{category_id, title, slug?, short_description, description, level, fee, is_active}`
- `courses.manage` `PATCH /courses/:id`, `DELETE /courses/:id`
- `courses.manage` `POST /courses/:id/subjects` `{name}`, `DELETE /subjects/:id`

### Batches & enrolments
- `batches.read`   `GET /batches` (teacher: only own) → includes `course_title, teacher_name, enrolled_count, max_students`
- `batches.read`   `GET /batches/:id` → batch + `students:[{id,name,email,enrollment_id,status}]`
- `batches.manage` `POST /batches` `{course_id, name, teacher_id?, max_students (1..6, default 6), start_date, schedule_note, status:'planned'|'active'|'completed'}`
- `batches.manage` `PATCH /batches/:id`, `DELETE /batches/:id`
- `enrollments.manage` `POST /batches/:id/enrollments` `{student_id}` → 409 `BATCH_FULL` if active enrolments ≥ max_students
- `enrollments.manage` `DELETE /enrollments/:id`

### Live classes (schedule)
- `classes.read`   `GET /classes?from=&to=&batch_id=` (teacher: own batches)
- `classes.manage` `POST /classes` `{batch_id, subject_id?, title, starts_at, duration_min, meeting_url?, is_free}`
- `classes.manage` `PATCH /classes/:id` (incl. `status:'scheduled'|'live'|'completed'|'cancelled'`, `recording_url?`), `DELETE /classes/:id`

### Materials
- `materials.read`   `GET /materials?course_id=&subject_id=&type=`
- `materials.manage` `POST /materials` `{course_id, subject_id?, title, type:'pdf'|'ppt'|'worksheet'|'assignment'|'recording'|'link', url, description?}`
- `materials.manage` `DELETE /materials/:id`

### Doubts
- `doubts.answer` `GET /doubts?status=open|answered` (teacher: own batches' courses)
- `doubts.answer` `POST /doubts/:id/answer` `{answer}`

### Enquiries (website leads)
- `enquiries.read`   `GET /enquiries?status=new|contacted|converted|closed&type=`
- `enquiries.manage` `PATCH /enquiries/:id` `{status, notes?}`

### Dashboards
- `dashboard.admin`   `GET /dashboard/admin` → `{counts:{students,teachers,courses,batches,upcoming_classes,open_doubts,new_enquiries}, recent_enquiries:[], upcoming_classes:[]}`
- `dashboard.teacher` `GET /dashboard/teacher` → `{batches:[], upcoming_classes:[], open_doubts:number}`

### Student self-service (`student.self`)
- `GET  /student/dashboard` → `{enrollments_count, upcoming_classes:[], open_doubts, recent_materials:[]}`
- `GET  /student/courses` → enrolled batches with course + teacher
- `GET  /student/classes?scope=upcoming|past`
- `GET  /student/materials?course_id=&subject_id=&type=&search=`
- `GET  /student/doubts`
- `POST /student/doubts` `{course_id, subject_id?, question}` (`doubts.ask`; course must be one they are enrolled in)

### Audit
- `audit.read` `GET /audit-logs` → `[{id, user_name, action, entity, entity_id, meta, ip, created_at}]`
  Logged actions: login, logout, register, user.create/update/delete, role.permissions.update, course.*, batch.*, enrollment.*, class.*, material.*, doubt.answer, enquiry.update.

## 7. Database (SQLite) — tables

`roles(id, key UNIQUE, name, description, is_system)`
`permissions(id, key UNIQUE, module, description)`
`role_permissions(role_id, permission_id, PK(role_id, permission_id))`
`users(id, name, email UNIQUE COLLATE NOCASE, phone, password_hash, role_id, status DEFAULT 'active', last_login_at, created_at, updated_at)`
`student_profiles(user_id PK, class_level, city, guardian_name, guardian_phone)`
`categories(id, slug UNIQUE, name, description, sort_order)`
`courses(id, category_id, slug UNIQUE, title, short_description, description, level, fee INTEGER (INR), is_active, created_at)`
`subjects(id, course_id, name)`
`batches(id, course_id, name, teacher_id NULL, max_students DEFAULT 6 CHECK 1..6, start_date, schedule_note, status, created_at)`
`enrollments(id, batch_id, student_id, status 'active'|'removed', enrolled_at, UNIQUE(batch_id, student_id))`
`live_classes(id, batch_id, subject_id NULL, title, starts_at, duration_min, meeting_url, recording_url, is_free, status, created_by, created_at)`
`materials(id, course_id, subject_id NULL, title, type, url, description, created_by, created_at)`
`doubts(id, student_id, course_id, subject_id NULL, question, answer, status 'open'|'answered', answered_by, created_at, answered_at)`
`enquiries(id, name, phone, email, course_interest, message, type, status DEFAULT 'new', notes, created_at)`
`audit_logs(id, user_id NULL, action, entity, entity_id, meta JSON, ip, created_at)`

Foreign keys ON. Migrations are idempotent SQL (`CREATE TABLE IF NOT EXISTS`).

### Seed data (dev only, `npm run seed`)
- Categories: `school` (School Education), `competitive` (Competitive Exams), `nursing` (Nursing Education).
- Courses: Class 6–8 Foundation, Class 9–10 Board Prep, Class 11–12 Medical (PCB), Class 11–12 Non-Medical (PCM), Class 11–12 Commerce, Class 11–12 Arts/Humanities, NEET Complete, JEE Main & Advanced, B.Sc. Nursing, GNM, ANM — each with realistic subjects.
- Demo accounts (password `Vidyora@123` for all):
  - `superadmin@vidyora.local` — super_admin
  - `admin@vidyora.local` — admin
  - `teacher@vidyora.local` — teacher (assigned to 2 batches)
  - `student@vidyora.local` — student (enrolled in 2 batches)
- A few batches, upcoming classes, materials, doubts and enquiries so every screen has data.

## 8. Portal routes (pages)

```
/portal/                 → redirects by role (or to login)
/portal/login.html
/portal/register.html
/portal/admin/index.html        dashboard
/portal/admin/users.html        students / teachers / admins (tabs)
/portal/admin/courses.html      courses + subjects
/portal/admin/batches.html      batches + enrolments (max 6)
/portal/admin/classes.html      class schedule
/portal/admin/materials.html
/portal/admin/enquiries.html
/portal/admin/roles.html        roles & permissions matrix (access control)
/portal/admin/audit.html
/portal/teacher/index.html      dashboard
/portal/teacher/batches.html
/portal/teacher/classes.html
/portal/teacher/materials.html
/portal/teacher/doubts.html
/portal/student/index.html      dashboard
/portal/student/courses.html
/portal/student/timetable.html
/portal/student/materials.html
/portal/student/doubts.html
/portal/profile.html            shared profile + change password
/portal/403.html
```
Every portal page calls `GET /auth/me` first; unauthenticated → login (with `?next=`), missing permission → 403 page.
The sidebar menu is built from the user's permissions (hide what they cannot open).
Backend checks are the real security; the frontend checks are only for UX.

## 9. Brand & design tokens

- Name: **VIDYORA** — tagline **Learn. Grow. Achieve.**
- Colours: navy `#17344A` (primary/dark), teal `#1A8C86` (accent), teal-light `#E6F2F1`, ink `#1F2933`, muted `#5B6B7A`, border `#E3E8EE`, background `#F7F9FB`, white, success `#1E8E5A`, warning `#C98A12`, danger `#C0392B`.
- Font: system stack `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif` (no external font CDNs — works offline).
- Radius 10px, focus ring visible, WCAG AA contrast, mobile-first, responsive.
- No external CDNs or trackers anywhere (works fully offline on localhost).

---

# v2 — Enhancements (binding for all parts)

Goal: cover the blueprint's MVP fully — attendance, tests with auto-scoring, notifications, real file uploads,
password reset, progress & reports, free sessions, editable site settings, working video links.
Everything in v1 stays valid. New tables/permissions are added by idempotent migrations that also work on an
existing database (insert missing permissions and grant their defaults only when the permission is newly inserted).

## 10. New permissions

| key | module | super_admin | admin | teacher | student |
|---|---|---|---|---|---|
| tests.read | tests | ✓ | ✓ | ✓ | |
| tests.manage | tests | ✓ | ✓ | ✓ | |
| tests.take | tests | | | | ✓ |
| attendance.manage | attendance | ✓ | ✓ | ✓ | |
| reports.read | reports | ✓ | ✓ | | |
| notifications.broadcast | notifications | ✓ | ✓ | ✓ | |
| settings.manage | settings | ✓ | | | |

Teacher scope rules from v1 apply (own batches / courses of own batches). Teacher broadcast only to own batches.

## 11. New / changed tables

```
class_attendance(id, class_id, student_id, status 'present'|'late'|'absent', joined_at NULL, marked_by NULL,
                 updated_at, UNIQUE(class_id, student_id))
tests(id, course_id, batch_id NULL, subject_id NULL, title, type 'chapter'|'weekly'|'monthly'|'mock'|'practice',
      instructions, duration_min, negative_marks REAL DEFAULT 0, available_from NULL, available_until NULL,
      status 'draft'|'published'|'closed', show_answers INTEGER DEFAULT 1, created_by, created_at, updated_at)
test_questions(id, test_id, question, options JSON (2..6 strings), correct_index, marks REAL DEFAULT 4,
               explanation NULL, sort_order)
test_attempts(id, test_id, student_id, status 'in_progress'|'submitted', started_at, submitted_at NULL,
              answers JSON, score REAL, max_score REAL, correct INT, wrong INT, unanswered INT,
              UNIQUE(test_id, student_id))
notifications(id, user_id, type, title, body, link NULL, is_read INTEGER DEFAULT 0, created_at)
password_resets(id, user_id, token_hash, expires_at, used_at NULL, created_at)
settings(key PRIMARY KEY, value)   -- site settings
materials  + file_path NULL, file_name NULL, file_size NULL, mime_type NULL, is_downloadable INTEGER DEFAULT 1
            (url becomes optional when a file is uploaded)
enquiries.type also allows 'free_session'
```

## 12. New endpoints (all under /api/v1, same envelope & error codes)

### Auth
- 🌐 `POST /auth/forgot-password` `{email}` → always 200 `{sent:true}` (no account enumeration). Creates a 30-min
  single-use token (stored hashed). No email service yet: when NODE_ENV≠production the response also contains
  `dev_reset_url` (`/portal/reset-password.html?token=...`) and it is logged to the server console.
- 🌐 `POST /auth/reset-password` `{token, new_password}` → 200; invalid/expired/used → 400 `VALIDATION_ERROR`.
- `users.update` `POST /users/:id/reset-password` `{new_password}` (same admin-vs-super_admin rules as PATCH).

### Live classes & attendance
- Creating a class without `meeting_url` auto-generates a Jitsi Meet room
  `https://meet.jit.si/Vidyora-<random 16 url-safe chars>` (free, works in browser, supports screen share + chat).
- `classes.manage` `POST /classes/:id/start` → status `live`; `POST /classes/:id/end` → status `completed`.
- `attendance.manage` `GET /classes/:id/attendance` → `{class, records:[{student_id, name, email, status|null, joined_at}]}`
  (all active students of the batch).
- `attendance.manage` `PUT /classes/:id/attendance` `{records:[{student_id, status}]}` (only batch students).
- `student.self` `POST /student/classes/:id/join` → allowed from 15 min before start until end (or while `live`);
  records `joined_at` + status `present` (or `late` if > 10 min after start) unless a teacher already marked it;
  returns `{meeting_url}`. Outside window → 409 `CONFLICT` with a clear message.
- `student.self` `GET /student/attendance` → `{summary:{total, present, late, absent, percentage}, records:[...]}`
  (total = completed classes of their batches; unmarked completed classes count as absent).

### Tests (MCQ, auto-scored)
- `tests.read` `GET /tests?course_id=&batch_id=&status=&search=` → includes `question_count, total_marks, attempt_count`.
- `tests.read` `GET /tests/:id` → test + `questions` (with correct_index & explanation).
- `tests.manage` `POST /tests`, `PATCH /tests/:id`, `DELETE /tests/:id`
- `tests.manage` `POST /tests/:id/questions` `{question, options[], correct_index, marks?, explanation?}`,
  `PATCH /questions/:id`, `DELETE /questions/:id` — editing questions only while `draft`.
- `tests.manage` `POST /tests/:id/publish` (needs ≥1 question) · `POST /tests/:id/close`
- `tests.read` `GET /tests/:id/results` → `{stats:{attempts, average, highest, lowest}, attempts:[{student_id, name, score, max_score, percentage, submitted_at}]}`
- `tests.take` `GET /student/tests` → `[{id, title, type, course_title, subject_name, duration_min, question_count,
  total_marks, available_from, available_until, state:'upcoming'|'available'|'in_progress'|'submitted'|'missed', attempt?}]`
  (published/closed tests of courses they're enrolled in; batch-specific tests only for that batch).
- `tests.take` `POST /student/tests/:id/start` → creates/resumes attempt; returns `{attempt_id, started_at,
  ends_at, questions:[{id, question, options, marks}], answers}` — NEVER correct answers. One attempt per test.
- `tests.take` `PUT /student/tests/:id/answers` `{answers:{"<question_id>": optionIndex|null}}` → autosave.
- `tests.take` `POST /student/tests/:id/submit` `{answers}` → scores (correct +marks, wrong −negative_marks,
  unanswered 0), returns result. Submits after ends_at + 60 s grace still score only answers saved before ends_at+grace.
- `tests.take` `GET /student/tests/:id/result` → score, percentage, counts, and per-question
  `{question, options, your_answer, correct_index, explanation}` when `show_answers` (else without correct/explanation).

### Notifications (in-app)
- 🔐 `GET /notifications?unread=1&page=&limit=` → items + `meta.unread_count`
- 🔐 `POST /notifications/:id/read` · `POST /notifications/read-all`
- `notifications.broadcast` `POST /notifications/broadcast` `{title, body, link?, audience:'all_students'|'all_teachers'|'everyone'|'batch', batch_id?}`
- Auto-created on: class scheduled / started / cancelled (batch students), material added (enrolled students of course),
  doubt answered (student), new doubt (batch teacher), test published (eligible students), enrollment added (student),
  new enquiry (admins + super_admins).

### Materials — file upload
- `materials.manage` `POST /materials/upload` multipart (`multer`, pure JS): field `file` + `course_id, subject_id?, title, description?, is_downloadable?`.
  Max 25 MB. Allowed: pdf, ppt, pptx, doc, docx, xls, xlsx, txt, png, jpg, jpeg, webp, mp4. Type inferred
  (pdf→pdf, ppt/pptx→ppt, mp4→recording, others→worksheet unless `type` given). Stored in `backend/uploads/materials/<uuid>.<ext>`
  (git-ignored, NOT a public static folder). Validate extension AND mime.
- 🔐 `GET /materials/:id/file` → streams the file (inline for pdf/images/video, attachment otherwise) if the user
  has `materials.read` (teacher: own scope) or is a student enrolled in the course. `?download=1` forces attachment
  (refused 403 when `is_downloadable=0` for students). Material JSON gains `has_file, file_name, file_size, mime_type, file_url`.
- Deleting a material deletes its file.

### Progress & reports
- `student.self` `GET /student/progress` → `{attendance:{...summary}, tests:{attempted, average_percentage,
  by_subject:[{subject, attempts, average_percentage}]}, classes_completed, recent_results:[...]}`
- `batches.read` `GET /batches/:id/progress` → `[{student_id, name, attendance_percentage, tests_attempted, average_percentage}]`
- `users.read` `GET /users/:id/progress` → same shape as student progress (students only).
- `reports.read` `GET /reports/overview?days=30` → `{registrations_by_day:[{date,count}], enquiries_by_status:{},
  enquiries_by_type:{}, enrollments_by_course:[{course, count}], classes_by_status:{}, attendance_rate,
  average_test_percentage, totals:{...}}`

### Enquiries
- `enquiries.manage` + `users.create` `POST /enquiries/:id/convert` `{email, password?}` → creates a student
  (temp password generated when omitted and returned once), marks enquiry `converted`, returns `{user, temp_password?}`.

### Settings (site content editable from admin)
- 🌐 `GET /public/settings` → `{org_name, tagline, contact_phone, contact_email, contact_address, whatsapp,
  youtube_url, instagram_url, support_hours}` (empty strings when unset)
- `settings.manage` `GET /settings` · `PUT /settings` `{...same keys}`

### Public free sessions
- 🌐 `GET /public/free-sessions` → upcoming `is_free` classes `[{id, title, starts_at, duration_min, course_title,
  category_slug, subject_name}]` (no meeting links, no student data).
- `POST /public/enquiries` accepts `type:'free_session'` and optional `class_id`.

## 13. New portal pages

```
/portal/forgot-password.html, /portal/reset-password.html
/portal/notifications.html                (all roles; bell with unread badge in topbar on every page)
/portal/admin/tests.html                  list + create; editor at /portal/admin/test-edit.html?id=
/portal/admin/reports.html                charts (inline SVG, no libraries)
/portal/admin/announcements.html          broadcast notifications
/portal/admin/settings.html               site settings (settings.manage)
/portal/teacher/tests.html, /portal/teacher/test-edit.html?id=, /portal/teacher/announcements.html
/portal/student/tests.html, /portal/student/test.html?id= (exam UI), /portal/student/result.html?id=
/portal/student/progress.html, /portal/student/attendance.html
```
Plus: attendance modal + Start/End buttons on classes pages; file upload on materials pages; enquiry "Convert to
student"; batch "Progress" tab; admin user detail shows progress for students; "Reset password" action on users.

## 14. Testing

- `backend/test/` — `npm test` (node:test + fetch) boots the app on a random port with a temp DB (`DB_PATH`) and
  covers every endpoint group, RBAC denials and scope rules. Never touches `backend/data/vidyora.db`.
- `qa/` — separate package: browser end-to-end tests (`puppeteer-core` driving the installed Google Chrome),
  run against an isolated server (port 5055, temp DB). `npm run e2e` from `qa/`.

## 15. v2 backend implementation notes (clarifications — binding)

Details the backend settled where §10–14 were silent. Frontends may rely on them.

- **Materials upload**: the v1 `materials.url` column stays NOT NULL; for uploaded files it is set to the
  protected `file_url` (`/api/v1/materials/:id/file`). `file_path` is never returned. Only pdf, png, jpg/jpeg, webp, mp4 and txt are served
  `inline`; everything else (Office files) is always an `attachment`. Content is also
  checked by magic bytes (a renamed file is rejected with 400). Storage dir overridable with env `UPLOADS_DIR`.
  `POST /materials` (JSON link) also accepts `is_downloadable`.
- **Forgot password**: `dev_reset_url` is only present when the email belongs to an active account (dev/test only).
  Requesting a new link invalidates older unused ones. Rate limit: 10 requests / 15 min per IP (forgot + reset).
- **Attendance**: student summary/percentage counts completed classes of their active batches **held on/after their
  enrolment date**. `percentage` is 0 (not null) when total is 0. Join response:
  `{class_id, meeting_url, attendance_status, joined_at}`; a second join keeps the first `joined_at`.
  `POST /classes/:id/start` on a cancelled/completed class → 409; `end` on a cancelled class → 409;
  attendance PUT on a cancelled class → 409. Start also creates a Jitsi room if the class has none.
- **Upgrade**: on an existing DB, scheduled/live classes whose `meeting_url` is empty or `#` get a Jitsi room.
- **Tests**: publish with 0 questions → 409 `CONFLICT`; closing a draft → 409. Once any attempt exists,
  `DELETE /tests/:id` → 409 (close it instead) and `course_id, batch_id, duration_min, negative_marks` cannot change
  (409). `ends_at = min(started_at + duration, available_until)`. Expired in-progress attempts are auto-submitted with
  their saved answers the next time the student lists/starts/saves/reads the test. Save after the deadline → 409.
  Submit response = result shape + `late: boolean`. Result 409 until submitted. `GET /tests/:id/results` also returns
  `test`, `stats.in_progress`, `stats.average_percentage`, `stats.max_score`; `attempts[]` only lists submitted attempts.
  Student start response also includes `test:{…no answers…}` and `server_time` (use it to correct the client clock).
  With `show_answers=1` result questions also carry `is_correct`.
- **Notifications**: list meta = `{page, limit, total, unread_count}`; `?unread=1` filters. Reading someone
  else's notification → 404. Broadcast excludes the sender and returns `201 {audience, batch_id, recipients}`.
  `type` values: `class_scheduled, class_started, class_cancelled, material_added, doubt_answered, doubt_new,
  test_published, enrollment_added, enquiry_new, announcement`. `link` is a portal path.
- **Enquiry convert**: body may also override `name`, `phone` (default from the enquiry). Returns
  `201 {user, enquiry, temp_password?}`. Converting an enquiry already converted through this endpoint → 409;
  an existing email → 409.
- **Public free sessions** also return `ends_at, status, course_slug, category_name, teacher_name`.
  `class_id` on a `free_session` enquiry must be an upcoming free class (else 400).
- **Settings**: `PUT /settings` is partial; unknown keys → 400; values are strings (`''` clears); emails/URLs/phones validated.
- **Reports**: `enquiries_by_*`, `classes_by_status`, `attendance_rate`, `average_test_percentage` cover the last
  `days` (1..365); `enrollments_by_course` is the current active enrolment count. `registrations_by_day` = new
  student accounts per UTC day (days+1 entries, zero-filled). Response also has `days, from, to`.
- **Progress**: `by_subject` uses the test's subject (`General` when none). `GET /batches/:id/progress` rows also include
  `email, classes_total, classes_attended`. `GET /users/:id/progress` on a non-student → 400.

---

# v3 — Blueprint completion & hardening (binding)

Adds what the blueprint asks for that v2 lacked: assignments (subjective work + teacher grading), image doubts,
class reminders + calendar export, teacher profiles on the website, an AI study assistant (off until a key is set),
installable app (PWA), CSV exports, and production hardening. v1/v2 stay valid.

## 16. New permissions

| key | module | super_admin | admin | teacher | student |
|---|---|---|---|---|---|
| assignments.read | assignments | ✓ | ✓ | ✓ | |
| assignments.manage | assignments | ✓ | ✓ | ✓ | |
| assignments.submit | assignments | | | | ✓ |
| ai.use | ai | ✓ | ✓ | ✓ | ✓ |
| ai.manage | ai | ✓ | | | |
| reports.export | reports | ✓ | ✓ | | |

## 17. New / changed tables

```
assignments(id, course_id, batch_id NULL, subject_id NULL, title, instructions, max_marks REAL DEFAULT 10,
            due_at, allow_late INTEGER DEFAULT 1, attachment_path NULL, attachment_name NULL, attachment_mime NULL,
            status 'draft'|'published'|'closed', created_by, created_at, updated_at)
assignment_submissions(id, assignment_id, student_id, text_answer NULL, file_path NULL, file_name NULL, file_mime NULL,
            file_size NULL, submitted_at, is_late, status 'submitted'|'graded'|'returned', marks NULL, feedback NULL,
            graded_by NULL, graded_at NULL, UNIQUE(assignment_id, student_id))
doubts      + attachment_path, attachment_name, attachment_mime (student image), answer_attachment_* (teacher)
teacher_profiles(user_id PK, headline, bio, qualification, experience_years, subjects TEXT, avatar_path NULL,
            is_public INTEGER DEFAULT 0, sort_order)
users       + avatar_path NULL
live_classes + reminder_sent_at NULL
ai_conversations(id, user_id, course_id NULL, subject_id NULL, title, created_at, updated_at)
ai_messages(id, conversation_id, role 'user'|'assistant', content, input_tokens, output_tokens, created_at)
ai_usage(user_id, day 'YYYY-MM-DD', requests, input_tokens, output_tokens, PRIMARY KEY(user_id, day))
settings keys + ai_enabled ('1'|'0'), ai_daily_limit_student (default '20'), ai_daily_limit_staff (default '50'),
                reminder_minutes_before (default '30')
```

## 18. New endpoints (under /api/v1)

### Assignments
- `assignments.read` `GET /assignments?course_id=&batch_id=&status=&search=` (teacher: own scope) → with `submission_count, graded_count`
- `assignments.read` `GET /assignments/:id` · `assignments.manage` `POST /assignments` (JSON or multipart with optional `attachment`),
  `PATCH /assignments/:id`, `DELETE /assignments/:id` (409 if submissions exist), `POST /assignments/:id/publish|close`
- `assignments.read` `GET /assignments/:id/submissions` → all eligible students incl. not-submitted (status `pending`)
- `assignments.manage` `POST /submissions/:id/grade` `{marks (0..max_marks), feedback?, status:'graded'|'returned'}`
  (`returned` = student may resubmit)
- 🔐 `GET /assignments/:id/attachment`, `GET /submissions/:id/file` (owner student, or staff in scope)
- `assignments.submit` `GET /student/assignments` → `[{..., state:'pending'|'submitted'|'graded'|'returned'|'overdue', submission?}]`
- `assignments.submit` `POST /student/assignments/:id/submit` multipart `text_answer?` + `file?` (≥ one; pdf/doc/docx/png/jpg/jpeg/webp,
  25 MB). After due_at: 409 unless allow_late (then is_late=1). Resubmit allowed while status `submitted` (before grading) or `returned`.
- Notifications: `assignment_published` (students), `assignment_submitted` (teacher), `assignment_graded` (student).
- Progress endpoints gain `assignments:{total, submitted, graded, average_percentage}`.

### Doubts with images
- `POST /student/doubts` also accepts multipart with `image` (png/jpg/jpeg/webp, 10 MB).
- `POST /doubts/:id/answer` also accepts multipart with `attachment` (image/pdf).
- 🔐 `GET /doubts/:id/attachment` and `/doubts/:id/answer-attachment` (owner student or staff in scope).
- Doubt JSON gains `has_attachment, has_answer_attachment, attachment_url, answer_attachment_url`.

### Reminders & calendar
- In-process scheduler (every 60 s; disabled when NODE_ENV=test unless explicitly started) sends `class_reminder`
  notifications to batch students + teacher `reminder_minutes_before` minutes before start, once per class
  (`reminder_sent_at`). Also auto-closes tests past `available_until` and marks assignments overdue state (computed).
- `student.self` `GET /student/calendar.ics` and `classes.read` `GET /classes/calendar.ics` (teacher own) → iCalendar
  (VEVENT per upcoming/recent class, UID, DTSTART/DTEND UTC, SUMMARY, DESCRIPTION, URL=portal link — no meeting link for
  privacy unless the requester is enrolled/teacher).

### Teacher profiles & avatars
- 🔐 `PUT /auth/me/avatar` multipart `avatar` (png/jpg/webp, 2 MB) · `DELETE /auth/me/avatar` · 🌐 `GET /avatars/:userId` (only if
  the user is a public teacher, or requester logged in) — returns image or 404.
- Teachers: `GET/PUT /auth/me/teacher-profile` (own; teacher role only).
- `users.update` `PUT /users/:id/teacher-profile` (incl. `is_public`, `sort_order`).
- 🌐 `GET /public/teachers` → `[{id, name, headline, bio, qualification, experience_years, subjects[], avatar_url|null}]`
  (only `is_public=1`, active teachers; no email/phone).

### AI study assistant (Claude API)
- Backend uses the official `@anthropic-ai/sdk`. Model from env `AI_MODEL` (default `claude-opus-5-5`), key from env
  `ANTHROPIC_API_KEY` (never stored in DB, never sent to clients). Disabled → every AI endpoint returns 503 `AI_DISABLED`
  with message, when no key OR setting ai_enabled='0'.
- 🔐 `GET /ai/status` → `{enabled, reason?, daily_limit, used_today, model}` (model shown only to ai.manage).
- `ai.use` `GET /ai/conversations` · `POST /ai/conversations` `{course_id?, subject_id?, title?}` (students: only enrolled
  courses) · `GET /ai/conversations/:id` (own only, with messages) · `DELETE /ai/conversations/:id`
- `ai.use` `POST /ai/conversations/:id/messages` `{content (1..4000 chars)}` → **streams** Server-Sent Events:
  `event: delta` `{text}` … `event: done` `{message_id, usage}` or `event: error` `{code, message}`. Daily limit
  checked before calling (429 `RATE_LIMITED` JSON if exceeded). History sent = last 20 messages.
- System prompt: VIDYORA tutor; learner's course/class/subject context; explain step by step, age-appropriate, Indian
  syllabus (CBSE/NEET/JEE/Nursing) aware; admit uncertainty; for exam/test questions currently live, encourage own attempt
  and give hints not final answers; never claims to be a teacher; suggests "Ask your teacher" for anything unclear; no
  medical/clinical advice beyond educational content. Stable system prompt first (cache-friendly), context after.
- `ai.use` `POST /ai/conversations/:id/escalate` `{message_id?}` → creates a teacher doubt (student) prefilled with the
  question + AI answer excerpt, returns the doubt.
- `ai.manage` `GET /ai/usage?days=30` → per-day totals + top users.
- Every assistant message is stored and shown labelled "AI-generated".

### Exports (CSV, UTF-8 with BOM, Excel-friendly)
- `reports.export`: `GET /exports/users.csv?role=`, `/exports/enquiries.csv`, `/exports/attendance.csv?batch_id=`,
  `/exports/test-results.csv?test_id=`, `/exports/assignment-grades.csv?assignment_id=`. Teachers may export
  attendance/test/assignment for their own batches via the same endpoints when they have tests.read/assignments.read
  (scope enforced). Formula-injection safe (prefix `'` for cells starting with = + - @).

### Hardening
- `GET /health` adds `db:'ok'`, `version`. Graceful shutdown (SIGINT/SIGTERM closes server + DB).
- Request id header `X-Request-Id`, included in error logs. Production refuses default/short JWT_SECRET.
- DB backup script `scripts/backup-db.sh` (sqlite online backup to backend/backups/<timestamp>.db, keeps last 14).
- Login lockout: 5 failed attempts for one account in 15 min → 15-min lock (423-like: 429 `RATE_LIMITED` with message).
- Strong password rule for new passwords: ≥8 chars, letter + number.

## 19. New portal pages (v3)
```
/portal/admin/assignments.html, /portal/teacher/assignments.html  (shared module) + /portal/{admin,teacher}/assignment.html?id= (detail, submissions, grading)
/portal/student/assignments.html (list + submit modal with file) 
/portal/ai.html  (AI study assistant chat for every role with ai.use; course/subject picker, conversation list, streaming answers,
                  markdown-lite rendering (escaped), "AI-generated" label, "Ask my teacher" button, daily usage meter, disabled state)
/portal/admin/ai.html (ai.manage: enable toggle, limits, usage chart)
```
Plus: doubt image attach (student) + answer attachment (teacher); avatar upload on profile; teacher-profile section
on profile (teachers) and in admin user drawer; "Add to calendar" (.ics) on student timetable and teacher classes;
Export CSV buttons on users, enquiries, batch attendance, test results, assignment grades; PWA (manifest.webmanifest,
service worker caching the app shell only — never API responses, offline page, install prompt button, icons as SVG/PNG).

## 20. Website (v3)
- `/teachers.html` from `/public/teachers` (cards with avatar or initials), linked in nav/footer/sitemap; home teachers
  section uses real public profiles when any exist (falls back to current generic cards).
- PWA manifest + icons for the website too (no service worker needed).

## 21. v3 backend implementation notes (clarifications — binding)

Minimal, documented deviations from §16–18 and how §25 and the security review (HIGH 1 – LOW 12) were implemented.
⚠ = changes the behaviour of an existing (v1/v2) endpoint — the portal must reflect it.

### Assignments
- Create/update accept JSON or multipart (`attachment`: pdf/doc/docx/ppt/pptx/xls/xlsx/txt/png/jpg/jpeg/webp, 25 MB);
  `PATCH` also takes `remove_attachment:true`. Once a submission exists `course_id`/`batch_id` are locked (409) and
  `max_marks` cannot go below the highest awarded mark (409). `close` on a draft → 409.
- Teachers: courses they teach; batch-specific assignments only for their own batches (403 otherwise). Submissions list
  and grading for teachers cover only students of their own batches.
- Students: drafts and assignments outside their enrolment → 404. Student view has no `submission_count`,
  `graded_count`, `created_by`; adds `state`, `can_submit`, `submission`. A resubmission replaces text and file (the old
  file is deleted) and clears marks; `graded` → 409; assignment `closed` → 409.
- Progress: `GET /student/progress`, `/users/:id/progress` and each row of `/batches/:id/progress` gain
  `assignments:{total, submitted, graded, average_percentage}`.

### Doubts with images
- ⚠ Teachers now list/answer only doubts from students enrolled in **their own batches** of the course (previously any
  doubt in a course they teach). Answering another teacher's student → 403. Attachments: owner student or staff in
  scope; everyone else 404.

### Reminders & calendar
- `reminder_minutes_before` is edited via `PUT /settings` (settings.manage, 0..1440, `0` = reminders off) and returned by
  `GET /settings`; it is **not** in `GET /public/settings`. AI keys are not in either (see `/ai/settings`).
- Scheduler runs every 60 s in-process (not under NODE_ENV=test); a class is claimed via `reminder_sent_at` before
  notifying, so it is reminded at most once. Tests past `available_until` are set to `closed`.
- `.ics` window: 30 days back … 120 days ahead; cancelled classes are included with `STATUS:CANCELLED`.
  Students' calendars never carry meeting links (review MED 3) — DESCRIPTION/URL point to the portal timetable;
  teachers get their own batches with links; admins get all classes without links.

### Teacher profiles & avatars
- Avatars are stored in `users.avatar_path` (`teacher_profiles.avatar_path` is unused). `avatar_url` =
  `/api/v1/avatars/:userId` (null when none) on `/auth/me`, user views and `/public/teachers`.
- `GET /avatars/:userId`: public, active teachers for anyone; any user's avatar for signed-in viewers; otherwise 404.
- `PUT /auth/me/teacher-profile` (teachers only, 403 otherwise) cannot change `is_public`/`sort_order` (400 — strict
  schema); `PUT /users/:id/teacher-profile` on a non-teacher → 400. Profiles start private (`is_public=0`) except the
  seeded ones.

### AI study assistant
- Admin controls live at `GET/PUT /ai/settings` (ai.manage) `{ai_enabled, ai_daily_limit_student, ai_daily_limit_staff}`
  → also returns `key_configured, model, effort`; not via `PUT /settings`.
- `GET /ai/status`, `/ai/usage`, `/ai/settings` always answer (status shows `enabled:false, reason:'not_configured'|
  'disabled_by_admin'`); conversation endpoints and messages return 503 `AI_DISABLED` when disabled. Status also has
  `remaining_today`. A daily limit of `0` blocks that group. The quota day is the UTC date. Burst limit: 10
  messages/minute/user (`AI_RATE_LIMIT_PER_MIN`).
- Course pick: students → enrolled courses, teachers → courses they teach (403 otherwise); `subject_id` must belong to
  the course (400). Other users' conversations → 404.
- SSE (`POST /ai/conversations/:id/messages`): `event: delta {text}` …, then `event: done {message_id,
  user_message_id, content, stop_reason, usage:{input_tokens, output_tokens, cache_read_input_tokens,
  cache_creation_input_tokens}, ai_generated:true}`. **`done.content` is the stored, authoritative text** — on
  `stop_reason:'refusal'` it is a friendly decline that replaces whatever was streamed; on `max_tokens` a short
  "answer was cut short" note is appended (also sent as a final delta). `event: error {code, message}` with code
  `AI_UNAVAILABLE` (auth/permission/model/connection/5xx), `AI_BUSY` (429/529), `AI_TIMEOUT`, `AI_ERROR` (other);
  upstream messages and the API key are never forwarded; failed calls are refunded from the daily quota. Comment
  heartbeats (`: ping`) every 15 s. Pre-stream failures (400/403/404/429/503) are normal JSON errors.
- Claude call: official SDK `client.beta.messages.stream()` with `model` = `AI_MODEL` (default `claude-opus-5-5`),
  `max_tokens` = `AI_MAX_TOKENS` (4000), `thinking:{type:'adaptive'}`, `output_config:{effort: AI_EFFORT}` (default
  `low`). Server-side refusal fallback is on by default (`betas:['server-side-fallback-2026-07-01']`,
  `fallbacks:'default'` — the reason for the beta namespace); `AI_FALLBACKS=off` disables it. Prompt caching: the
  stable system prompt is the first system block with `cache_control`; the per-learner context block (role, class
  level, course, subject, open tests, date — no names/emails/phones) follows it; the newest user turn carries a
  second breakpoint. `usage.input_tokens` stored = input + cache creation + cache read tokens.
- `POST /ai/conversations/:id/escalate` needs `doubts.ask` (students) and a conversation with a course (400 otherwise);
  the doubt text is the last question + an "AI-generated" excerpt of the answer (≤ 2000 chars).

### Exports
- `users.csv` and `enquiries.csv`: `reports.export` only. `attendance.csv` (reports.export or attendance.manage),
  `test-results.csv` (or tests.read), `assignment-grades.csv` (or assignments.read): teachers limited to their own
  batches/courses (403). Every export is audited (`export.<name>`). Rate limit 30 / 15 min / user.

### Hardening (§18) + §25 + review fixes
- `GET /health` → `{status, db, version, time}` at top level and in `data`; 503 `status:'degraded'` if the DB check fails.
- Every response has `X-Request-Id` (an incoming one is echoed if it is a safe token); error logs carry it, use the
  path without query string, are scrubbed of tokens/passwords/cookies, and have stack traces only in development.
- ⚠ (HIGH 1) `POST /auth/forgot-password` returns `dev_reset_url` only when `DEV_RESET_LINKS=1`, NODE_ENV is not
  production and the request comes from loopback; reset URLs are never logged. 500 responses say "Something went wrong"
  unless NODE_ENV=development **and** `DEV_ERRORS=1`. The server refuses the `.env.example` placeholder `JWT_SECRET` in
  every environment (and weak/short ones in production). `scripts/start.sh` generates `JWT_SECRET` and
  `APP_ENCRYPTION_KEY` when missing and sets `.env` to 600, `data/` + `uploads/` to 700, DB files 600.
- ⚠ (HIGH 2) JWTs carry `tv` = `users.token_version`, compared on every request. It is bumped on change-password,
  reset-password, admin password reset, **logout (ends the user's sessions on all devices)**, suspend, anonymize and role
  change → old cookies get 401. `POST /auth/change-password` re-issues the cookie for the current session.
- Login lockout: 5 failed attempts within 15 min → account locked 15 min (429 `RATE_LIMITED` with a message, even with
  the right password); success resets the counters; admin password reset clears the lock. Audit: `login.failed`,
  `login.locked`, `login.blocked`. Password strength (≥ 8, a letter and a number) applies to new passwords only
  (register, change, reset, admin create/reset, convert) — never to login.
- ⚠ (MED 3) Student class lists (`/student/classes`, `/student/dashboard`) no longer include `meeting_url`,
  `created_by` or `teacher_id`. `join_url` is the VIDYORA Live portal path (`/portal/live.html?class=ID`) when the
  provider is `vidyora_live`, otherwise `null`; `meeting_provider`, `join_opens_at` and `can_join` are included. Only
  `POST /student/classes/:id/join` returns an external/Jitsi link.
- ⚠ (MED 4) `GET /tests/:id/results` for teachers: `email` is `null` for students outside the teacher's own batches.
- ⚠ (MED 5) `tests.answers_visibility` `'after_close'` (default) | `'immediately'` | `'never'`; create/update accept it
  (`show_answers` is still accepted: false → never, true → after_close; responses keep `show_answers` = mode ≠ never).
  Migration: existing tests with show_answers=0 → never, others → after_close. Student results reveal
  `correct_index`/`explanation`/`is_correct` only when allowed and add `test.answers_visibility`,
  `test.answers_visible`, `test.answers_available_at`. The seeded "Breathing" test is closed so its answers show.
- ⚠ (MED 6) `DELETE /batches/:id` → 409 when it has enrolments, attendance, test attempts or submissions (mark it
  completed instead).
- (MED 7) The CSRF check runs for every /api request before any route (and so before multer), so multipart uploads are covered. Rules: non-GET/HEAD/OPTIONS
  requests need `Origin` (or `Referer`) equal to the server origin or one of `ALLOWED_ORIGINS`; with neither header the
  request is rejected only if it carries the session cookie (server-to-server calls without cookies keep working).
  403 `FORBIDDEN`, message starts with `CSRF_REJECTED`.
- (LOW 8) All responses: `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Permissions-Policy: camera=(self),
  microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()`, Referrer-Policy
  strict-origin-when-cross-origin, HSTS in production. Website pages add `frame-src https://www.youtube-nocookie.com`;
  portal pages add `media-src 'self' blob:`. Served user files: `nosniff`, `CSP: sandbox`, `Cache-Control: private,
  no-store`.
- ⚠ (LOW 10) `DELETE /courses/:id` → 409 when recordings exist; otherwise stored material/assignment/submission/doubt
  files of the course are deleted with it.
- (LOW 11) `enquiries.converted_user_id` records the created account (backfilled from v2 notes); a second conversion → 409.
- The global `/api/v1` limit (2000 requests / 15 min, `API_RATE_LIMIT`) is keyed per signed-in user (taken from a validly
  signed session cookie) and falls back to the client IP for anonymous requests, so users behind one NAT are not throttled together.
- ⚠ (LOW 12) Uploads are rate-limited (60 multipart requests / 15 min / user, `UPLOAD_RATE_LIMIT`). `TRUST_PROXY`
  (default `loopback`). Dashboard "upcoming classes" include live classes that have not ended. Broadcast `link` must be
  a portal path starting with `/portal/` (400 otherwise).
- §25.7 `GET /auth/me/export` → JSON attachment of the user's own data (account, profiles, enrolments, attendance,
  attempts, submissions, doubts, notifications, AI conversations/usage, own activity log; no password hash or other
  users' data). `POST /users/:id/anonymize` (users.delete; super admin for admin accounts; not self; not the last super
  admin; 409 if already) replaces name/email/phone, removes avatar, guardian/city, teacher profile, AI history,
  notifications and reset tokens, randomises the password, suspends the account and keeps academic records.
- Backups: `scripts/backup-db.sh [db]` → `VACUUM INTO backend/backups/vidyora-<UTC timestamp>.db` (integrity-checked,
  mode 600, newest 14 kept; `BACKUP_DIR`, `BACKUP_KEEP` override). Back up `uploads/` and `.env` separately.

---

# v4 — VIDYORA Live, recordings, YouTube, security & privacy (binding)

## 22. VIDYORA Live (built-in live classroom)

- Setting `meeting_provider`: `'vidyora_live'` (default) | `'jitsi'`. With `vidyora_live`, joining a class opens
  `/portal/live.html?class=<id>` (no third party). A class may still carry a custom external `meeting_url`, which then wins.
- Media: WebRTC **mesh** (≤ 6 students + teacher + optional admin observer). ICE servers from env `ICE_SERVERS` (JSON array;
  default `[]` — works on the same machine/LAN; document adding STUN/TURN for internet use).
- Signaling: WebSocket `GET /api/v1/live/ws?class_id=<id>` using the `ws` package attached to the HTTP server.
  Upgrade is authenticated with the `vid_token` cookie (same JWT + suspended check) and **Origin must equal the server's
  own origin** (reject otherwise). Allowed: batch teacher (host), users with `classes.manage` in scope (host/observer),
  actively enrolled students — only within the join window (15 min before start → end) or while `live`.
  Capacity: `max_students` students + staff; extra → close with reason. Kicked users can't rejoin that class.
- Protocol (JSON messages, server validates type/size ≤ 64 KB, rate-limited per socket):
  `welcome{self, peers[], room_state}`, `peer_joined`, `peer_left`, `signal{to, data}` (relayed only inside the room),
  `chat{text ≤ 1000}` (persisted in `class_chat_messages(id, class_id, user_id, text, created_at)`), `hand{raised}`,
  `media_state{audio, video, screen}`, host-only: `mute{user_id}`, `mute_all`, `kick{user_id}`, `lock{locked}`,
  `start_class`, `end_class`, `recording{state:'started'|'stopped'}`, whiteboard `wb{op}` (strokes/clear; host may allow students).
  Students waiting before the teacher starts see a waiting screen; `start_class` sets status `live`, `end_class` → `completed`
  and closes the room.
- Participation: `class_participation(id, class_id, user_id, joined_at, left_at, seconds)`; first student join marks attendance
  present/late using the v2 rules (never overrides a teacher's manual mark). Peer lists expose only `{user_id, name, role}`
  — never emails/phones.
- `GET /classes/:id/chat` (staff in scope, or enrolled student) → messages.

## 23. Recordings

Permissions (new): `recordings.read` (super_admin, admin, teacher-scope), `recordings.manage` (super_admin, admin, teacher-own),
`recordings.record` (super_admin, admin, teacher), `recordings.publish` (super_admin, admin), `youtube.manage` (super_admin).

```
recordings(id, class_id NULL, batch_id NULL, course_id, subject_id NULL, title, description,
           source 'live_capture'|'upload'|'external', status 'recording'|'processing'|'ready'|'failed',
           file_path NULL, file_name NULL, mime NULL, size_bytes, duration_sec NULL, external_url NULL,
           visibility 'enrolled'|'staff'|'public', consent_confirmed INTEGER, created_by, recorded_at, created_at,
           updated_at, retention_until NULL, deleted_at NULL,
           youtube_video_id NULL, youtube_url NULL, youtube_privacy NULL, youtube_status NULL
             ('queued'|'uploading'|'published'|'failed'), youtube_error NULL, youtube_published_at NULL)
recording_views(id, recording_id, user_id, viewed_at)
```
- Live capture (teacher browser composes stage + tiles + mixed audio into one MediaRecorder stream, webm):
  `recordings.record` `POST /recordings` `{class_id, title?, consent_confirmed:true, mime}` → `{id}`;
  `PUT /recordings/:id/chunks/:index` (raw body ≤ 16 MB, strictly sequential index, only creator, only while `recording`);
  `POST /recordings/:id/complete {duration_sec}` → `ready` (+ notification `recording_ready` to enrolled students, and
  sets the class `recording_url` to the portal player). `POST /recordings/:id/abort`. Scheduler marks `recording` rows idle > 2 h as `failed`.
- Upload: `recordings.manage` `POST /recordings/upload` multipart `file` (mp4/webm/mov/m4a, ≤ 2 GB, streamed to disk) + meta.
- External: `POST /recordings/external {url (https only), ...}` (e.g. Drive/YouTube link).
- Manage: `GET /recordings?course_id=&batch_id=&class_id=&status=&source=&search=` (scope), `GET /recordings/:id`,
  `PATCH /recordings/:id {title, description, visibility, retention_until, youtube_url}`, `DELETE /recordings/:id`
  (removes file), `GET /recordings/storage` → `{bytes, count, quota_bytes}` (setting `recording_quota_gb`, default 50).
  Retention: setting `recording_retention_days` (0 = keep); scheduler deletes expired (audit logged).
- Playback: 🔐 `GET /recordings/:id/stream` with HTTP **Range** (206) support; allowed for staff in scope, and students
  enrolled (active) in the recording's batch (or course when no batch) when `visibility='enrolled'` and status `ready`.
  Headers: `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`,
  inline disposition. Each first view per user/day → `recording_views` (+ audit `recording.view`).
- Student: `GET /student/recordings?course_id=&search=` (ready, visible to them).
- Consent: starting a capture requires `consent_confirmed: true`; every participant sees a persistent "REC" indicator and a
  one-time notice; students joining while recording see it too.

## 24. YouTube channel connection

- OAuth 2.0 (Google), configured by the super admin in the portal — no code change needed:
  `youtube.manage` `GET /youtube/status` → `{configured, connected, channel:{id,title,thumbnail_url}|null, connected_at, redirect_uri}`;
  `PUT /youtube/config {client_id, client_secret}` (secret write-only, never returned);
  `GET /youtube/connect` → 302 to Google consent (scopes `youtube.upload` + `youtube.readonly`, `access_type=offline`,
  `prompt=consent`, CSRF `state` + PKCE stored server-side, 10-min expiry);
  `GET /youtube/callback` → exchanges the code, stores the refresh token, reads the channel, redirects to
  `/portal/admin/youtube.html?connected=1` (or `?error=`); `POST /youtube/disconnect` (revokes + deletes tokens).
  Redirect URI = `<origin>/api/v1/youtube/callback` (shown on the page for copy into Google Cloud Console).
- Secrets at rest (client secret, refresh/access tokens) are encrypted with AES-256-GCM using env `APP_ENCRYPTION_KEY`
  (32-byte hex/base64). Dev: start.sh generates one into `.env` if missing. Production refuses to start without it.
- Publish: `recordings.publish` `POST /recordings/:id/youtube {title, description, privacy:'private'|'unlisted'|'public',
  checklist:{teacher_consent, no_student_personal_data, not_paid_content}}` — all three must be `true` (blueprint rule);
  only `ready` recordings with a local file. Runs in an in-process job queue using the YouTube Data API v3 **resumable
  upload**; status `queued→uploading→published|failed` visible via `GET /recordings/:id` ; notification to the requester.
  `public` + `visibility='public'` makes it appear on the website.
- Manual alternative: paste a YouTube link (`youtube_url`) in `PATCH /recordings/:id`.
- 🌐 `GET /public/videos` → `[{id, title, description, youtube_video_id, course_title, category_slug, published_at}]`
  (only public YouTube videos whose recording visibility is `public`). Website embeds with `youtube-nocookie.com` behind a
  click-to-load facade (no third-party request until the visitor clicks). CSP `frame-src https://www.youtube-nocookie.com`
  on website pages only.
- Testability: base URLs overridable by env (`GOOGLE_OAUTH_AUTH_URL`, `GOOGLE_OAUTH_TOKEN_URL`, `YOUTUBE_API_BASE`,
  `YOUTUBE_UPLOAD_BASE`) so tests use a local mock Google server.

## 25. Security & privacy (no data leaks) — requirements for every part

1. Least data: public endpoints never return emails, phones, user ids of students, meeting links, or file paths. Students
   never receive other students' email/phone (live room and batch views show names only). Teachers see contact details
   only for students in their own batches.
2. CSRF: state-changing requests with cookie auth must carry a same-origin `Origin` (or `Referer`) header — otherwise 403
   `FORBIDDEN` (`CSRF_REJECTED` message). WebSocket upgrades check Origin too.
3. Headers: CSP (self only; website adds youtube-nocookie frame-src; portal live page allows `media-src 'self' blob:`),
   `frame-ancestors 'none'`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` camera/microphone/
   display-capture = self only, HSTS in production. Served user files: `nosniff`, `CSP: sandbox`, never SVG/HTML.
4. Logs never contain passwords, tokens, cookies, reset links (production), OAuth codes, or file contents; error responses
   never include stack traces outside development.
5. Rate limits: login, register, forgot/reset, enquiries, AI, chat/WebSocket messages, uploads.
6. Secrets: `.env` git-ignored and created with mode 600; `backend/data`, `uploads`, `recordings`, `backups` git-ignored and
   outside static roots; no secrets in the frontend bundle or API responses.
7. Personal data rights (India DPDP Act-friendly): 🔐 `GET /auth/me/export` → JSON of the user's own data; `users.delete`
   `POST /users/:id/anonymize` → removes PII but keeps aggregate academic records; privacy page describes recordings & AI.
8. Audit: logins, permission changes, recording views/deletes/publishes, exports, YouTube connect/disconnect, anonymize.

## 26. New portal pages (v4)
```
/portal/live.html?class=<id>        live classroom (all roles allowed by §22)
/portal/admin/recordings.html, /portal/teacher/recordings.html   manage (shared module) ; /portal/recording.html?id= player
/portal/student/recordings.html     recorded lessons library
/portal/admin/youtube.html          connect channel, status, publish queue
```

## 27. v4 backend implementation notes (clarifications — binding)

Details the backend settled where §22–24 were silent. Frontends may rely on them.

**Code layout**: `modules/live` (REST + `live.ws.js` signaling), `modules/recordings`, `modules/youtube`,
`utils/crypto.js` (AES-256-GCM), `utils/jobs.js` (in-process FIFO queue), `utils/appSettings.js`, `utils/meeting.js`,
`db/migrate-v4.js`, `db/seed-v4.js` (+ `db/fixtures/sample-lesson.webm`, a real 4-s clip recorded with Chrome's MediaRecorder),
`src/realtime.js` (hooks run for every `app.listen()` server: WebSocket, scheduler, upload resume, production key check).

### Joining a class / settings
- Class JSON (every endpoint using the class shape, incl. `/student/classes`, dashboards) gains `join_url` and
  `meeting_provider: 'vidyora_live'|'jitsi'|'external'`. **Portal: open `join_url`.** `meeting_url` keeps its v2 meaning
  (auto-generated Jitsi rooms are still created and stored so switching the provider back to Jitsi needs no data change).
  A non-auto (custom) `meeting_url` always wins (`external`). `POST /student/classes/:id/join` also returns `join_url`, `meeting_provider`.
- v4 settings are **not** in the public `/settings` object: `settings.manage` `GET /settings/media` →
  `{meeting_provider, recording_quota_gb, recording_retention_days}`; `PUT /settings/media` (partial; provider
  `vidyora_live|jitsi`, quota 1..100000 GB, retention 0..3650 days). 🔐 `GET /live/config` → `{meeting_provider, ice_servers,
  ws_path, max_message_bytes, chat_max_chars}` for any logged-in user.
- 🔐 `GET /live/classes/:id` → `{id, title, starts_at, ends_at, duration_min, status, batch_name, course_title, subject_name,
  teacher_name, can_join, reason, role}` (pre-join screen; 403 for people outside the class, never a meeting link).

### WebSocket `ws(s)://<host>/api/v1/live/ws?class_id=<id>`
- HTTP-level refusals (before the handshake): `403` Origin missing / not the server's own origin (or one of
  `ALLOWED_ORIGINS` / `PUBLIC_ORIGIN`), `401` no / invalid session or suspended account (the REST `authenticate`
  middleware is reused), `400` bad `class_id`.
- Room-level refusals happen after the handshake: server sends `{type:'error', code, message, fatal:true}` then closes:
  `4403` FORBIDDEN (not in class) / KICKED · `4404` class not found · `4409` CONFLICT (outside window, cancelled, ended) ·
  `4423` ROOM_LOCKED (students only) · `4008` ROOM_FULL (students > batch `max_students`; staff > 3) · `4001` REPLACED (same
  user opened another window — the old socket is closed) · `4000` CLASS_ENDED (room closed) · `4429` sustained flooding ·
  `1009` frame > 64 KB.
- Roles: `host` (the batch teacher with classes.manage), `observer` (unscoped staff with classes.manage, e.g. admins —
  same moderation powers as the host), `student`. Hosts/observers may join any time the class is scheduled/live; students
  only in the v2 window. Kicks are persisted (`class_room_bans`), so the student cannot rejoin that class.
- Server → client:
  `welcome{self:{user_id,name,role}, peers:[{user_id,name,role,hand,media:{audio,video,screen}}], room_state, ice_servers,
  chat_history:[chat…last 50], wb_history:[op…]}` ·
  `room_state{room_state}` where `room_state = {class_id, title, status, starts_at, ends_at, locked, recording,
  wb_students_allowed, host_present}` · `peer_joined{peer}` · `peer_left{user_id, reason:'left'|'kicked'|'replaced'|'ended'}` ·
  `signal{from, data}` · `chat{id, user_id, name, role, text, created_at}` (also echoed to the sender) · `hand{user_id, raised}` ·
  `media_state{user_id, audio, video, screen}` · `mute{user_id, by}` (the target should mute itself) · `mute_all{by}` ·
  `kicked{by, message}` · `recording{state, by, room_state}` · `wb{user_id, op}` · `class_ended{by?, room_state}` ·
  `pong{t}` · `error{code, message, fatal?}`.
- Client → server: `signal{to:user_id, data:{…}}` (only to peers in the same room; student↔student only while `live` →
  else `error NOT_LIVE`; unknown target → `PEER_NOT_FOUND`), `chat{text}` (trimmed, 1..1000 chars, 5 burst then 1 per 2 s),
  `hand{raised}`, `media_state{audio,video,screen}`, `wb{op}` (`op.kind:'clear'` host only; students only when allowed),
  `ping`; host/observer only: `mute{user_id}`, `mute_all`, `kick{user_id}` (students only), `lock{locked}`,
  `wb_allow{allowed}`, `start_class`, `end_class`, `recording{state:'started'|'stopped'}` (started needs recordings.record).
  Non-moderators get `error FORBIDDEN`. General rate limit: 200 burst, 60 msg/s; > 50 drops → close 4429.
- `start_class`/`end_class` call the same service as `POST /classes/:id/start|end` (notifications, audit `via:'live'`).
  Rooms of classes ended/cancelled through REST are closed by a 30-s sweep.
- Attendance: a student's successful join marks `present`/`late` exactly like v2 join (never overriding a teacher's mark).
  `class_participation` gets one row per socket session (`seconds` on leave). Staff (attendance.manage, scope):
  `GET /classes/:id/participation` → `{class_id, participants:[{user_id, name, role, first_joined_at, last_left_at, seconds,
  sessions, online}], room}`. `GET /classes/:id/chat?after_id=&limit=` → `[{id, user_id, name, role:'student'|'host'|'staff', text, created_at}]`.
- No TURN server is bundled: `ICE_SERVERS` (JSON array of RTCIceServer) is passed to clients in `welcome`/`/live/config`.

### Recordings
- Extra columns (beyond §23): `chunk_count`, `last_chunk_at`, `youtube_title`, `youtube_description`, `youtube_requested_by`.
  Files: `<UPLOADS_DIR>/recordings/<uuid>.<ext>`; `file_path` is never returned.
- Recording JSON (staff): all §23 columns except `file_path` + `has_file, stream_url (null unless ready with file),
  player_url ('/portal/recording.html?id='), course_title, category_slug, subject_name, batch_name, class_title,
  class_starts_at, created_by_name, view_count`. Students get a reduced shape (no consent/YouTube error/creator ids/view counts).
  `GET /recordings/:id` works for staff in scope **and** eligible students (player page).
- Live capture: `POST /recordings` (`recordings.record`) needs class scope (teacher: own batch), class not cancelled/completed,
  `mime` base type `video/webm|audio/webm|video/mp4|audio/mp4` (codecs allowed); one active capture per class (409).
  `PUT /recordings/:id/chunks/:index` raw body (`application/octet-stream`), ≤ 16 MB (env `RECORDING_CHUNK_MAX_BYTES`) else 400;
  creator only (403, even for admins); index must equal the number of chunks received (409 `Out-of-order chunk: expected index N`);
  chunk 0 must start with a WebM (EBML) / MP4 header (400); empty body 400; quota exceeded 409; rate 60 chunks/min/user.
  Response `{id, next_index, size_bytes}`. `POST …/complete {duration_sec?}` (creator) → `ready`, sets class `recording_url` to
  the player path, notifies (`recording_ready`, link = player path). `POST …/abort` (creator or manager) → `failed`, file removed.
- Upload: multipart `file` + `class_id | batch_id | course_id` (one required; class → batch → course derived), `subject_id?,
  title, description?, visibility?, duration_sec?, recorded_at?, consent_confirmed?`. mp4/webm/mov/m4a; extension + MIME +
  magic bytes checked; > 2 GB (env `RECORDING_UPLOAD_MAX_BYTES`) → 400; streamed to disk by multer; 30 uploads/h/user.
- External: same target fields + `url` (https only). YouTube URLs are recognised (`youtube_video_id`, status `published`).
- `visibility:'public'` can only be set by users with `recordings.publish` (403 otherwise). Students see `enrolled` and `public`
  recordings of their active batch (or course when the recording has no batch); `staff` never.
- `PATCH youtube_url` accepts YouTube watch/youtu.be/embed/shorts/live links (400 otherwise), `null` clears all YouTube fields;
  pasted links have `youtube_privacy = null`.
- Delete = soft delete (`deleted_at`, file removed, class `recording_url` cleared if it pointed to it); deleted rows are 404.
- Stream: Range via `res.sendFile` (206 / 416 JSON); headers `Cache-Control: private, no-store`, `nosniff`,
  `Content-Security-Policy: sandbox`, `Cross-Origin-Resource-Policy: same-origin`, inline disposition. External → 409; not ready → 409.
  `GET /recordings/:id/views` (staff) → `[{user_id, name, role, views, last_viewed_at}]`.
- `GET /recordings/storage` → `{bytes, count, quota_bytes, free_bytes}`.
- Retention: `retention_until` is set at creation from `recording_retention_days` (0 = none) and is editable by PATCH; the
  scheduler (every 60 s, not in tests) soft-deletes rows past it (audit `recording.retention_delete`) and fails captures with no
  chunk for 2 h (`recording.stale_failed`, partial file removed). Changing the setting does not touch existing recordings.
- Notification types added: `recording_ready`, `youtube_published`, `youtube_failed`.
- Audit actions: `recording.start|complete|abort|upload|external|update|delete|view|publish|retention_delete|stale_failed`,
  `youtube.config|connect.start|connect|connect.failed|disconnect`, `live.kick`.

### YouTube
- Tables: `youtube_account` (single row: client_id, `*_enc` secrets, channel), `oauth_states` (state stored as SHA-256,
  PKCE verifier encrypted, redirect_uri, user, 10-min expiry; consumed on first use even when invalid; only the user who started
  the flow can finish it).
- `GET /youtube/status` → `{configured, connected, client_id, has_client_secret, channel, connected_at, redirect_uri, queue}`.
  `PUT /youtube/config {client_id, client_secret?}` (secret optional when one is already stored; changing the client id drops
  the tokens). `GET /youtube/connect` → 302 to Google, or `?format=json` → `{auth_url}`.
- Callback errors redirect to `/portal/admin/youtube.html?error=` `invalid_state | access_denied | google_error | missing_code |
  no_refresh_token | no_channel | token_exchange_failed | forbidden`; not logged in → `/portal/login.html?next=…`.
  Responses carry `Referrer-Policy: no-referrer`.
- Redirect URI = env `PUBLIC_ORIGIN` (if set) else the request origin, + `/api/v1/youtube/callback`.
- `POST /recordings/:id/youtube` → **202** with the recording (`youtube_status:'queued'`); title 3..100 chars, description ≤ 5000;
  409 when not ready / no local file / already queued, uploading or published / channel not connected. Failed uploads may be retried.
  The job refreshes the access token when it expires within 60 s, uploads with the resumable protocol, and on 5xx/network errors
  queries the session (`Content-Range: bytes */size`) and resumes (4 attempts). 4xx → `failed` with Google's message.
  Pending uploads are re-queued at boot (restart from byte 0). Category 27 (Education), `selfDeclaredMadeForKids:false`.
- 🌐 `GET /public/videos` → `[{id, title, description, youtube_video_id, course_title, category_slug, subject_name, published_at}]`
  (`Cache-Control: public, max-age=300`); `id` is the recording id (not a person).
- Extra env: `GOOGLE_OAUTH_REVOKE_URL` (default `https://oauth2.googleapis.com/revoke`), `YOUTUBE_RETRY_BASE_MS`, `PUBLIC_ORIGIN`,
  `ICE_SERVERS`, `RECORDING_UPLOAD_MAX_BYTES`, `RECORDING_CHUNK_MAX_BYTES`, `LIVE_SWEEP_MS`.
- `APP_ENCRYPTION_KEY`: 64 hex chars or base64 of 32 bytes. Without it, development/test derive a key from `JWT_SECRET`
  (HKDF-SHA256) — changing JWT_SECRET then makes stored YouTube secrets unreadable (re-enter them). Production refuses to start.

## 28. v5 — Production readiness (email, safe bootstrap, deploy, repo sync)

### 28.1 Email (backend)
- `backend/src/utils/mailer.js`: `sendMail({to, subject, text, html, kind})`. Transport chosen by env:
  `SMTP_HOST`, `SMTP_PORT` (587), `SMTP_SECURE` (0/1), `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` (e.g. `VIDYORA <no-reply@vidyora.in>`).
  No `SMTP_HOST` → **dev outbox**: mails are stored in table `email_outbox` (never sent, never logged with links in production).
  Sending is async/non-blocking (failures are recorded, never break the request). `SMTP_PASS` never logged/returned.
- Table `email_outbox(id, to_email, subject, kind, body_text, body_html, status 'queued'|'sent'|'failed'|'outbox', error NULL,
  created_at, sent_at NULL)` — every mail is recorded (status `outbox` when no SMTP). Rows older than 30 days are purged by the scheduler.
- Mails sent: `password_reset` (link `${PUBLIC_ORIGIN or request origin}/portal/reset-password.html?token=…`, 30 min),
  `welcome` (account created by admin or self-registration; no password in the mail), `enquiry_received` (to the
  `contact_email` site setting, if set; enquiry name/course/message, no other PII), `password_changed` (security notice).
- API (permission `settings.manage`, i.e. super_admin):
  `GET /email/status` → `{mode:'smtp'|'outbox', from, host}` (no user/pass);
  `GET /email/outbox?page&limit&kind` → paginated rows `{id,to_email,subject,kind,status,error,created_at,sent_at}`;
  `GET /email/outbox/:id` → row + `body_text` + `body_html`;
  `POST /email/test {to}` → sends a test mail (rate-limited 10/h) → 202.
  The body of a `password_reset` row is only returned when `NODE_ENV !== 'production'` (otherwise `body_text`/`body_html` = null,
  `redacted:true`). Audit `email.test`.

### 28.2 Safe bootstrap (no demo accounts in production)
- `seed.js`: demo users/data are created only when `NODE_ENV !== 'production'` or `SEED_DEMO=1`. In production a fresh DB gets
  roles/permissions/catalog/settings only.
- `npm run create-admin -- --email x --name "Y"` (backend): creates/promotes a super_admin; password read from
  `ADMIN_PASSWORD` env or prompted (hidden); enforces the password policy; prints no password.
- Production start refuses to run while any user still has the demo password `Vidyora@123` unless `ALLOW_DEMO_ACCOUNTS=1`
  (clear error telling to change/remove the demo accounts).
- Portal login page shows the demo-account hint only on `localhost`/`127.0.0.1` (already) — keep it so.

### 28.3 Portal
- Super admin → **Settings → Email** (or `/portal/admin/email.html`, menu "Email" under super-admin settings): status card
  (mode smtp/outbox, from), "Send test email" form, outbox table (filter by kind, view body in a sandboxed `<iframe srcdoc>` with
  `sandbox=""`, text fallback). Explain how to configure SMTP in `backend/.env`.

### 28.4 Deploy & repo sync (devops; no app-code changes)
- `Dockerfile` (backend repo root, node:22 slim, non-root user, `NODE_ENV=production`, volumes `/app/backend/data`,
  `/app/backend/uploads`), `.dockerignore`, `docker-compose.yml` (app + optional coturn TURN server), `deploy/nginx.conf`
  (HTTPS reverse proxy incl. WebSocket upgrade for `/api/v1/live/ws`, large body for recording chunks), `docs/DEPLOY.md`
  (VPS steps, HTTPS/Let's Encrypt, env checklist, TURN/`ICE_SERVERS`, backups, first super admin, SMTP).
- GitHub Actions: backend repo `.github/workflows/ci.yml` (Node 22, `cd backend && npm ci && npm test`); frontend repo
  `.github/workflows/ci.yml` (HTML/JS sanity: `node --check` on all portal/website JS, no external CDN URLs, no secrets).
- `scripts/sync-repos.sh`: rsyncs this workspace into `~/Desktop/vidyora-github/{vidyora_backend,vidyora_frontend}` with the
  same excludes (`node_modules .env *.db *.db-* uploads/ backups/ artifacts/ .DS_Store`), keeps each repo's own README/.gitignore/
  .github, shows `git status`, commits with a message argument; never pushes (push is manual).

## 29. v5 backend notes (clarifications — binding)

Details the backend settled where §28.1/§28.2 were silent. Frontends may rely on them.

- **Permission**: the email API uses the existing `settings.manage` key (super admin only by default) — same as §28.1.
- **Outbox kinds**: `password_reset | welcome | enquiry_received | password_changed | test` (`?kind=` anything else → 400).
  `GET /email/outbox` also accepts `?status=queued|sent|failed|outbox`; meta `{page, limit, total}`, newest first.
  `GET /email/outbox/:id` always has `redacted` (boolean); unknown id → 404.
- **`POST /email/test {to}`** → `202 {id, status:'queued'|'outbox', mode}`. In SMTP mode the row turns `sent`/`failed`
  shortly after (poll the outbox). Limit 10/hour per user (`EMAIL_TEST_RATE_LIMIT`) → 429 `RATE_LIMITED`.
- **Production reset mails**: the `password_reset` body is not stored at all in production (columns NULL), not only hidden.
  Links in mails use `PUBLIC_ORIGIN`; production never uses the request `Host` header (host-header injection) — without
  `PUBLIC_ORIGIN` it uses the first `ALLOWED_ORIGINS` entry, else the reset mail is not sent and a `failed` row
  (`error: "PUBLIC_ORIGIN is not configured…"`) is recorded. Development/test use the request origin.
- `DEV_RESET_LINKS` behaviour is unchanged (dev + loopback only); the reset mail is recorded in addition.
- **password_changed** is also sent after `POST /auth/reset-password` and after an admin `POST /users/:id/reset-password`.
- **welcome** is also sent for `POST /enquiries/:id/convert` (the temp password is never mailed). Not sent by `create-admin`.
- `queued` rows left by a server stop are marked `failed` ("Interrupted by a server restart") at the next start; never retried.
- **Demo-password boot check** (production, `src/server.js`, before listening): bcrypt-compares `Vidyora@123` against
  accounts with a seeded demo address (`*@vidyora.local`, `*@example.in`) and every super_admin/admin/teacher account
  (each distinct hash once). Self-registered students are not checked.
- **Production seed** without `SEED_DEMO=1` creates the course catalogue only when the categories table is empty.
- **create-admin** also accepts `--phone`; an existing email is promoted to an active super_admin with the new password
  (sessions revoked); the demo password is refused; audit `user.create.cli` / `user.promote.cli` (user_id NULL).

## 30. v5 portal notes
- **Email page** `/portal/admin/email.html` (`pages/admin/email.js`, menu Administration → Email, `settings.manage`): status
  card (`#em-mode[data-mode]`), test form (`POST /email/test`, result in a `role=status` region, 429 explained), SMTP guide
  (open in outbox mode), outbox table with `kind` + `status` filters kept in the URL. Bodies render only in
  `<iframe sandbox="" srcdoc>` or a `<pre>`; `redacted:true` shows a notice. E2E: `qa/specs/email.js`.
- **Contrast**: white text on brand teal `#1A8C86` is 4.1:1 (below WCAG AA). Primary buttons, the active sidebar item and
  active live-room controls use `--c-teal-700` (5.3:1), as the website already does. Brand teal stays for accents/charts.
- Service worker cache bumped to `v3.1.0` (precached core CSS/JS changed).
- **Site origin**: `node scripts/set-site-origin.mjs <origin> [websiteDir] [--dry-run|--show]` rewrites the absolute SEO
  URLs in `website/` (repo default `http://localhost:5000`); see `docs/DEPLOY.md`.

## 31. QA notes — core API

QA pass over auth, users, roles, catalog, batches, classes, attendance, enquiries, dashboards, student, audit,
notifications, reports, settings, calendar, profiles, exports, email and the public endpoints (92 endpoints; binding
where it changes behaviour; ⚠ = visible to clients). Tests: `backend/test/rbac-matrix-core.test.js` (every core
endpoint × anonymous / student / teacher / admin / super_admin, teacher/student object scope, IDOR, escalation) and
`backend/test/qa-core.test.js` (validation, pagination, dates, duplicates, capacity, concurrency, state transitions,
sessions/cookies, password policy, lockout, CSV/ICS injection, fuzzing) and `backend/test/qa-core-2.test.js`
(throttle, timetable tabs, closed batches, role changes, protected deletes, outbox pagination).

- **Authorization order**: `authenticate` → permission → params → body → row-level scope. A denied role therefore always
  gets 401/403 before validation; an allowed role gets 400/404/409. Exception: `PUT /auth/me/teacher-profile` validates
  the body before its teachers-only check (an invalid body from a non-teacher is 400, a valid one 403).
  `super_admin` holds every permission, so it also gets 200 from `/student/*` and `/dashboard/teacher` (empty data).
- **Row-level scope answers 403, not 404**, for existing objects outside the caller's scope (teacher → other batches'
  batches/classes/attendance/progress/exports; student → classes/courses they are not enrolled in). Notifications of
  other users stay 404. Filtering a list by a foreign `batch_id` returns an empty list.
- **Pagination**: `page` < 1 / non-numeric → 1, `page` is clamped to ≤ 1 000 000 (⚠ a huge page used to answer 500);
  `limit` < 1 / non-numeric → 20, > 100 → 100 (clamped, not 400) — ⚠ `GET /email/outbox` included (it answered 400).
  `search` is a literal substring (`%`/`_` are escaped).
- ⚠ **Ids** (path, query and body) must be plain decimal positive integers: `0x10`, `1e2`, `1.5`, `-1`, `0` and values
  beyond 2^53 → 400 (hex/exponent strings were coerced before).
- ⚠ **Date-times** (`starts_at`, `from`/`to`, test/assignment/recording dates — shared `isoDateTime`): ISO 8601 only
  (`YYYY-MM-DD`, optionally `THH:MM[:SS[.fff]]` and `Z`/`±HH:MM`/`±HHMM`). Values without an offset are **UTC**
  (previously the server's local zone, so an IST server shifted them by 5:30); send `+05:30` for IST wall-clock
  input. Non-ISO strings (`12/10/2026`, `1`, `March 7`) and impossible days (`2026-02-30`, which used to roll over to
  March) → 400. Responses are always UTC `…Z`; human texts (notifications, mails) format times in IST.
- ⚠ **Dates** (`start_date`): `YYYY-MM-DD` of a real calendar day (`2026-02-30` → 400; it used to be stored verbatim).
- ⚠ **Passwords** (new passwords only): ≥ 8 chars, a letter and a digit, and at most **72 bytes UTF-8** (bcrypt ignores
  the rest; longer passwords were silently truncated). Unicode passwords are fine. Enquiry-convert temp passwords
  always contain a digit now (≈13 % of them used to violate the policy).
- **Sessions**: cookie `vid_token` is `HttpOnly; SameSite=Lax; Path=/; Expires=+8h`, `Secure` only in production.
  ⚠ `POST /auth/change-password` also voids every outstanding password-reset link of the account.
- ⚠ **Anonymized accounts** are final: `PATCH /users/:id` and `POST /users/:id/reset-password` → 409 (they could be
  re-activated with a new password before).
- ⚠ **`DELETE /classes/:id`** → 409 when the class has attendance records (cancel it instead), mirroring MED 6.
- ⚠ **`PATCH /batches/:id {course_id}`** → 409 once the batch has enrolments, classes, tests or assignments.
- **Capacity**: enrolment checks run inside one SQLite transaction, so concurrent enrolments never exceed
  `max_students` (1..6); extra requests get 409 `BATCH_FULL`. Completed batches take no enrolments (409); suspended
  students cannot be enrolled and suspended teachers cannot be assigned (400). `DELETE /enrollments/:id` is idempotent.
- **Duplicates**: emails are case-insensitive (409), course slugs (409), subject names per course case-insensitive (409),
  active enrolments (409). Concurrent identical creates (users, enquiry convert) produce exactly one 201.
- ⚠ **Teacher dashboard** `open_doubts` now uses the same scope as `GET /doubts` (students of the teacher's own batches);
  it used to count every open doubt of the courses they teach.
- **Course slugs** from titles without Latin letters fall back to `course`, `course-2`, … (was `-2`).
- **Exports**: formula-injection escaping applies to text cells only; numeric cells (e.g. negative scores) are written
  as numbers (they were prefixed with `'`).
- **Calendar (.ics)**: TEXT values escape CR, LF, CRLF, U+2028/2029 and drop other control characters — a bare CR in a
  class title could inject iCalendar properties before.
- **Broadcast `link`**: `/portal/…` path without `.`/`..` segments or encoded `.`, `/`, `\` (400 otherwise).
- **Settings**: `reminder_minutes_before` accepts a number or numeric string; `null`, booleans and `''` → 400 (they were
  coerced to 0/1).
- ⚠ **Change-password throttle**: 5 wrong `current_password` within 15 min (since the last successful change/reset) →
  429 `RATE_LIMITED` for that account, even with the right password, until the window passes, an admin resets the
  password or the user resets it by mail. Audited as `password.change.failed` / `password.change.blocked`; counted from
  `audit_logs`, so it is shared by all server processes and survives restarts.
- ⚠ **Student timetable tabs** (`/student/classes`): every class is in exactly one tab. `upcoming` = not completed and
  not yet ended (`starts_at + duration ≥ now`), **cancelled ones included** (status `cancelled`, `can_join:false`; the
  portal shows "Cancelled"); `past` = completed or ended — future cancelled classes no longer appear there.
  `/student/dashboard.upcoming_classes` still excludes cancelled classes.
- ⚠ **Attendance** (`PUT /classes/:id/attendance`) → 409 before the class has started (`starts_at > now`) unless it is
  `live` (started early). Student self check-in (`join`) keeps its 15-minute early window.
- ⚠ **Completed batches are closed**: `POST /classes` into, or `PATCH /classes/:id {batch_id}` to, a completed batch → 409
  (enrolments were already refused). Existing classes of a completed batch stay editable.
- ⚠ **Role changes** (`PATCH /users/:id {role}`): a teacher who still teaches **planned/active** batches → 409 naming them
  (reassign via `PATCH /batches/:id {teacher_id}` or complete them; completed batches keep their historical teacher); a
  student with **active** enrolments → 409 (remove them from the batches first).
- ⚠ **`DELETE /users/:id`** → 409 when the account has academic records — any enrolment (also removed ones), test
  attempt, submission, attendance row, doubt asked or answered, or a batch it teaches (`error.details` lists the
  counts). Suspend or anonymize such accounts; plain delete is only for accounts without records.
- **Additive (frontend QA)**: `GET /enquiries` rows, the new `GET /enquiries/:id` (`enquiries.read`; 404 unknown) and
  the `PATCH`/convert responses carry `class_title`, `class_starts_at` (the free-session class; `null` otherwise or when
  the class was deleted). `GET /users` rows carry `avatar_url` (`/api/v1/avatars/:id` or `null`) and `has_avatar`, as
  does `GET /users/:id` (`has_avatar` added); the storage path is never returned. `GET /classes?sort=asc|desc` orders
  by `starts_at` (then id), default `asc`; any other value → 400.
- **Clarified, unchanged**: `PATCH /classes/:id {status}` is a free admin correction (the `start`/`end` actions enforce
  transitions). Reports/registrations and attendance enrolment cut-offs use UTC days.
- **Open**: the IP-based limiters (login, register, enquiry, export, upload) are in-memory per process; behind several
  processes use a shared store or sticky routing.

## 32. QA notes — learning & media

QA pass over tests, assignments, materials, doubts, AI, live, recordings and YouTube (binding where it changes behaviour;
⚠ = visible to clients). Tests: `backend/test/rbac-matrix-media.test.js` (endpoint × anon / student / other-batch student /
teacher / other teacher / admin / super_admin, incl. IDOR on attempts, submissions, doubts, materials, recordings, AI
conversations, live rooms), `qa-media.test.js` (regressions + load/robustness), `qa-ai.test.js` (mock Messages API).

**Recording chunks (crash/retry safe)**
- ⚠ `PUT /recordings/:id/chunks/:index` is idempotent for the **last accepted index**: re-sending it with identical bytes
  (lost response, client retry, concurrent duplicates) → `200 {id, next_index, size_bytes, duplicate:true}` and nothing is
  appended; different bytes under an old index, or any other index ≠ `chunk_count` → 409 as before.
- The DB row (`size_bytes`, `chunk_count`) is the source of truth. Before each append the file is truncated to
  `size_bytes` (drops a torn write of a crashed request), the bytes are written + `fsync`ed, then the row is updated
  (guarded by `chunk_count = index`). `complete` also truncates to `size_bytes`. Appends are synchronous per process, so
  concurrent requests cannot interleave. (Temp-file + rename is not used for append-only captures: it would copy up to
  2 GB per chunk.)
- ⚠ The chunk body must be raw bytes: a JSON/form `Content-Type` → 400 (previously the request hung forever because the
  JSON parser had already consumed the stream). A body aborted mid-upload commits nothing.
- ⚠ `POST /recordings/:id/complete` on an already `ready` capture (retried complete) → 200 with the recording.
  A capture whose file fails validation at completion is marked `failed` and its file deleted.
- Permission is checked before state: chunk/complete/abort by someone who may not touch the recording → 403 (no longer
  409 "not a live capture", which revealed the recording's source).
- `POST /recordings/upload`: a declared `Content-Length` that cannot fit in the remaining quota → 409 before anything is
  written to disk.

**Uploads (all modules)**: multipart file names are decoded as UTF-8 (`defParamCharset`; Hindi names were mangled as
latin1). Stored display names keep only the last path segment and drop control characters (`utils/uploads.safeFileName`);
disk names stay server-generated UUIDs. SVG/HTML are never accepted (allow-list + MIME + magic bytes); zero-byte → 400.
Recording stream Range: unparseable `Range` → 200 full body; unsatisfiable → 416 JSON + `Content-Range: bytes */size`.

**Tests**: ⚠ `POST /tests/:id/close` auto-submits every in-progress attempt with its saved answers (in one transaction),
so nobody can keep answering after `after_close` answers are revealed. Autosave (`PUT …/answers`) is a read-merge-write
in a transaction (idempotent merge); submit/finalize is guarded by `status = 'in_progress'` (exactly once).

**Live (WebSocket) under load**
- Lock/capacity are evaluated before a second window replaces the first: an admitted user may reconnect into a locked
  room (previously the working window was closed and the new one refused, i.e. the student was locked out);
  capacity counts the reconnecting user once.
- Backpressure: a socket whose unsent buffer exceeds `LIVE_MAX_BUFFERED_BYTES` (default 4 MB) is terminated (normal
  `peer_left`), never buffered without bound. Caps: `LIVE_MAX_SOCKETS` (default 2000 per process → HTTP 503 before the
  handshake), `LIVE_MAX_ROOMS` (500 → close 1013 `SERVER_BUSY`), whiteboard history 2 MB / 5000 ops per room, chat
  history from the DB (last 50). Per-socket rate limits as in §27.
- A TCP reset during the upgrade no longer raises an unhandled socket `error`; upgrade/join failures close with
  500 / 1011 instead of crashing; close-handler bookkeeping and the room sweep never throw; frames from a replaced socket
  are ignored; empty rooms are released.
- ⚠ Session re-validation: every room sweep (`LIVE_SWEEP_MS`, default 30 s; one query per room) re-checks the people
  in the room. Deleted / suspended / anonymized accounts and a changed `token_version` (logout = all devices, password or
  role change, admin reset) → `error {code:'SESSION_ENDED', fatal:true}` + close **4001**; students whose enrolment in the
  batch is no longer active → `error FORBIDDEN` + close 4403. Kicks were already persisted (§27). So 4001 now means
  "replaced by another window" **or** "session ended" — the client tells them apart by the `error.code`
  (`REPLACED` / `SESSION_ENDED`); after `SESSION_ENDED` it should go to the login page.

**YouTube**: an upload `PUT` that makes no progress (no bytes taken by the connection, or no response after the last byte)
for `YOUTUBE_STALL_MS` (default 120 s) is aborted and goes through the existing resume/retry path (query the session
offset, resend; 4 attempts), so one dead connection can no longer hold the single-worker queue for the 6-h fetch
timeout. Google calls also go through the platform circuit breaker (`utils/circuitBreaker.js`, §34).

**AI**: ⚠ a learner closing the stream mid-answer is no longer refunded (repeated aborts bypassed the daily limit);
upstream failures still are. A stream with no upstream event for `AI_STREAM_IDLE_MS` (default 90 s) is aborted →
`event: error {code:'AI_TIMEOUT'}` (refunded). ⚠ `POST /ai/conversations/:id/escalate` → 503 `AI_DISABLED` when the
assistant is off (§18 "every AI endpoint").

**Platform**: SQLite `SQLITE_BUSY`/`SQLITE_LOCKED` → 503 `SERVICE_UNAVAILABLE` + `Retry-After: 2` (never 500).

**Open issues (not changed)**
- A test closed by the scheduler (past `available_until`) does not finalize attempts still inside the 60-s grace; they
  are finalized lazily on the student's next request (scores unaffected).
- `returned` assignments after `due_at` with `allow_late=false` cannot be resubmitted (409); teachers should extend
  `due_at` or allow late work when returning.
- Revoked sessions are dropped from live rooms within one sweep interval (≤ 30 s by default), not instantly.
- YouTube uploads still run one at a time (a slow but progressing upload occupies the queue until it finishes).

## 33. QA notes — frontend integration

Pass over every portal page / website page against the API (method, path, body fields, response fields, pagination meta,
error codes), per role, in the browser. New E2E specs: `qa/specs/resilience.js`, `qa/specs/integration.js`,
`qa/specs/livesession.js` (registered in `qa/run-e2e.js`). The QA `ApiClient` retries 503 `OVERLOADED` /
`SERVICE_UNAVAILABLE` (honours `Retry-After`) so API setup steps survive load shedding on a busy machine.

**Overload handling (portal `core/api.js`)** — binding for all portal code:
- `request()` retries **GET/HEAD** automatically, and a write **only** when the caller passes `{ retry: true }` (it must be
  idempotent). Today only `PUT /student/tests/:id/answers` (whole-map upsert) opts in. Never set it on a create.
- Transient = network error; 503/502/504 whose `error.code` is `OVERLOADED` / `SERVICE_UNAVAILABLE` or that has no API
  envelope (proxy page); 429 only with a `Retry-After` ≤ 15 s. Semantic errors (503 `AI_DISABLED`, 429 daily AI limit,
  login lockout) are final. Max 4 tries, exponential backoff + jitter (0.5 s → 8 s cap) or `Retry-After` (cap 15 s);
  aborts honour `signal`; offline (`navigator.onLine === false`) fails fast. One non-blocking info toast
  "High traffic — retrying…" (or "Connection problem — retrying…") per 8 s burst. Final failure → normal error state /
  inline form alert; 503 default message "The server is very busy right now…". `ApiError` carries `retryAfter`.
- Exam page (`student/test.js`): the local backup is `vid-exam:<test>:<attempt>` = `{v:2, dirty, answers}` (answers
  only — no question text or PII), written on every change; `dirty` stays true until the server confirms the save.
  On (re)start a dirty backup wins over the server copy (incl. cleared answers) and is re-sent; a clean one only fills
  gaps. `online` event → immediate resend. Submit retries transient errors (incl. 5xx) up to 5× honouring Retry-After
  (a repeated submit is harmless: 409 = already submitted → result), then offers "Try again" (auto-retried on
  `online`). Backup removed after submit and on logout.
- Website `assets/js/api.js`: GETs retried (3 tries, Retry-After ≤ 8 s); the enquiry POST is never retried; the forms
  show a friendly 429 / 503 message.

**Live (§32)**: close 4001 after `error SESSION_ENDED` → "Your session has ended" then `login.html?next=<live url>`;
4001 after `REPLACED` → unchanged "Opened in another window" + Rejoin. 4403 after `error FORBIDDEN` (not `KICKED`) →
"You can’t join this class any more" with "Back to my timetable", no reconnect.

**§31 behaviour in the UI**: Attendance button only for live/completed/started classes (future → "Attendance opens at
start"); the class form never offers completed batches (except a class's current one); role-change 409 lists the
blocking batches in the dialog alert (from `error.details`); DELETE user 409 → dialog with the record counts and
Suspend / Anonymize buttons; change-password 429 shown inline; cancelled upcoming classes show a "Cancelled" badge and
disabled button.

**Frontend fixes in this pass**
- Past classes (staff) are newest first across pages via `GET /classes?sort=desc` (§31 additive); the recording upload
  "Class" picker uses the newest 100 the same way. (The interim client-side workaround was removed.)
- Student recordings and materials load every page (`fetchAll`) instead of the first 20 / 100.
- YouTube queue uses the server-side `youtube_status` filter (was: newest 100 recordings filtered in the browser).
- Form `maxlength`/`minlength` aligned with the API schemas (materials/test/assignment titles 150, test instructions and
  question/explanation 3000, options 500, batch name 100, schedule note 300, settings org 100 / tagline 150 / address
  300 / hours 100) — long input is stopped in the browser instead of a 400.
- Optional fields can be cleared on edit (sent as `null`): batch start date + schedule note, test instructions,
  assignment instructions.
- Result page reads `test.subject_name` / `test.negative_marks` (nested). Recording pages show "Recorded by
  <created_by_name>" (the API has no `teacher_name`).
- Site settings page: "Class reminders" (`reminder_minutes_before`) and a "Live classes & recordings" form
  (`GET/PUT /settings/media`: provider, quota GB, retention days).
- `withStates` no longer logs/flashes an error state for a 401 (the redirect to login is already under way).
- Service worker cache bumped to `v3.2.0`.

**Verified (no change needed)**: every portal/website call's method + path exists; request bodies pass the strict
schemas; list filters/pagination honoured; `meta {page,limit,total}` handled; stored XSS payloads in every free-text
field render as text on all portal pages of every role and on the public website (E2E); dates/times in IST via
`Intl` (`Asia/Kolkata`), INR via `en-IN`; double-submit blocked (busy buttons, `data-busy` on website forms);
401 mid-page → `login?next=` → back; unknown website/portal/API URLs → 404.

**Resolved by the §31 additive backend changes**: enquiries list + detail show the free-session class title and IST
date; the users table shows avatars (`avatar_url`); past classes use `sort=desc`.
**Open**: no portal UI yet for `GET /classes/:id/participation` and `GET /recordings/:id/views`.

## 34. Platform notes (observability, health, performance, resilience, API docs) — binding

Non-functional platform layer; no endpoint changes except the additions below. Runbook: docs/OPERATIONS.md.

### 34.1 Contract additions (additive only)
- **Errors**: `error.request_id` (string) — the same value as the `X-Request-Id` response header. Clients may show it
  ("reference …"). `code`/`message`/`details` are unchanged.
- **New error code** `OVERLOADED` → HTTP 503 with `Retry-After` (seconds). Also 503 `SERVICE_UNAVAILABLE` now carries
  `Retry-After` (SQLite busy, request deadline, provider circuit open). Clients retry 503s with backoff honouring
  `Retry-After`; test answers must be kept locally and re-sent (the server never sheds exam saves).
- `GET /health/ready` 🌐 → 200 `{status:'ready', checks:{db, migrations, uploads}, version, time}` (top level + `data`)
  or 503 `{status:'not_ready', checks}` (a failing check reads `error: …`; `shutdown:'draining'` during SIGTERM).
  `GET /health` is unchanged (liveness).
- `GET /openapi.yaml` 🌐 → docs/openapi.yaml (OpenAPI 3.1, `application/yaml`) when NODE_ENV ≠ production or
  `DOCS_PUBLIC=1`; otherwise 404 `NOT_FOUND`. `test/platform.test.js` fails when a mounted route is missing from the
  spec (or the spec lists an unmounted one) — document every new route there.
- `/api/v1/public/*` GETs: `Cache-Control: public, max-age=60` + ETag (304) instead of `no-store`, served from a 30 s
  in-process cache that any successful write clears (other instances converge within 30 s). Everything else under
  `/api` stays `no-store`. Static HTML/sw.js/manifest: `no-cache` (revalidate); `?v=` assets: 1 year immutable.

### 34.2 Logging
`src/utils/logger.js`: JSON lines (pretty in development), `LOG_LEVEL`, `scrub()` + secret-key redaction for every
field; one access record per request (method, path without query, status, duration, bytes, request_id, user_id).
AsyncLocalStorage adds `request_id` to every log line written during a request. morgan is no longer used.

### 34.3 Database (migrate-v6.js, `PRAGMA user_version = 6`)
Pragmas: WAL, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout` (`DB_BUSY_TIMEOUT_MS`, 5 s), `temp_store=MEMORY`,
`journal_size_limit` 64 MB; `PRAGMA optimize` at start-up and shutdown. 20 indexes from the query audit (each cited in
migrate-v6.js). Tables: `health_probe` (readiness write check), `rate_limits` (shared limiter store).

### 34.4 Resilience
Load shedding (proportional AIMD admission on event-loop utilisation/delay/heap; exam saves, logout and health are
never shed) + heavy-work caps + per-request deadline (`src/middleware/overload.js`), bcrypt on a worker pool
(`src/utils/passwordHasher.js`; `auth.service.login` is async), circuit breakers (`src/utils/circuitBreaker.js`) on SMTP,
Anthropic (`openStream`) and Google (`youtube.client call()`), bounded job queue, HTTP server timeouts, graceful
shutdown (ready → 503, WebSockets 1001 `SERVER_SHUTDOWN`, drain ≤ 10 s, DB close) and crash handlers (log + exit 1 →
supervisor restart). SQLITE_BUSY/LOCKED → 503 `SERVICE_UNAVAILABLE`.

### 34.5 Horizontal scale (one host)
`INSTANCE_ROLE=primary|worker` (default primary): only the primary runs the v3 scheduler, recording maintenance and
resumes YouTube uploads. Rate limits with N instances (§34.7): `RATE_LIMIT_INSTANCES=N` (N > 1) → one exact shared
budget in the DB by default (one UPSERT per limited request); `RATE_LIMIT_STORE=memory` gives each process 1/N of every
budget instead. Login lockout/throttles live in the DB already. Live rooms are in memory:
nginx routes `/api/v1/live/ws?class_id=` and `GET /api/v1/live/classes/:id` with `hash … consistent` on the class id;
room closes triggered through REST on another instance apply within the live sweep interval (30 s).
docker-compose profile `scale` (primary + 3 workers), deploy/nginx.conf upstreams, systemd unit in docs/DEPLOY.md 14b.

### 34.6 Metrics (`GET /api/v1/metrics`, `src/metrics.js`)
Prometheus text 0.0.4 for one instance. Families: `vidyora_http_requests_total{method,route,status}` (499 = client
aborted), `vidyora_http_request_duration_seconds{method,route}` (buckets 5 ms…10 s incl. 0.3/0.5 s = the read/write
targets), `vidyora_http_requests_in_flight`, `vidyora_load_shed_requests_total{reason}`, `vidyora_load_shed_admit_ratio`,
`vidyora_request_deadline_exceeded_total`, `nodejs_eventloop_lag_seconds{quantile}` + `_max_seconds` (since the previous
scrape), `nodejs_eventloop_utilization`, heap/RSS/CPU, `vidyora_ws_sockets`, `vidyora_live_rooms`, `vidyora_live_peers`,
`vidyora_jobs_queue_depth`/`_running`/`_total{outcome}`, `vidyora_password_hash_queue_depth`,
`vidyora_circuit_breaker_state{name}` (0 closed, 1 half-open, 2 open) + failures/rejected, `vidyora_public_cache_requests_total`,
`vidyora_rate_limit_shared_store`, `vidyora_db_size_bytes{file=main|wal}`, `vidyora_build_info{version,role,instance}`.
- `route` is the Express route TEMPLATE (`/api/v1/batches/:id`) or one of `(static)`, `(unmatched)`, `(shed)`, `(other)`
  (cap 1000 series) — never a concrete URL, query, id, email or IP. No PII in any label.
- Access: un-proxied loopback (socket 127.0.0.0/8 or ::1 AND no `X-Forwarded-For`/`X-Real-IP`/`Forwarded`) or
  `Authorization: Bearer $METRICS_TOKEN` (≥ 16 chars, constant-time compare); otherwise the plain 404 `NOT_FOUND` of an
  unknown route. Never shed (critical path). deploy/nginx.conf denies `~* ^/api/v1/metrics/?$` publicly.
- Contract: additive route only (documented in docs/openapi.yaml, security `metricsToken`).

### 34.7 Review notes (platform hardening, second pass) — binding
- **Rate limits, multi-instance**: `RATE_LIMIT_INSTANCES > 1` now selects the shared SQLite store by default (exact
  budgets across instances); `RATE_LIMIT_STORE=memory|sqlite` overrides. Store statements are prepared lazily (a fresh
  DB used to crash at boot because limiters are built before `migrate()`). The global API limiter fails open on a store
  error (`passOnStoreError`); the security limiters (login, reset, register …) fail closed. The global API limiter
  (hit on every request) uses `BatchedSqliteRateLimitStore`: counts in memory, merges deltas into `rate_limits` in ONE
  transaction per instance per `RATE_LIMIT_FLUSH_MS` (1 s) — the per-request UPSERT made 4 instances contend for the
  write lock ~1 000×/s (SQLite's busy wait blocks the event loop). Overshoot ≤ one flush interval of traffic on the other
  instances. All other limiters keep the exact per-request store.
- **Indexes** (migrate-v6, still `user_version = 6`, created idempotently on start): + `idx_audit_logs_action_created`
  `audit_logs(action, created_at)` and `idx_audit_logs_entity_created` `audit_logs(entity, created_at)` for §36
  `GET /audit-logs/facets` and the audit filters (covering skip-scan instead of a 365-day table range read).
- **Background jobs run on the primary only**: a YouTube publish requested through a worker is left `queued` and picked
  up by the primary every `YOUTUBE_PICKUP_MS` (15 s) (`queueWaitingUploads`). Previously the worker ran it locally and a
  primary restart re-queued the same row → duplicate upload. `src/utils/instance.js` holds `isPrimary()`.
- **Circuit breaker**: only the call holding the half-open trial slot may release it (a slow call started while closed
  used to free the slot → concurrent trials). Manual API is ticketed: `const t = cb.allow(); … cb.success(t) /
  cb.failure(err, t) / cb.release(t)`. `status().rejected` counts fail-fast calls.
- **Password pool**: a worker that exits mid-job (crash/OOM/terminate) finishes the job on the main thread and is
  replaced; 5 unexpected exits → main-thread mode. Fixed an unref race that could let the process exit with a job running.
- **Logger**: fields can no longer overwrite `time`/`level`/`msg`; free-text `Bearer …` is redacted; fields named
  `otp`/`totp`/`mfa`/`recovery_code`/`private_key`/`signature` are redacted (in addition to password/token/secret/…).
  Jobs log through the structured logger.
- **nginx**: the WebSocket location re-declares `Host`/`X-Forwarded-*`/`X-Real-IP`/`X-Request-Id` (a `proxy_set_header`
  in a location drops all inherited ones — live clients appeared as 127.0.0.1). Workers get distinct `INSTANCE_ID`s.
- **Performance**: `db.prepare(sql)` returns a cached statement for identical SQL (LRU `STMT_CACHE_SIZE`=500;
  `db.prepareUncached` for statements that need per-statement flags or `iterate()`); `getSetting()` is memoised per
  GET request; the teacher doubt scope uses a row-value `IN` (index-driven, was a full scan of `doubts`); the public
  cache is no longer cleared by hot non-public writes (exam answers, notifications, AI, chunks, login/logout, live).
- The shedder admits `/api/v1/metrics` like health; monotonic counters `shedTotal`, `shedByReason`, `deadlineTotal`,
  `abandoned` feed the metrics.
- **Measured capacity** (docs/OPERATIONS.md §7/§8): one instance serves ≈ 650–700 req/s on a 2013 4-core laptop and
  sheds the rest of the 10k-users/min model (admitted p95 74 ms); 4 instances pass it (read p95 46 ms, write p95 50 ms,
  4 % shed, 0 non-503 5xx). Production sizing for 10k users/min: one 4-vCPU / 8 GB VPS with the `scale` profile.

## 35. Account security (2FA, sessions) — binding

Contract for TOTP two-step verification, the 2FA role policy and tracked sessions. Code: `backend/src/modules/security/`
(`totp.js` RFC 6238 on `node:crypto`, `security.service.js`, `sessions.service.js`), tables in `src/db/migrate-security.js`.
Portal: login second step, Profile → Security, `/portal/security-setup.html` (forced enrollment), admin users
"Sessions" / "Reset 2FA", Settings → Security. E2E: `qa/specs/security2fa.js`.

### 35.1 TOTP
- RFC 6238: HMAC-SHA1, 6 digits, 30 s step, secret = 20 random bytes (base32, no padding). Accepted window: the current
  step ±1. **Replay protection**: a code whose step is ≤ the last step accepted for that user is rejected (so a code is
  usable once, and older codes never again).
- Secret encrypted at rest with `utils/crypto.js` (`APP_ENCRYPTION_KEY`, AES-256-GCM, AAD `totp:<userId>`). It is
  returned **once** by `POST /auth/2fa/setup` (as `secret` + `otpauth_uri`) and never again by any endpoint or log.
- `otpauth://totp/<issuer>:<email>?secret=…&issuer=<issuer>&algorithm=SHA1&digits=6&period=30`; issuer = `org_name`
  setting (default `VIDYORA`). The portal renders the QR code locally (own encoder, no external service).
- **Recovery codes**: 10 per enrollment, format `xxxxx-xxxxx` (lowercase base32 alphabet, ~50 bits), stored as
  HMAC-SHA256 (key derived from the encryption key), single-use; input is case-/space-/dash-insensitive. Returned only
  by `enable` and `recovery-codes` (regenerate replaces all previous codes).
- **Lockout**: 5 wrong codes (TOTP or recovery, any endpoint incl. a wrong password on setup/disable/regenerate) within
  15 min → 2FA locked for 15 min: 429 `RATE_LIMITED` even with a right code. Plus IP limiter `twoFactorLimiter`
  (10 failed requests / 15 min / IP). A login challenge allows at most 5 attempts.

### 35.2 Endpoints (under /api/v1; 🔐 = signed in, 🔓 = signed in, also allowed while enrollment is forced)
- 🌐 `POST /auth/login` — unchanged when 2FA is off (`{user}` + `vid_token`). ⚠ With 2FA on, a right password answers
  `200 {two_factor_required:true, methods:['totp','recovery_code'], expires_at}` (no `user`, **no** `vid_token`) and
  sets cookie `vid_2fa` (signed challenge, HttpOnly, SameSite=Strict, Path=`/api/v1/auth/2fa`, 5 min). Password
  lockout rules (§21) are unchanged; a locked account never reaches the challenge.
  Additive: a full login answer has `two_factor_setup_required: boolean` (true → the portal goes to forced enrollment).
- 🌐 `POST /auth/2fa/verify {code} | {recovery_code}` (exactly one) — needs a valid `vid_2fa`; success → `{user,
  recovery_codes_remaining, used_recovery_code}` + `vid_token`, clears `vid_2fa`. Missing/expired/used challenge → 401
  `UNAUTHENTICATED` ("sign in again"); wrong code → 400 `VALIDATION_ERROR` (field `code`/`recovery_code`); locked → 429.
- 🔓 `GET /auth/2fa/status` → `{enabled, enabled_at, pending_setup, required, recovery_codes_remaining}`.
- 🔓 `POST /auth/2fa/setup {password}` → `{secret, otpauth_uri, issuer, account, algorithm:'SHA1', digits:6,
  period:30}`; replaces an unfinished setup; 409 when already enabled; wrong password → 400 (field `password`).
- 🔓 `POST /auth/2fa/enable {code}` → `{enabled:true, recovery_codes:[10]}`; 409 when no setup is pending or already
  enabled. Signs out the user's **other** sessions (this one stays).
- 🔐 `POST /auth/2fa/disable {password, code | recovery_code}` → `{enabled:false}`; deletes secret + codes; 409 when not
  enabled. (Users of a required role are then forced to enrol again.)
- 🔐 `POST /auth/2fa/recovery-codes {password, code}` → `{recovery_codes:[10]}` (old ones void).
- 🔐 `GET /auth/sessions` → `[{id, created_at, last_seen_at, expires_at, ip, user_agent, auth_method, current}]` (active
  sessions of the caller, newest activity first).
- 🔐 `DELETE /auth/sessions/:id` → `{id, revoked:true, current}`; other users' / unknown / already revoked ids → 404.
  Revoking the current session also clears the cookie (= sign out of this device only).
- 🔐 `POST /auth/sessions/revoke-others` → `{revoked: n}`.
- `users.update`: `GET /users/:id/sessions` (same rows, `current` always false), `DELETE /users/:id/sessions/:sessionId`,
  `POST /users/:id/sessions/revoke-all` → `{revoked:n}`. Admin/super-admin targets need a super admin (as for other user
  edits). 404 for an unknown user / foreign session.
- super_admin only: `POST /users/:id/2fa/reset` → `{id, two_factor_enabled:false}`; removes secret + recovery codes and
  ends all the user's sessions; 409 when 2FA is not enabled; not for oneself (use disable).
- `settings.manage`: `GET /settings/security` → `{require_2fa_roles:[keys], roles:[{key, name}]}`; super_admin only:
  `PUT /settings/security {require_2fa_roles:[keys]}` (unknown keys → 400; deduplicated).
- `GET /auth/me`, `GET /users/:id` and `GET /users` rows gain `two_factor_enabled` (boolean); `/auth/me` also
  `two_factor_required` and `two_factor_setup_required`.

### 35.3 Policy `require_2fa_roles`
Stored in `settings` (JSON array, default `[]`). A signed-in user whose role is listed and who has no 2FA enabled gets
403 `TWO_FACTOR_REQUIRED` from every authenticated endpoint **except** `GET /auth/me`, `POST /auth/logout` and
`GET /auth/2fa/status`, `POST /auth/2fa/setup`, `POST /auth/2fa/enable`. The live WebSocket upgrade is refused (401) too.
Portal: `core/api.js` sends a 403 `TWO_FACTOR_REQUIRED` to `/portal/security-setup.html?next=…`; `requireAuth` does the
same when `/auth/me` says `two_factor_setup_required`.

### 35.4 Sessions
- Table `sessions(id INTEGER PK, user_id, token_version, created_at, last_seen_at, expires_at, ip, user_agent,
  auth_method 'password'|'password+totp'|'password+recovery'|'register', revoked_at, revoked_reason)`.
  `ip` is truncated (IPv4 /24 → `203.0.113.0/24`, IPv6 /48); `user_agent` is a summary ("Chrome on Android"), never the
  raw header. `last_seen_at`/`ip` are refreshed at most once per 60 s per session.
- The JWT carries `sid`; `authenticate` requires a live row (same user, not revoked, not expired, `token_version` equal).
  ⚠ Tokens without `sid` (issued before this version) are rejected → everybody signs in once after the upgrade.
- `token_version` semantics are unchanged (§21: logout = all devices, password/role change, suspend, admin reset,
  anonymize). A session is *active* when not revoked, not expired and its `token_version` equals the user's.
  `POST /auth/change-password` keeps the current session (its row is moved to the new token_version).
- Rows expired/revoked more than 30 days ago are purged at the owner's next login.
- Live rooms: `revalidatePeers` also drops peers whose session was revoked/expired (close 4001 `SESSION_ENDED`, within
  one sweep).
- Perf: `authenticate` does one indexed user query (users PK + roles + user_totp) plus the session PK lookup; role
  permissions come from a per-process cache invalidated by `PUT /roles/:id/permissions` in the same instance and
  refreshed after `PERMISSION_CACHE_TTL_MS` (default 30 s; `0` = off) — so with several instances a permission edit
  reaches the other instances within ≤ 30 s.

### 35.5 Audit actions
`login.2fa_challenge`, `login` (meta `{mfa:'none'|'totp'|'recovery_code'}`), `2fa.verify.failed` (meta `{kind:'code'|'replay'|'recovery_code'|'reauth'}`), `2fa.locked`, `2fa.blocked`, `2fa.setup`,
`2fa.enable`, `2fa.disable`, `2fa.recovery_code.used`, `2fa.recovery_codes.regenerate`, `session.revoke`,
`session.revoke_others`, `user.session.revoke`, `user.sessions.revoke_all`, `user.2fa.reset`,
`settings.security.update`. Meta never contains codes, secrets, URIs or tokens.

## 36. Analytics & operations pages — binding

Closes the §33 open items (no UI for participation / recording views) and adds admin insights, audit filters and a
system-health overview. Code: `backend/src/modules/reports/insights.service.js`, `src/utils/dateRange.js`, audit +
exports modules; portal `pages/shared/{insights,participation,recording-viewers,charts}.js`,
`pages/admin/{audit,system-health}.js`, `assets/css/analytics.css`. Tests: `backend/test/analytics.test.js`,
`qa/specs/analytics.js`.

### 36.1 API additions (additive; all documented in docs/openapi.yaml)
- **Date ranges** (`from` / `to`, shared `utils/dateRange.js`): ISO 8601 date or date-time like every other date (§31);
  inclusive; a date-only `to` means the end of that UTC day; `from > to` → 400. The portal sends IST day boundaries
  (`YYYY-MM-DDT00:00:00+05:30` … `T23:59:59.999+05:30`).
- `audit.read` `GET /audit-logs` gains `from` / `to` (with the existing `action` prefix, `entity`, `user_id`, `search`).
- `audit.read` `GET /audit-logs/facets` → `{actions:[{value,count}], entities:[{value,count}]}` of the last 365 days
  (filter suggestions; index range scan on `created_at`).
- `GET /exports/audit-logs.csv` — **super_admin only** (`audit.read` + role check; an admin granted `audit.read` can read
  but not export → 403). Same filters as the list, newest first, max 50 000 rows (`X-Export-Truncated: 1` when cut).
  Columns: ID, Time (IST), Time (UTC), User, Email, Action, Entity, Entity ID, IP, Details (JSON). Audited as
  `export.audit-logs` (meta: query, rows).
- `GET /exports/participation.csv?class_id=` (`reports.export` or `attendance.manage`; teachers: own batches → 403
  otherwise; unknown class 404). One row per active student of the batch plus anyone else who joined the live room:
  attendance mark (`not marked` when none), first join / last leave (IST and UTC), minutes, sessions, still connected.
  Audited as `export.participation`. Both CSVs use `utils/csv.js` (BOM, CRLF, formula-injection guard).
- `reports.read` `GET /reports/insights?from&to&course_id&batch_id` → aggregates only (no names/emails/phones; assignment
  titles are the only text). Defaults: last 30 days; span ≤ 366 days (400 beyond). Unknown course/batch → 404.
  **Scope**: admins all batches (narrowed by course / batch; a batch outside the course gives empty numbers);
  a teacher holding `reports.read` (not granted by default) only ever sees own batches — another teacher's
  `batch_id` → 403. Response:
  `attendance {bucket:'day'|'week', rate, classes, expected, attended, series:[{period_start, classes, expected, attended, rate|null}]}`
  (completed classes, present + late over active enrolments as in `/reports/overview`; IST days, zero-filled;
  IST weeks starting Monday when the range is > 62 days) ·
  `test_scores {attempts, average_percentage, pass_rate, pass_mark:40, buckets[10]:{min,max,label,count}}` (submitted
  attempts; negative scores count as 0 %) ·
  `assignments {assignments, expected, submitted, late, on_time, rate, items[≤20]}` (published/closed assignments due in
  the range; expected = active students of the batch, or of the course's scoped batches for course-wide ones) ·
  `active_students {enrolled, active_7d, active_30d, rate_7d, rate_30d, as_of}` (relative to now; activity = login,
  live join, test start, submission, recording view, doubt — one UNION ALL pass) ·
  `doubts {answered, average_hours, median_hours, p90_hours, within_24h_rate, open, oldest_open_hours}` (teacher scope
  rule of `GET /doubts`). Each metric is a single aggregate query; rates are `null` when the denominator is 0.
- No new endpoint for system health: the page reads `/health/ready`, `/health`, `/email/status` (+ outbox failed/queued
  totals), `/recordings/storage` (+ failed/processing totals), `/youtube/status` (+ failed uploads), `/ai/status`. It does
  not use `/metrics`.

### 36.2 Portal
- **Participation** (attendance.manage): "Participation" button next to "Attendance" on the admin/teacher classes lists
  and "Live participation" in the attendance sheet (opens on top). Merges `GET /classes/:id/participation` with the
  attendance roster: students who did not join are listed; staff/observers shown with their role; IST times; summary
  (joined x of n, average time, in the room now); Export CSV.
- **Recording viewers** (recordings.read/manage): "Viewers" card on `/portal/recording.html` — unique viewers, views (one
  per person per day), last viewed, "x of n enrolled students watched" + not-watched list (when `batches.read`);
  "Views" column on the recordings list links to it. Students never see it.
- **Audit log**: search, action (datalist from facets), entity (select), user (search `/users`, needs `users.read`; or
  click a user in the table), IST From/To dates, removable chips, filters kept in the URL, "Clear filters"; Export CSV
  button only for super_admin (link follows the filters).
- **Insights** on the admin dashboard (reports.read; also on the teacher dashboard if a teacher is granted it): period
  (7/30/90 days, 12 months, custom IST dates), course and batch filters; KPI tiles; attendance trend line chart,
  score-distribution column chart, per-assignment submission bars, active-student bars, doubt response stats, assignment
  table. Charts are dependency-free SVG (`charts.js` `lineChart` new) with `role="img"`, `<title>/<desc>` and a
  "Show as table" fallback; null periods break the line.
- **System health** `/portal/admin/system-health.html` (menu "System health", `settings.manage` = super_admin by
  default): overall banner + cards Server & database / Email / Recordings storage / YouTube / AI with
  green (Healthy) · amber (Needs attention) · red (Down) · grey (Not set up / turned off) — always text + icon. Rules:
  ready 503/unreachable → red, > 1.5 s → amber; outbox-only mail, failed mail in the outbox or > 20 queued → amber;
  storage ≥ 75 % or failed recordings → amber, ≥ 90 % → red; YouTube configured but not connected or failed uploads →
  amber; AI without API key → amber, turned off by admin → grey. Auto-refresh every 60 s while visible.

### 36.3 Open items
- `reports.read` stays admin-only by default; `GET /reports/overview` is **not** teacher-scoped, so granting teachers
  `reports.read` also shows them org-wide overview numbers (insights are scoped).
- "Active students" counts sessions only through `last_login_at` (latest login) plus activity tables; reading materials
  is not tracked.
- Audit facets scan up to 365 days of `audit_logs` per call (no `action` index; fine for ~10⁶ rows).
