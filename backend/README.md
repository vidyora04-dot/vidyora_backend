# VIDYORA — Backend

Express 5 REST API + SQLite (built-in `node:sqlite`) for the VIDYORA platform.
It also serves the two static frontends:

| URL | Serves |
|---|---|
| `http://localhost:5000/` | `../website/` (public site) |
| `http://localhost:5000/portal/` | `../portal/` (login + admin/teacher/student areas) |
| `http://localhost:5000/api/v1/*` | REST API (contract: `../docs/ARCHITECTURE.md`) |

## Requirements

- Node.js 22.5+ (this machine: `~/.local/node/bin`, not on PATH — prepend it):
  `export PATH="$HOME/.local/node/bin:$PATH"`
- No native modules (uses `node:sqlite` and `bcryptjs`).

## Run

Easiest (from project root):

```bash
./scripts/start.sh        # installs deps, creates .env + DB if missing, starts server
./scripts/reset-db.sh     # wipe DB and re-seed demo data (stop the server first)
```

Manually:

```bash
export PATH="$HOME/.local/node/bin:$PATH"
cd backend
npm install
cp .env.example .env      # then set a long random JWT_SECRET
npm run db:reset          # create data/vidyora.db with demo data
npm start                 # or: npm run dev  (auto-restart on change)
```

| Script | What it does |
|---|---|
| `npm start` | Start server (migrations run automatically on start) |
| `npm run dev` | Same, with `--watch` |
| `npm run migrate` | Create/upgrade tables, roles and permissions (idempotent) |
| `npm run seed` | Insert demo data (skipped if any user exists) |
| `npm run db:reset` | Delete `data/vidyora.db`, then migrate + seed |
| `npm run create-admin -- --email x --name "Y"` | Create or promote a super admin (v5, see **Production bootstrap**) |
| `npm test` | Automated API test suite (see **Tests** below) |

## Environment (`.env`)

| Var | Default | Notes |
|---|---|---|
| `PORT` | 5000 | |
| `NODE_ENV` | development | `production` enables `Secure` cookies + HSTS |
| `JWT_SECRET` | — | required, ≥ 32 chars |
| `JWT_EXPIRES_IN` | 8h | |
| `DB_PATH` | `data/vidyora.db` | optional |
| `UPLOADS_DIR` | `uploads/` | optional; uploaded files (git-ignored, never served statically) |
| `APP_ENCRYPTION_KEY` | — | secrets at rest (v4); `scripts/start.sh` generates it |
| `TRUST_PROXY` | loopback | Express `trust proxy` (set `1` behind one reverse proxy) |
| `ALLOWED_ORIGINS` | — | extra origins accepted by the CSRF Origin check (comma-separated) |
| `DEV_RESET_LINKS` | off | dev only: forgot-password returns the reset link to loopback callers |
| `DEV_ERRORS` | off | with `NODE_ENV=development`: raw messages in 500 responses |
| `UPLOAD_RATE_LIMIT` / `AI_RATE_LIMIT_PER_MIN` | 60 / 10 | per user: uploads per 15 min, AI messages per minute |
| `API_RATE_LIMIT` | 2000 | all `/api/v1` requests per 15 min — per signed-in user (session cookie), else per IP |
| `ANTHROPIC_API_KEY` | — | enables the AI study assistant (never stored in the DB or sent to clients) |
| `AI_MODEL` / `AI_EFFORT` / `AI_MAX_TOKENS` | `claude-opus-5-5` / `low` / 4000 | Claude request settings |
| `AI_FALLBACKS` | default | `off` disables the server-side refusal fallback beta |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | — / 587 / 0 | v5 email; no host = outbox mode (mails recorded, never sent) |
| `SMTP_USER` / `SMTP_PASS` | — | SMTP login; the password is never logged or returned by the API |
| `MAIL_FROM` | `VIDYORA <no-reply@vidyora.local>` | sender, e.g. `VIDYORA <no-reply@vidyora.in>` |
| `PUBLIC_ORIGIN` | request origin | `https://your-domain` — used for links in mails (required in production for reset mails), YouTube OAuth, WebSocket origin |
| `EMAIL_TEST_RATE_LIMIT` | 10 | test emails per super admin per hour |
| `PERMISSION_CACHE_TTL_MS` | 30000 | per-process role-permission cache; edits apply at once on the same instance, others within the TTL (`0` = off) |
| `TWO_FACTOR_RATE_LIMIT` | 10 | §35: failed 2FA requests (verify/setup/enable/disable/regenerate) per IP per 15 min |
| `SEED_DEMO` | 0 | production only: `1` seeds the demo users/data |
| `ALLOW_DEMO_ACCOUNTS` | 0 | production only: `1` lets the server start while demo passwords exist (demo servers) |

