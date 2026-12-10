# VIDYORA — browser end-to-end tests (`qa/`)

A separate package that drives the **installed Google Chrome** (headless, via `puppeteer-core`) through the
real website and portal, for every role, against an **isolated** server. It never touches the dev server on
port 5000 or `backend/data/vidyora.db`.

## Run

```bash
export PATH="$HOME/.local/node/bin:$PATH"
cd ~/Desktop/vidyora/qa
npm install          # first time only (puppeteer-core, no browser download)
npm run e2e
```

Also run the backend unit/API suite: `cd ../backend && npm test`.

What `npm run e2e` does (`run-e2e.js`):

1. creates a temp dir with its own `DB_PATH` + `UPLOADS_DIR` (`$TMPDIR/vidyora-e2e-*`),
2. resets + seeds that DB with `backend/src/db/reset.js` (demo data, password `Vidyora@123`),
3. starts `backend/src/server.js` on a **free port picked automatically** (or `E2E_PORT`) (`NODE_ENV=test`, its own `JWT_SECRET`),
4. runs the specs in order in one headless Chrome (each role in its own browser context); `ai.js` starts a second
   isolated server (own DB, mock Claude API) through `ctx.startServer(name, env)` + `ctx.forServer(srv)`,
5. stops the server and deletes the temp dir. Exit code is non-zero if any test failed.

Options (env vars):