The server refuses to start with the `.env.example` placeholder `JWT_SECRET`. `scripts/start.sh` creates `.env` with a
random `JWT_SECRET` + `APP_ENCRYPTION_KEY` and sets it to mode 600 (`data/`, `uploads/` 700).

## Demo accounts (password `Vidyora@123`)

| Email | Role | Notes |
|---|---|---|
| superadmin@vidyora.local | super_admin | all permissions |
| admin@vidyora.local | admin | |
| teacher@vidyora.local | teacher | Dr. Anil Verma — 2 batches (NEET 2027 – Batch A, Class 11 PCB – Evening) |
| student@vidyora.local | student | Rohan Gupta — enrolled in those 2 batches |

Other seeded logins (same password): teachers `sneha.iyer@`, `farhan.khan@`, `kavita.nair@vidyora.local`;
15 students `*@example.in` (e.g. `ananya.reddy@example.in`); `vikram.joshi@example.in` is **suspended**.
"JEE 2027 – Alpha" is full (6/6) to demo `BATCH_FULL`.

## Email / SMTP (v5, contract `../docs/ARCHITECTURE.md` §28.1, notes §29)

Mails: **password reset** (forgot-password link, 30 min), **welcome** (self-registration, admin-created user, enquiry
convert — never contains a password), **enquiry received** (to the `contact_email` site setting, if set — name, type,
course, message only) and **password changed** (change, reset, admin reset). Plain text + branded HTML; user content is
HTML-escaped. Sending is fire-and-forget: a mail problem never fails the request.

Every mail is recorded in `email_outbox` (purged after 30 days). Without `SMTP_HOST` the server runs in **outbox mode**:
nothing is sent; super admins read mails under **Super admin → Email** (`/portal/admin/email.html`). To send for real,
add to `backend/.env` and restart:

```bash
SMTP_HOST=smtp.example.com
SMTP_PORT=587            # 465 with SMTP_SECURE=1
SMTP_SECURE=0
SMTP_USER=no-reply@vidyora.in
SMTP_PASS=app-password
MAIL_FROM=VIDYORA <no-reply@vidyora.in>
PUBLIC_ORIGIN=https://vidyora.in
```

Then use "Send test email" (`POST /api/v1/email/test`, 10/hour). API (`settings.manage` = super admin):
`GET /email/status` (`{mode, from, host}` — no user/password), `GET /email/outbox?page&limit&kind&status`,
`GET /email/outbox/:id` (bodies; `password_reset` bodies are `null` + `redacted:true` in production and are not even stored
there), `POST /email/test {to}` → 202.

## Production bootstrap (v5, §28.2)

- `NODE_ENV=production npm run seed` (or `db:reset`) creates roles, permissions, settings and the course catalogue only —
  **no demo users or data** unless `SEED_DEMO=1`.
- First super admin: `npm run create-admin -- --email you@example.com --name "Your Name"`. Password from `ADMIN_PASSWORD`
  or a hidden prompt (interactive terminal); same policy as registration (≥ 8 chars, a letter and a number; the demo
  password is refused); never printed. An existing account with that email is promoted, re-activated and gets the new
  password (its sessions end).
- `npm start` in production **refuses to start** while a demo address (`*@vidyora.local`, `*@example.in`) or any staff
  account (super admin / admin / teacher) still has the demo password `Vidyora@123` — change or remove those accounts,
  or set `ALLOW_DEMO_ACCOUNTS=1` for a public demo server. Development (`scripts/start.sh`) is unchanged.
- Set `PUBLIC_ORIGIN`, `APP_ENCRYPTION_KEY`, a strong `JWT_SECRET` and SMTP before going live.

## v2 features & endpoints (all under `/api/v1`, contract: `../docs/ARCHITECTURE.md` §10–15)

| Area | Endpoints | Permission |
|---|---|---|
| Password reset | `POST /auth/forgot-password`, `POST /auth/reset-password` · `POST /users/:id/reset-password` | public · `users.update` |
| Live classes | auto Jitsi room on create · `POST /classes/:id/start`, `POST /classes/:id/end` | `classes.manage` |
| Attendance | `GET/PUT /classes/:id/attendance` · `POST /student/classes/:id/join`, `GET /student/attendance` | `attendance.manage` · `student.self` |
| Tests (MCQ) | `GET/POST /tests`, `GET/PATCH/DELETE /tests/:id`, `POST /tests/:id/questions`, `PATCH/DELETE /questions/:id`, `POST /tests/:id/publish`, `POST /tests/:id/close`, `GET /tests/:id/results` | `tests.read` / `tests.manage` |
| Taking tests | `GET /student/tests`, `POST /student/tests/:id/start`, `PUT …/answers`, `POST …/submit`, `GET …/result` | `tests.take` |
| Notifications | `GET /notifications?unread=1`, `POST /notifications/:id/read`, `POST /notifications/read-all` · `POST /notifications/broadcast` | logged in · `notifications.broadcast` |
| File uploads | `POST /materials/upload` (multipart `file`, ≤ 25 MB) · `GET /materials/:id/file[?download=1]` | `materials.manage` · staff scope or enrolled student |
| Progress | `GET /student/progress` · `GET /batches/:id/progress` · `GET /users/:id/progress` | `student.self` · `batches.read` · `users.read` |
| Reports | `GET /reports/overview?days=30` | `reports.read` |
| Enquiries | `POST /enquiries/:id/convert` · public enquiries accept `type:'free_session'` + `class_id` | `enquiries.manage` + `users.create` |
| Settings | `GET /public/settings` · `GET/PUT /settings` | public · `settings.manage` |
| Free sessions | `GET /public/free-sessions` (no meeting links) | public |

Auto-notifications: class scheduled/started/cancelled, material added, doubt answered, new doubt (batch teacher),
test published, enrolment added, new enquiry (admins + super admins).

Demo data (fresh DB) also includes: 3 published tests (NEET Zoology, NEET Physics, JEE Maths) + 1 draft (Class 10 Maths)
with real, checked MCQs; a submitted attempt for `student@` (23/32) and classmates; attendance for past classes; a class
for `student@` starting within the next 24 h; recordings on completed classes; free upcoming demo classes;
notifications for every demo login; site settings (empty contact fields).

Upgrading: `npm start`/`npm run migrate` upgrades an existing v1 database in place (new tables, guarded `ALTER TABLE`,
enquiries table rebuilt to allow `free_session`, new permissions default-granted only when first inserted — role
customisations are preserved).

## v3 features (contract: `../docs/ARCHITECTURE.md` §16–18, implementation notes §21, security §25)

- **Assignments** — `/assignments*` (staff: CRUD, attachment, publish/close, submissions incl. pending, grading),
  `/student/assignments*` (submit text and/or file, late + resubmit rules), `/submissions/:id/file`.
- **Image doubts** — multipart `image` on `POST /student/doubts`, `attachment` on `POST /doubts/:id/answer`,
  scoped `GET /doubts/:id/attachment|answer-attachment`.
- **Reminders & calendar** — in-process scheduler (class reminders `reminder_minutes_before`, auto-close overdue tests);
  `GET /student/calendar.ics`, `GET /classes/calendar.ics`.
- **Teacher profiles & avatars** — `PUT/DELETE /auth/me/avatar`, `GET /avatars/:userId`, `GET/PUT /auth/me/teacher-profile`,
  `PUT /users/:id/teacher-profile`, 🌐 `GET /public/teachers` (no contact data).
- **AI study assistant** — `/ai/status`, `/ai/conversations*` (SSE streaming answers via the Claude API, escalate to a
  teacher doubt), `/ai/usage`, `/ai/settings`. Off until `ANTHROPIC_API_KEY` is set (503 `AI_DISABLED`).
- **CSV exports** — `/exports/{users,enquiries,attendance,test-results,assignment-grades}.csv` (BOM, formula-safe, scoped).
- **Privacy** — `GET /auth/me/export` (own data as JSON), `POST /users/:id/anonymize`.
- **Hardening** — `/health` with `db` + `version`, `X-Request-Id`, CSRF Origin check, per-area CSP + Permissions-Policy,
  session revocation (`token_version`), login lockout, password strength for new passwords, upload rate limit.

Database backups (safe while running): `scripts/backup-db.sh` → `backend/backups/vidyora-<UTC>.db`, newest 14 kept
(git-ignored). Back up `uploads/` and `.env` too — `APP_ENCRYPTION_KEY` is needed to read stored secrets.

## v4: VIDYORA Live, recordings, YouTube (contract: `../docs/ARCHITECTURE.md` §22–24, implementation notes §27)

| Area | Endpoints | Permission |
|---|---|---|
| Live classroom | WebSocket `ws://<host>/api/v1/live/ws?class_id=` (same-origin + `vid_token` cookie) · `GET /live/config` · `GET /live/classes/:id` | logged in; room rules in §22/§27 |
| Live chat / participation | `GET /classes/:id/chat` · `GET /classes/:id/participation` | staff in scope or enrolled student · `attendance.manage` |
| Media settings | `GET/PUT /settings/media` (`meeting_provider`, `recording_quota_gb`, `recording_retention_days`) | `settings.manage` |
| Live capture | `POST /recordings` · `PUT /recordings/:id/chunks/:index` · `POST /recordings/:id/complete` · `…/abort` | `recordings.record` (creator only) |
| Upload / link | `POST /recordings/upload` (multipart, ≤ 2 GB, mp4/webm/mov/m4a) · `POST /recordings/external` | `recordings.manage` |
| Manage | `GET /recordings` · `GET /recordings/storage` · `PATCH/DELETE /recordings/:id` · `GET /recordings/:id/views` | `recordings.read` / `recordings.manage` (teachers: own) |
| Playback | `GET /recordings/:id` · `GET /recordings/:id/stream` (HTTP Range) · `GET /student/recordings` | staff in scope or enrolled student |
| YouTube | `GET /youtube/status` · `PUT /youtube/config` · `GET /youtube/connect` · `GET /youtube/callback` · `POST /youtube/disconnect` | `youtube.manage` (super admin) |
| Publish | `POST /recordings/:id/youtube` (checklist required, background resumable upload) | `recordings.publish` |
| Website | `GET /public/videos` | public |