| Var | Default | Meaning |
|---|---|---|
| `E2E_PORT` | a free port (OS-assigned) | server port (5000 is refused); parallel runs never collide. Set `E2E_ARTIFACTS` per run too |
| `CHROME_PATH` | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` | browser binary |
| `E2E_ONLY` | all | comma list of specs, e.g. `E2E_ONLY=website,auth` |
| `E2E_HEADFUL` | – | `1` shows the browser |
| `E2E_ARTIFACTS` | `qa/artifacts` | screenshots (`FAIL-*.png` on failure), `server.log`, `results.json` |
| `E2E_KEEP` | – | `1` keeps the temp DB/uploads dir |

## Specs (`specs/`, run in this order — later specs reuse data created by earlier ones)

| Spec | Covers |
|---|---|
| `website.js` | every public page at 360 px + 1280 px (no console errors, no horizontal scroll, h1/title), 404, desktop nav, mobile menu (open/Escape/navigate), catalog filter, course detail + unknown slug, demo form (validation, `?course=` preselect, phone normalisation), contact form, free-session seat reservation, teacher profiles (real API + intercepted fixtures: filter, read more, error/retry, empty, home/landing use), free videos click-to-load facade (no third-party request before play), PWA manifest/icons, no third-party requests on load, every internal link → 200. Tolerates 404s from `/public/teachers` / `/public/videos` only while the backend lacks them |
| `auth.js` | register (mismatch + duplicate errors), login per role → correct home, wrong password, logout, protected page → `login?next=` → back, open-redirect guard, 403 page, forgot → dev reset link → reset (single-use, no enumeration), suspended user blocked, `/portal/` redirect |
| `superadmin.js` | roles matrix (super_admin locked), revoke `enquiries.read` from admin → menu item gone + 403 page + 403 API → restore, admin read-only matrix, site settings (validation, save, persisted) → website footer + contact page, audit log |
| `admin.js` | dashboard tiles = API counts, users create/edit/duplicate/suspend (live session kicked)/activate/reset password/progress drawer, courses CRUD + subjects + visibility, batches create/edit/enrol to 6/`BATCH_FULL`/remove/progress tab, classes (auto Jitsi link, start, attendance, end), materials link + PDF upload + open/download, enquiries status + convert (temp password logs in), announcement → student bell, reports charts + period switch, delete user (super admin only) |
| `teacher.js` | dashboard, only own batches (UI + API), classes start/attendance/end, PDF upload (view-only), test create → 3 questions (validation) → publish, answer a doubt, results view, batch announcement |
| `student.js` | dashboard, courses, timetable join inside the window (meeting link + attendance recorded), materials open/download/view-only (403), doubt → teacher answers → student sees answer + bell, full test (answer, autosave, reload + other-device resume, submit → 3/12 with −1 negative marking, review with correct answers + explanations), teacher results, progress, attendance, profile edit, change password, notifications read/read-all |
| `v3.js` | assignment with attachment → publish → student submits text + image (picker preview) → teacher grades → student sees marks + feedback, grades CSV; doubt with photo → teacher answers with PDF → student opens it; AI assistant disabled state (isolated server has no API key); `.ics` links (student + teacher); avatar upload → top bar → remove |
| `v3more.js` | assignment late rule (no-late → Missed + 409, late allowed → "Late"), return for rework → resubmit with file → grade → grades CSV content (BOM, formula-safe); tests `answers_visibility: after_close` on the result page before/after the teacher closes the test; teacher avatar + public profile on website `/teachers` (no email/phone, student avatars not public); `.ics` contents; PWA manifest + service worker controls `/portal/` and never caches `/api/`; password change signs out other browsers; CSRF (cross-origin / missing Origin / multipart → 403 `CSRF_REJECTED`); "Download my data" export; admin **Anonymize** |
| `portal.js` | every portal page of every role at 360 px + 1280 px: heading, no console errors, no stuck skeleton / error state, no horizontal scroll; mobile sidebar |
| `live.js` | VIDYORA Live with a **second Chrome** launched with `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream` (teacher + student contexts): pre-join with blocked permissions, teacher Start → live room, student Join from the timetable → same tab, video both ways (dimensions + advancing frames), attendance, no emails in the student room, chat (escaped, timestamps), hand raise, host mute, whiteboard sync + "show to everyone", screen share, 15 s recording (REC + notice for the student) → chunks → ready → plays in `recording.html` at 1280×720, phone layout, End class for everyone. Earlier specs switch `meeting_provider` to `jitsi` for the v2 Jitsi tests; this spec sets it back to `vidyora_live` |
| `recordings.js` | v4 pages of super admin / teacher / student at 360 + 1280 px, admin upload (`fixtures/sample-lesson.webm`) → edit → YouTube publish checklist gating + not-connected message → paste YouTube link → external link (javascript: refused) → delete, teacher list, student library search → player plays + local progress, YouTube setup (redirect URI, write-only secret, connect link, 403 for admin) |
| `ai.js` | starts a **second isolated server** with `ANTHROPIC_API_KEY` + `ANTHROPIC_BASE_URL` pointing at an in-spec mock of the Claude Messages API and **without** `DEV_RESET_LINKS`: streamed answer renders progressively (Stop visible), "AI-generated" label, HTML escaped, refusal replaced by `done.content`, "Ask my teacher" → teacher doubt, admin daily limit → limit message + 429, admin switch-off → disabled state, key never in responses/log/storage; forgot-password shows no link and logs none; login lockout after 5 failures |
| `security.js` | data-leak sweep: every student page as two students (no other student's email/phone in any API response or DOM), teacher pages (only own-batch contacts), public site + public API (no user contacts, meeting links, file paths), every protected file URL (materials, assignment attachments, submissions, doubt files, recordings) refused for logged-out / non-enrolled / other students, file response headers, framing headers, httpOnly cookie, no JWT/secrets in web storage or frontend bundles, server log free of passwords/tokens/cookies/reset links |
| `production-ready.js` | go-live A-to-Z on its **own NODE_ENV=production server** (port 5221–5229 or `E2E_PROD_PORT`, temp DB, catalogue-only seed): `npm run create-admin` (weak/demo password refused), prod headers/cookie flags/no API docs/no source-or-DB exposure, sitemap+robots consistency + `set-site-origin` dry run, every page of every role on an empty DB @1280/375, settings (contact, live/recording, 2FA policy, email outbox test, AI off, YouTube secret write-only + encrypted at rest), users (create admin/teacher/7 students, edit, suspend, reset, sessions), roles toggle, batch 6-seat cap + 7th refused, VIDYORA Live + external-link classes, reschedule, cancel, materials, MCQ test (−1, after-close answers), assignments (return/resubmit/grade/late), doubt with image, announcements + notifications, live class with fake-media Chrome (video, chat, hand, mute, whiteboard, lock, kick, consent recording → student playback + Range 206), recordings upload/delete, CSV exports, audit, system health, avatar, 2FA TOTP + recovery code, password change + session revoke, forgot/reset (reset body never stored in production), self-registration, demo form → convert, PWA, logout everywhere, server log clean. Run alone: `E2E_ONLY=production-ready npm run e2e` |
| `security2fa.js` | §35 account security: enable TOTP 2FA from Profile (QR svg decoded with `BarcodeDetector` when available, setup key, wrong code inline, 10 recovery codes), sign-in second step with TOTP (computed with `node:crypto`, honouring replay protection) and with a recovery code, sessions list (this device, revoke another device, sign out others, revoke this device), user-agent rendered as text, admin Sessions modal + super-admin Reset 2FA, role policy (Settings → Security → forced enrollment on `security-setup.html` → teacher dashboard; 403 `TWO_FACTOR_REQUIRED`); restores `require_2fa_roles` at the end |

Popups (`window.open`, `target="_blank"`) are captured in the page instead of opening real tabs, so the
suite never needs the internet (Jitsi links are asserted, not loaded).

## Layout

```
qa/
├── package.json      npm run e2e
├── run-e2e.js        isolated server + browser + runner + summary
├── lib/harness.js    tiny test harness + helpers (fill, tap, clickInRow, waitText, waitToast, istInput, pageFetch…)
├── fixtures/         sample-notes.pdf, photo.png, sample-lesson.webm (upload tests)
└── specs/            one file per area (see above)
```

Writing a test: `await suite.test('name', async () => { … })` inside a spec; use `ctx.session('admin')` for a
logged-in page (own cookies), `ctx.goto(page, '/portal/…')`, and the helpers in `lib/harness.js`. Call
`noErrors(page, [EXPECTED_HTTP])` at the end to fail on console errors. Use `ctx.ApiClient` only to verify
results or to prepare data a spec needs when run alone — never instead of the UI step being tested.