Recording files live in `uploads/recordings/` (never served statically). Secrets (YouTube client secret + tokens) are
encrypted with AES-256-GCM using `APP_ENCRYPTION_KEY` (see `.env.example`; development falls back to a key derived from
`JWT_SECRET`, production refuses to start without it). Live classes use WebRTC mesh: on one machine / a LAN no extra setup
is needed; for students joining over the internet set `ICE_SERVERS` with a STUN and a TURN server (e.g. coturn).
Fresh demo DBs include two playable recordings (a real 4-second WebM clip), two external-link recordings and live-class chat.

### Connect your YouTube channel (super admin, one-time, ~10 minutes)

1. **Google Cloud project** — open <https://console.cloud.google.com/>, sign in with the Google account that owns (or manages)
   the YouTube channel, and create a project (e.g. "VIDYORA").
2. **Enable the API** — *APIs & Services → Library* → search **YouTube Data API v3** → *Enable*.
3. **OAuth consent screen** — *APIs & Services → OAuth consent screen* (Google Auth Platform → Branding/Audience):
   User type **External**; app name "VIDYORA", support email; add yourself as developer contact. Under *Audience → Test users*
   add the **channel owner's Google account** (while the app is in "Testing" only test users can connect; Google limits
   refresh tokens of testing apps to 7 days — publish the app to "In production" to keep the connection long-term).
   Scopes are requested by VIDYORA itself (`youtube.upload`, `youtube.readonly`); you do not need to add them by hand.
4. **OAuth client** — *APIs & Services → Credentials → Create credentials → OAuth client ID* → Application type
   **Web application**. Under **Authorised redirect URIs** add exactly:
   `http://localhost:5000/api/v1/youtube/callback`
   (on a real domain use `https://<your-domain>/api/v1/youtube/callback` and set `PUBLIC_ORIGIN=https://<your-domain>` in `.env`;
   the exact value to copy is shown on the portal page). Create → copy the **Client ID** and **Client secret**.
5. **Paste in the portal** — log in as `superadmin@vidyora.local` → *YouTube* (`/portal/admin/youtube.html`) → paste the
   Client ID and Client secret → *Save* (the secret is stored encrypted and never shown again).
6. **Connect** — click *Connect channel*, choose the channel owner's account, accept the consent screen ("Google hasn't
   verified this app" → *Continue* is expected for a testing app). You return to the portal with the channel name shown.
7. **Publish** — on a ready recording choose *Publish to YouTube*, pick privacy (private / unlisted / public) and tick the
   three checklist items (teacher consent, no student personal data, not paid content). The upload runs in the background;
   status `queued → uploading → published|failed` appears on the recording. A **public** video whose recording visibility is
   **public** shows up on the website (`/api/v1/public/videos`).

*Disconnect* revokes the token at Google and deletes it locally. Developer tip: the Google endpoints can be redirected for
testing with `GOOGLE_OAUTH_AUTH_URL`, `GOOGLE_OAUTH_TOKEN_URL`, `GOOGLE_OAUTH_REVOKE_URL`, `YOUTUBE_API_BASE`, `YOUTUBE_UPLOAD_BASE`.

## Meeting integrations: Zoom, Google Meet, Microsoft Teams (§38, contract `../docs/ARCHITECTURE.md` §38)

Teachers can run a class on **VIDYORA Live** (default), **Zoom**, **Google Meet**, **Microsoft Teams** or any **other link**.
For a connected provider, VIDYORA creates, updates and deletes the meeting itself. After the class it downloads the cloud
recording into VIDYORA (Recordings, `processing → ready`), links it to the class and notifies the students. Teachers can
still upload a file or paste a link by hand.

Everything is set up by the **super admin** in the portal under **Administration → Meeting integrations**
(`/portal/admin/integrations`). Nothing goes into `.env`. Secrets are stored encrypted with `APP_ENCRYPTION_KEY` and are never
shown again, never logged and never included in API answers. Below, `https://vidyora.info` stands for your `PUBLIC_ORIGIN`.

| URL to register | Where |
|---|---|
| `https://vidyora.info/api/v1/integrations/zoom/webhook` | Zoom app → Feature → Event Subscriptions |
| `https://vidyora.info/api/v1/integrations/google_meet/callback` | Google Cloud → Credentials → OAuth client → Authorised redirect URIs |

### Zoom (Server-to-Server OAuth app) — about 10 minutes
1. Sign in at <https://marketplace.zoom.us/> with a Zoom **admin/owner** account on a **paid plan** (Pro or higher; cloud recording needs it).
2. **Develop → Build App → Server-to-Server OAuth App → Create**. Name it "VIDYORA".
3. **App Credentials**: copy **Account ID**, **Client ID** and **Client secret**.
4. **Information**: fill in company name and developer contact (required to activate).
5. **Scopes → Add scopes**: `meeting:read:admin`, `meeting:write:admin`, `recording:read:admin`, `report:read:admin`
   (with the newer granular scopes, choose the matching meeting read/write, cloud-recording read and report participants read scopes).
6. **Feature → Event Subscriptions** (recommended, so recordings arrive within a minute): add a subscription with the
   endpoint URL `https://vidyora.info/api/v1/integrations/zoom/webhook` and the event **Recording → All Recordings have completed**
   (`recording.completed`). Copy the **Secret Token**. Zoom validates the URL right away. This only works after you save the
   Secret Token in VIDYORA (step 8), so save it in VIDYORA first, then press **Validate** in Zoom.
7. **Activation → Activate your app**.
8. In VIDYORA → Meeting integrations → **Zoom**, enter the Account ID, Client ID, Client secret, the **host user email**
   (a licensed Zoom user in this account who will host every class) and the Secret Token. Press **Save**, then **Test connection**.
   The card shows **Connected** when it works.
9. In the Zoom web portal → **Settings → Recording**, turn on **Cloud recording**. VIDYORA creates meetings with automatic cloud recording.

### Google Meet (Google Workspace) — about 15 minutes
1. Open <https://console.cloud.google.com/> with a Workspace **admin** account and create a project, for example "VIDYORA Meet".
2. **APIs & Services → Library**: enable the **Google Calendar API**, **Google Drive API** and **Google Meet REST API**.
3. **OAuth consent screen**: user type **Internal** (Workspace). Add the scopes `openid`, `email`,
   `.../auth/calendar.events`, `.../auth/drive.readonly`, `.../auth/meetings.space.readonly`.
4. **Credentials → Create credentials → OAuth client ID → Web application**. Under **Authorised redirect URIs** add
   `https://vidyora.info/api/v1/integrations/google_meet/callback`. Copy the **Client ID** and **Client secret**.
5. In VIDYORA → **Google Meet**, paste them, press **Save**, then press **Connect with Google**. Sign in as the Workspace user
   who will own the class meetings (for example classes@your-school.in) and allow access. You come back to the page with "Connected".
6. Recording needs a Workspace edition with Meet recording (Business Standard or higher, Education Plus or Teaching & Learning add-on).
   The host starts recording in Meet ("Record meeting"), or turns on automatic recording in the Calendar event's Meet settings.
   Recordings are saved to the owner's Drive ("Meet Recordings") and imported from there.

### Microsoft Teams (Entra ID app) — about 15 minutes
1. Open <https://entra.microsoft.com/> as a **Global admin** → **App registrations → New registration**, name "VIDYORA",
   "Accounts in this organizational directory only", no redirect URI → **Register**.
2. Copy the **Directory (tenant) ID** and **Application (client) ID**.
3. **Certificates & secrets → New client secret**. Copy the secret **Value** (not the Secret ID) and note its expiry date.
4. **API permissions → Add → Microsoft Graph → Application permissions**: `OnlineMeetings.ReadWrite.All`,
   `OnlineMeetingRecording.Read.All`, `OnlineMeetingArtifact.Read.All`, then click **Grant admin consent**.
5. Allow the app to create meetings for the organiser (Teams PowerShell, once):
   ```powershell
   Connect-MicrosoftTeams
   New-CsApplicationAccessPolicy -Identity VIDYORA-Meetings -AppIds "<Application (client) ID>" -Description "VIDYORA class meetings"
   Grant-CsApplicationAccessPolicy -PolicyName VIDYORA-Meetings -Identity "<organiser UPN, e.g. classes@school.in>"
   ```
   The policy can take up to 30 minutes to apply.
6. **Users →** the organiser account → copy its **Object ID**.
7. In VIDYORA → **Microsoft Teams**, enter the tenant ID, client ID, client secret and the organiser (Object ID, or UPN).
   Press **Save**, then **Test connection**. The organiser's Teams meeting policy must allow cloud recording; meetings are
   created with "record automatically".

### How it works for teachers and students
- **Class form → "Where will the class happen?"** Providers that are not connected are greyed out. Saving always works: the
  meeting is created in the background and the list shows *Creating meeting…*, *Meeting ready* or *Meeting failed — Retry*.
- Rescheduling updates the meeting, cancelling or deleting the class deletes it, and switching provider moves it. Retries back off
  30 s → 30 min (8 attempts). After the last attempt the teacher gets a notification.
- **Start as host**: Zoom gives a fresh host link (`start_url`), which is never stored or shown to students. On Meet and Teams the
  organiser opens the normal meeting link while signed in.
- **Students** see "on Zoom / Google Meet / Teams" in the timetable. They get the link only by pressing Join (enrolled students,
  from 15 minutes before the start).
- **Recordings**: from 5 minutes after the class ends (or as soon as it is marked completed), the primary instance checks every
  5 → 60 minutes for up to 48 hours. A Zoom webhook makes this immediate, and teachers can also press **Check now**. Downloads
  stream to disk with size and quota checks (`RECORDING_UPLOAD_MAX_BYTES`, recording quota) and resume after an interruption.
  The same provider file is never imported twice. Optional auto-publish to YouTube (private or unlisted) is in the
  integrations page's Recordings card.
- **Attendance**: Participation → "From the Zoom/Meet/Teams meeting" lists the provider's participant report, matched to the batch
  by email or exact name. **Mark present from meeting report** (teacher confirms) fills the attendance sheet.

Env (optional; defaults are the real endpoints): `ZOOM_API_BASE`, `ZOOM_OAUTH_BASE`, `GOOGLE_OAUTH_AUTH_URL`,
`GOOGLE_OAUTH_TOKEN_URL`, `GOOGLE_OAUTH_REVOKE_URL`, `GOOGLE_CALENDAR_BASE`, `GOOGLE_DRIVE_BASE`, `GOOGLE_MEET_BASE`,
`GRAPH_BASE`, `MS_LOGIN_BASE`, `INTEGRATIONS_SWEEP_MS` (15 s), `INTEGRATIONS_RETRY_BASE_MS` (30 s), `INTEGRATIONS_POLL_BASE_MS`
(5 min), `INTEGRATIONS_IMPORT_DELAY_MIN` (5), `INTEGRATIONS_STALL_MS` (120 s), `ZOOM_WEBHOOK_TOLERANCE_S` (300),
`INTEGRATIONS_SCHEDULER` (`1` forces the sweep under NODE_ENV=test, `0` disables it).
Tests: `test/integrations.test.js` runs against the local mock `test/mocks/meeting-providers.js` (no accounts or internet needed).

**Limitations**
- Zoom: cloud recording and the participants report need a paid plan. All classes are hosted by the one `host_user`, and a
  licensed user can host only one meeting at a time, so parallel classes need more licences. Creating a meeting is not
  idempotent at Zoom: a crash at exactly the wrong moment can leave one unused meeting.
- Google Meet: recording needs a Workspace edition that includes it. Students outside the domain may have to be admitted
  ("Ask to join"). Participant names come without emails, so matching is by exact name.
- Teams: needs Microsoft 365 with Teams, the application access policy and a meeting policy that allows recording.
  Channel meetings are not covered.

## Account security: 2FA + sessions (§35, contract `../docs/ARCHITECTURE.md` §35)

Code: `src/modules/security/` (`totp.js` RFC 6238/4226 + base32 on `node:crypto`, `security.service.js` 2FA,
`sessions.service.js` tracked sessions, routes/controller/schemas) and `src/db/migrate-security.js` (tables `user_totp`,
`user_recovery_codes`, `twofa_challenges`, `sessions`; setting `require_2fa_roles`).

- **TOTP** (SHA1, 6 digits, 30 s, ±1 step; a step is accepted once — replay protection). Secret encrypted with
  `APP_ENCRYPTION_KEY` (AAD `totp:<userId>`), shown once at setup. 10 single-use recovery codes stored as HMAC-SHA256.
- **Login**: password OK + 2FA on → `{two_factor_required:true}` + `vid_2fa` challenge cookie (5 min, single use, max 5
  attempts) → `POST /auth/2fa/verify {code | recovery_code}` → session. 5 wrong codes / 15 min → 2FA locked 15 min (429);
  per-IP limiter `TWO_FACTOR_RATE_LIMIT`.
- **Endpoints**: `GET /auth/2fa/status`, `POST /auth/2fa/setup {password}`, `/enable {code}`, `/disable {password, code|recovery_code}`,
  `/recovery-codes {password, code}`, `/verify`; `GET /auth/sessions`, `DELETE /auth/sessions/:id`,
  `POST /auth/sessions/revoke-others`; admin (`users.update`) `GET /users/:id/sessions`, `DELETE /users/:id/sessions/:sessionId`,
  `POST /users/:id/sessions/revoke-all`; super admin `POST /users/:id/2fa/reset`; `GET /settings/security` (settings.manage),
  `PUT /settings/security {require_2fa_roles}` (super admin).
- **Policy**: roles in `require_2fa_roles` without 2FA get 403 `TWO_FACTOR_REQUIRED` everywhere except `GET /auth/me`,
  logout and the enrollment endpoints (`authenticateEnrollment`), and cannot open live rooms.
- **Sessions**: JWT carries `sid`; `authenticate` requires a live `sessions` row (not revoked/expired, same token_version).
  IP stored truncated (/24, /48), user agent as a summary only; `last_seen_at` refreshed at most once a minute. Tokens
  issued before this version (no `sid`) are rejected — everyone signs in once after upgrading. Live rooms drop revoked
  sessions on the next sweep.
- Lost phone: the user signs in with a recovery code, or a super admin uses **Users → Reset 2FA** (audited, ends sessions).

## Tests

```bash
export PATH="$HOME/.local/node/bin:$PATH"
cd backend && npm test
```

`node:test` + built-in `fetch`. Each file in `test/` boots the real app in-process on an ephemeral port with a fresh
temporary DB + uploads dir under `os.tmpdir()` (deleted afterwards) — it never touches `data/vidyora.db` or port 5000.
Covers auth incl. password reset, RBAC denials per role, teacher/student scoping, `BATCH_FULL`, classes
start/end/join window/attendance, the full test lifecycle (no answer leaks, autosave, negative marking, time limit,
one attempt), uploads (allowed/rejected/too large/permissions/path traversal), notifications + broadcast scope,
reports, progress, settings, enquiry conversion, free sessions, live role-permission edits and the v1→v2 migration.
v4 adds `live.test.js` (WebSocket admission: origin/cookie/suspended/not enrolled/window/kicked/locked/capacity, relay scoping,
chat persistence, host-only actions, start/end status, rate + size limits), `recordings.test.js` (chunk flow, uploads, Range,
access per role, quota, retention) and `youtube.test.js` (a local mock Google server: secret never returned, state + PKCE,
encrypted tokens, publish checklist, resumable upload retry/failure, refresh, revoke, public videos).
v3 adds `assignments.test.js`, `v3.test.js` (image doubts, .ics, reminders, profiles/avatars, CSV exports),
`ai.test.js` (a local mock of the Claude Messages API via `ANTHROPIC_BASE_URL` — never the real API: SSE deltas, request
shape, usage, refusal/max_tokens, error mapping, daily limit, disabled states), `security.test.js` (§25 + review fixes:
CSRF incl. multipart, headers, token revocation, lockout, data export/anonymize, PII, answer visibility, delete guards)
and `migration-v3.test.js` (v2 → v3 upgrade from `fixtures/make-v2-db.mjs`).
v5 adds `email.test.js` (outbox mode: RBAC, every mail kind, no enumeration, escaping, no passwords, test-mail rate limit,
purge), `email-smtp.test.js` (a tiny local SMTP server on `node:net`: delivery, AUTH, failures, credentials never exposed),
`email-prod.test.js` (production redaction of reset mails, `PUBLIC_ORIGIN` links, demo-password check) and
`bootstrap.test.js` (child processes with `NODE_ENV=production`: seed gating, `create-admin`, boot refusal).
§35 adds `security2fa.test.js` (RFC 6238 Appendix B + RFC 4226 vectors, enrollment, two-step login, challenge reuse/expiry,
replay, recovery codes single-use + regenerate, lockout, disable, policy enforcement incl. WebSocket, sessions incl. another
device / revoke-others / admin revoke / live-room drop, admin 2FA reset, RBAC, no secrets or codes in responses, audit or logs).

## Folder structure

```
backend/
├── package.json / .env.example / .env / .gitignore
├── data/                       SQLite file (vidyora.db, git-ignored)
├── uploads/                    uploaded files (git-ignored; created at startup; only served via GET /materials/:id/file)
├── test/                       npm test (node:test) — helpers.js boots an isolated server; fixtures/v1-schema.sql for the upgrade test
└── src/
    ├── server.js               runs migrations, starts HTTP server, graceful shutdown
    ├── app.js                  helmet/CSP, json(1mb), cookies, morgan, /api/v1, static website + portal, 404s
    ├── routes.js               mounts every module router under /api/v1, health, API 404
    ├── config/env.js           .env loading + zod validation, paths
    ├── db/
    │   ├── connection.js       DatabaseSync, FK on, WAL, transaction()
    │   ├── schema.sql          CREATE TABLE IF NOT EXISTS …
    │   ├── rbac.js             roles + permissions matrix (source of default grants)
    │   ├── migrate.js          idempotent migration (keeps admin edits to role permissions)
    │   ├── seed.js             demo data (dates relative to now, IST class times); seed-tests.js = demo MCQs
    │   ├── migrate-v3.js / seed-v3.js   v3 tables/columns/settings + demo assignments, teacher profiles
    │   ├── migrate-v4.js / seed-v4.js   v4 tables + demo recordings (fixtures/sample-lesson.webm)
    │   ├── migrate-v5.js / create-admin.js   v5 email_outbox · create/promote a super admin (CLI)
    │   └── reset.js            delete DB → migrate → seed
    ├── middleware/
    │   ├── authenticate.js     vid_token cookie → JWT → live session row (§35) → user + permissions reloaded from DB; suspended rejected; 2FA policy
    │   ├── requirePermission.js requirePermission(...keys) (super_admin implicit all)
    │   ├── validate.js         validate(zodSchema, 'body'|'query'|'params')
    │   ├── rateLimiters.js     login / register / enquiry / general API limits
    │   ├── errorHandler.js     ApiError + JSON/SQLite errors → contract error format
    │   └── notFound.js         API 404 JSON, page 404 → website/404.html
    ├── utils/                  ApiError, response helpers, pagination, audit logger, zod helpers, row-level scope helpers, sql helpers,
    │                           uploads (multer + type checks + safe paths), jitsi room links
    └── modules/<name>/         <name>.routes.js · .controller.js · .service.js · .schemas.js
        auth, users, roles, catalog, batches, classes, materials, doubts, enquiries, dashboard, student, audit,
        attendance, tests, notifications, reports (+ progress), settings
        live (REST + live.ws.js WebSocket signaling), recordings (+ storage, scheduler), youtube (+ Google client)
    routes-v3.js · health.js    v3 routers (calendar, profiles, assignments, exports, ai) · GET /health
    scheduler.js                class reminders + test auto-close (every 60 s, not in tests)
    middleware/security.js      request id, CSRF guard, per-area CSP/headers, log scrubbing
    realtime.js                 hooks for every app.listen() server: WebSocket, recordings scheduler, YouTube upload resume
    utils/crypto.js · jobs.js   AES-256-GCM secrets at rest · in-process job queue (YouTube uploads)
    utils/mailer.js · mailTemplates.js · bootstrap.js   v5 SMTP/outbox mailer · mail templates · demo-password boot check
    modules/email               v5 /email/status, /email/outbox, /email/test
    modules/security            §35 TOTP 2FA, recovery codes, login challenge, sessions, require_2fa_roles (db/migrate-security.js)
```

Layering: **routes** (auth + permission + validation middleware) → **controller** (HTTP + audit log) →
**service** (business rules, row-level checks, SQL). Services throw `ApiError`; the error handler formats it.

## Security notes

- JWT in httpOnly `vid_token` cookie (`SameSite=Lax`, `Secure` in production); permissions re-read from DB on every request.
- `super_admin` always has all permissions; its permission set cannot be edited.
- Only super_admin can create/modify/delete admin or super_admin users; nobody can change their own role/status or delete themselves; the last active super_admin cannot be demoted/suspended/deleted.
- Teachers are row-scoped to their own batches (and those batches' courses for materials/doubts); students to their active enrolments.
- Batches hold 1–6 students (DB CHECK + validation); enrolling beyond capacity → `409 BATCH_FULL`.
- Link fields (`url`, `meeting_url`, `recording_url`) accept only `http(s)://`, `/path` or `#` (no `javascript:`).
- Login: 10 failed attempts / 15 min per IP, plus a per-account lock (5 failures / 15 min → locked 15 min). `password_hash` is never returned.
- Sessions carry `token_version`: password change/reset, logout, suspension, role change and anonymize revoke all existing cookies.
- §35: every session is a `sessions` row (listable/revocable by the user and by admins); optional TOTP 2FA with recovery codes,
  replay protection and lockout; super admins can require 2FA per role.
- CSRF: state-changing `/api` requests need a same-origin `Origin`/`Referer` (403 `CSRF_REJECTED` otherwise).
- Password reset tokens: 32 random bytes, stored as SHA-256, single use, 30 min; forgot-password never reveals whether an account exists.
- Mail (v5): `SMTP_PASS` never logged/returned; reset links never logged, not stored in production; production mail links
  come from `PUBLIC_ORIGIN` (never the request `Host` header); user content in HTML mails is escaped.
- Uploads: extension allow-list + MIME must match + magic-byte sniffing, 25 MB limit (→ 400), server-generated file names,
  stored outside every static root, served only after a permission/enrolment check with path-traversal-safe resolution and `nosniff`.
- Tests: correct answers/explanations are never sent before submission; one attempt per student (DB UNIQUE); time limit enforced
  on the server (60 s grace; late submissions only score answers saved before the deadline).
- Notifications: users can only read/mark their own; teachers can broadcast only to their own batches.
