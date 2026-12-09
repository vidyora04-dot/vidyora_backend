# VIDYORA — Operations runbook

For whoever runs VIDYORA in production. Install/deploy steps are in **docs/DEPLOY.md**; the API contract is
**docs/ARCHITECTURE.md** (§34 covers the platform features used here); the HTTP API is described in **docs/openapi.yaml**.

Contents: 1 Logs & request ids · 2 Health & readiness · 3 Overload behaviour · 4 Backups & restore drill ·
5 Rotating secrets · 6 Incident checklist · 7 Capacity (measured) & when to move on · 8 Performance & chaos tests ·
9 Tunables

---

## 1. Logs and request ids

- The app writes **one JSON object per line** to stdout/stderr (`docker compose logs app`, or journald under systemd).
  Development prints readable one-liners instead (`LOG_FORMAT=pretty|json` overrides).
- Levels: `LOG_LEVEL=debug|info|warn|error|silent` (default `info`). `info` logs every request once:
  `{"time","level":"info","msg":"request","request_id","method","path","status","duration_ms","bytes","user_id"}`.
  Health probes log at `debug`; responses slower than `SLOW_REQUEST_MS` (1000) at `warn`; 5xx at `error`.
- **Never logged**: request bodies, query strings (reset tokens, OAuth codes), headers, cookies, passwords, JWTs,
  API keys, SMTP password, reset links. Every string passes `scrub()` (src/utils/logger.js) and keys named like
  password/token/secret/cookie/authorization/api_key/hash are replaced with `[redacted]`. Stack traces appear only in
  development logs and **never** in responses (500 → "Something went wrong").
- **Request ids**: every response carries `X-Request-Id`. A valid incoming id (from nginx: `$request_id`, 1–64 chars of
  `[A-Za-z0-9_.:-]`) is kept, otherwise a UUID is generated. Error bodies include it as `error.request_id`, so a user
  can quote it ("Error … reference abc-123"). All log lines written while handling that request carry the same id.

```bash
docker compose logs --since 1h app | grep '"request_id":"abc-123"'          # one request end to end
docker compose logs --since 1h app | grep '"level":"error"'                  # errors only
docker compose logs --since 10m app | grep '"msg":"request"' | grep -c '"status":5'   # 5xx count
docker compose logs --since 10m app | grep -E 'load shedding|circuit open|sqlite busy'
```

Useful events: `server listening`, `shutdown started/complete`, `load shedding on/off`, `circuit open/closed`
(`smtp`, `anthropic`, `google`), `sqlite busy`, `request deadline exceeded`, `uncaught exception — exiting`,
`scheduler tick failed`, `youtube uploads resumed`.

## 2. Health and readiness

| Endpoint | Meaning | Use for |
|---|---|---|
| `GET /api/v1/health` | Liveness: process up, DB answers `SELECT 1`. `{status:'ok', db, version, time}`; 503 `degraded` if the DB is unreachable. Shape unchanged since v1. | uptime monitors |
| `GET /api/v1/health/ready` | Readiness: DB **writable** (tiny upsert into `health_probe`), schema at the latest version (`PRAGMA user_version` ≥ 6), uploads dir writable. 200 `{status:'ready', checks:{db, migrations, uploads}}`, else 503 `not_ready` with the failing check. Also 503 while the process drains on SIGTERM. Never shed by the overload guard. | Docker healthcheck, load balancers, deploy scripts |

| `GET /api/v1/metrics` | Prometheus text for this instance (§34.6): `vidyora_http_requests_total{method,route,status}`, `vidyora_http_request_duration_seconds` (buckets incl. 0.3/0.5 s = the read/write targets), `nodejs_eventloop_lag_seconds`, heap/RSS, `vidyora_ws_sockets`, `vidyora_live_rooms`, `vidyora_jobs_queue_depth`, `vidyora_load_shed_requests_total{reason}`, `vidyora_circuit_breaker_state{name}` (0/1/2), `vidyora_db_size_bytes{file}`. Route **templates** only — no ids, URLs, emails or IPs. Only un-proxied loopback or `Bearer METRICS_TOKEN`; else 404; nginx denies it publicly. Never shed. | Prometheus/Grafana, ad-hoc `curl` on the host (docs/DEPLOY.md 14c) |

Graceful shutdown (SIGTERM/SIGINT, `docker stop`, `systemctl stop`): readiness → 503, schedulers stop, the server
stops accepting, live WebSockets are closed with **1001 "SERVER_SHUTDOWN"** (the portal reconnects), in-flight
requests, mails and background jobs drain for up to `SHUTDOWN_TIMEOUT_MS` (10 s), then `PRAGMA optimize`, DB close,
exit 0. Compose gives 20 s (`stop_grace_period`).

Crashes: an uncaught exception or unhandled promise rejection is logged (`uncaught exception — exiting`, with the
request id when known), the process drains as above and exits 1; Docker (`restart: unless-stopped`) or systemd
(`Restart=always`) starts it again in ~1–2 s. SQLite transactions are atomic, so a crash never leaves half a write.

## 3. Overload behaviour (what users see)

- **Load shedding** (`src/middleware/overload.js`, runs first on `/api`): every 250 ms it samples event-loop
  utilisation (ELU), event-loop delay p90 and heap use. When ELU > `SHED_ELU` (0.97), delay > `SHED_LAG_MS` (200 ms)
  or heap > `SHED_HEAP_RATIO` (85 %) for two windows in a row, the **admit probability** drops (×0.7 − 0.02 per
  500 ms, floor `SHED_MIN_ADMIT` 5 %); in calm windows it rises by 0.1 (back to 100 % within ~2.5 s). Rejected
  requests get **503 `OVERLOADED`** + `Retry-After` in well under a millisecond, so the server keeps serving roughly its
  capacity instead of queueing everyone into multi-second waits. Above `SHED_MAX_INFLIGHT` (400) API requests in flight,
  new ones are refused too. Always admitted: health/ready, logout, test-attempt start/answers/submit (exam answers are
  never dropped). Static website/portal files are never shed. Logs: `load shedding on` / `load shedding off` (with the
  number shed), not one line per rejected request.
- **Heavy work** (uploads/multipart, recording chunks, CSV/personal-data exports, AI messages): at most
  `MAX_CONCURRENT_HEAVY` (16) at once, shed earlier (half the lag threshold) and refused when the heap is above 90 % of
  the shed ratio.
- **Deadline**: a normal API request that has not answered after `REQUEST_DEADLINE_MS` (30 s) gets 503
  `SERVICE_UNAVAILABLE` (streams, uploads, exports, AI and `.ics` are exempt).
- **SQLite busy** (lock wait > `DB_BUSY_TIMEOUT_MS`, 5 s): 503 `SERVICE_UNAVAILABLE` + `Retry-After: 2`, never a 500.
- **Password hashing** runs on a worker pool (`PASSWORD_WORKERS`, default CPU−1, max 4); more than
  `PASSWORD_QUEUE_MAX` (256) queued logins → 503 `OVERLOADED`.
- **Outbound providers** (SMTP, Anthropic, Google/YouTube) have timeouts and circuit breakers: after 5 consecutive
  failures the circuit opens for 30–60 s and calls fail fast (mail rows are marked `failed`, AI answers
  `AI_UNAVAILABLE`, YouTube jobs retry later) instead of piling up.
- Bounded resources: JSON bodies 1 MB, uploads 25 MB (recording uploads per the recordings module), background job
  queue `JOBS_MAX_QUEUE` (1000), public cache 200 entries, live sockets/rooms (`LIVE_MAX_SOCKETS` 2000,
  `LIVE_MAX_ROOMS` 500), server timeouts (headers 20 s, request 300 s, keep-alive 65 s, idle socket 120 s).
- Portal behaviour (frontend): retry 503 `OVERLOADED`/`SERVICE_UNAVAILABLE` with backoff honouring `Retry-After`, show
  "High traffic — retrying…", keep test answers locally and resend.

## 4. Backups and the restore drill

What to back up (all three, off the server, encrypted):
1. the database — `scripts/backup-db.sh` (online, safe while running: `VACUUM INTO` + `integrity_check`, mode 600,
   newest 14 kept in `backend/backups/`; `BACKUP_DIR`, `BACKUP_KEEP` override);
2. `backend/uploads/` (materials, submissions, avatars, recordings) — e.g. `rsync -a` / restic;
3. `backend/.env` — **`APP_ENCRYPTION_KEY` is required to read stored secrets (YouTube/SMTP tokens). Losing it means
   reconnecting those services.**

Schedule (host cron, Docker):
```cron
15 2 * * * cd /opt/vidyora/vidyora_backend && docker compose exec -T app bash /app/scripts/backup-db.sh >> /var/log/vidyora-backup.log 2>&1
```

### Restore (tested — see "Drill" below)
```bash
docker compose stop app                                     # (all instances when scaled)
docker run --rm -v vidyora_data:/data -v "$PWD/backups":/b alpine \
  sh -c 'cp /data/vidyora.db /data/vidyora.db.before-restore; rm -f /data/vidyora.db-wal /data/vidyora.db-shm; \
         cp /b/vidyora-YYYYMMDDTHHMMSSZ.db /data/vidyora.db; chown 1000:1000 /data/vidyora.db; chmod 600 /data/vidyora.db'
docker compose up -d && curl -s http://127.0.0.1:5000/api/v1/health/ready    # migrations run on start; expect "ready"
```
Delete the `-wal`/`-shm` files of the old database before starting — they belong to the old file.

### Drill (run quarterly; last run recorded below)
Script used: start a server on a temp DB, write to it (10 parallel enquiries) while `scripts/backup-db.sh` runs, stop
it, restore the backup into a fresh directory (without `-wal`/`-shm`), start a server on the restored file and check.

| Date | DB | Backup | Result |
|---|---|---|---|
| 2026-12-09 | demo seed (0.5 MB), server running + writing during the backup | < 1 s, mode 600, integrity ok | restored counts = source (+ the notifications written during the backup), `/health/ready` 200 with all checks ok, admin login 200, `integrity_check` ok after restart |
| 2026-12-09 | perf seed (11 MB: 2 000 students, 50 000 notifications) | 0.28 s, 10.6 MB | integrity ok |

Repeat the drill on a copy of the real backup (never on the live volume): restore into a temp folder, start one
instance on it with `DB_PATH=… PORT=5162`, open `/api/v1/health/ready`, log in, spot-check a few records, delete it.
Also restore one uploaded file from the uploads backup and open it in the portal.

## 5. Rotating secrets

| Secret | How | Effect |
|---|---|---|
| `JWT_SECRET` | `openssl rand -hex 48` → `backend/.env`, restart all instances | every session ends (users log in again). Do it after any suspected leak. |
| `APP_ENCRYPTION_KEY` | **Do not just replace it**: secrets stored with the old key become unreadable. Disconnect YouTube (portal → YouTube → Disconnect), set the new key, restart, reconnect. | stored OAuth tokens re-encrypted by reconnecting |
| `SMTP_PASS` | change at the provider, update `.env`, restart; Portal → Email → send a test | — |
| `ANTHROPIC_API_KEY` | create a new key in the Console, update `.env`, restart, revoke the old key | — |
| Google OAuth client secret | rotate in Google Cloud, update `.env`, restart, reconnect YouTube | — |
| Admin passwords | each admin changes it (Profile) — this ends their other sessions; super admin can reset others | — |
| TURN credentials | update `deploy/coturn/turnserver.conf` + `ICE_SERVERS`, restart coturn + app | — |

After any rotation: `docker compose up -d`, check `/api/v1/health/ready`, log in, and grep logs for `error`.

## 6. Incident checklist

1. **Scope**: `curl /api/v1/health/ready` on every instance; `docker compose ps`; nginx error log; is it all users or
   one page? Get a `request_id` from a user's error message.
2. **Logs**: `grep` that request id; look for `load shedding on`, `circuit open`, `sqlite busy`, `uncaught exception`,
   `request deadline exceeded`, restarts (`server listening` lines).
3. **Overload** (many 503 `OVERLOADED`): check CPU (`docker stats`), the number of logins (login storms are the most
   expensive request: bcrypt), and whether one endpoint dominates (`grep '"msg":"request"' | jq .path | sort | uniq -c`).
   Mitigate: scale to 4 instances (DEPLOY.md 14b), lower nginx `limit_req` rates, raise `SHED_LAG_MS` only if latency
   is acceptable.
4. **Database**: `sqlite busy` warnings → a long transaction or a backup holding locks; `integrity_check` from a copy
   (`scripts/backup-db.sh` runs it). Disk full → free space first (recordings are the big consumer).
5. **Provider down** (mail/AI/YouTube): circuits open and the rest of the platform keeps working; nothing to do but
   watch for `circuit closed`.
6. **Security incident**: rotate `JWT_SECRET` (logs everyone out), review `audit_logs` (Portal → Audit), rotate the
   affected provider secrets, take a backup for forensics before changes.
7. **Recover**: restart (`docker compose restart app`) is safe at any time (graceful drain); restore from backup only
   for data loss/corruption (§4).
8. **Afterwards**: write down timeline, request ids, cause, fix; add a test.

## 7. Capacity (measured) and when to move on

**Test machine** (measured 2026-12-09, all runs below): `sysctl hw.model` = MacBookPro11,4, Intel Core i7-4770HQ
@ 2.20 GHz (Haswell, 2013: 4 cores / `hw.ncpu` 8 threads), `hw.memsize` 17179869184 (16 GB), macOS 12, Node 22.23.
Load generator, TCP proxy and all server processes ran on that one laptop. It was **shared** with other work (Chrome,
browser E2E suites, other test runs): the 1-min load average was 3.4–4.0 before each run and rose to 6–10 during
some. Absolute numbers are therefore pessimistic and noisy (±5 percentage points of shed rate between identical runs);
a dedicated modern vCPU is roughly 1.5–2× faster per core than this 2.2 GHz Haswell.

**Targets** (§34 model: 10 000 users arriving in 60 s, 1 s think time ≈ 930 requests/s at peak): reads p95 < 300 ms,
writes p95 < 500 ms, no 5xx other than 503 `OVERLOADED`.

| Run | Served | Shed (503 OVERLOADED) | Read p95 / p99 | Write p95 / p99 | Login p95 | Non-503 5xx | Verdict |
|---|---|---|---|---|---|---|---|
| 1 instance (before this pass) | 64 804 req, 930 rps offered | **52 %** | 150 / 226 ms | 146 / 199 ms | 314 ms | 0 | fail (shedding) |
| 1 instance (after: statement cache, doubt query, settings memo) | 65 284 req, 939 rps offered | **28 %** | 74 / 114 ms | 74 / 110 ms | 211 ms | 0 | latency ✔, capacity ✘ |
| 1 instance, `SHED_DISABLED=1` (raw) | ~620 rps max | – | 9–12 **s** (queueing) | ~9–10 s | – | 0 | shows why shedding exists |
| 4 instances, exact shared store per request | 63 116 req, 915 rps | 8.9 % | 187 / 317 ms | 191 / 331 ms | 458 ms | 0 | ✔ latency, some shedding |
| **4 instances, default (batched shared store)** | 65 043 req, 928 rps | **4.2 %** | **46 / 103 ms** | **50 / 110 ms** | 299 ms | **0** | **✔ (closest to target)** |
| 4 instances, `RATE_LIMIT_STORE=memory` (host load rose to 8.3) | 62 183 req, 899 rps | 10.2 % | 157 / 279 ms | 161 / 297 ms | 447 ms | 0 | noise of the shared host |

Writes (exam answers) are never shed. Admitted requests meet the latency targets in every run; what the laptop cannot
do is serve 100 % of the 1× model from ONE Node process: the main thread saturates at ≈ 650–700 served requests/s
(≈ 1.4–1.6 ms CPU per request on this CPU), and the shedder then rejects the excess in < 1 ms instead of letting
latency grow to 10 s. With 4 instances (≈ 50–85 % CPU each) the model passes with a few % shed, caused by host-wide CPU
stalls (all 4 instances report event-loop utilisation 1.0 at the same moment while < 3 requests are in flight).

**Capacity statement.**
- One instance on this class of CPU: ≈ 650–700 req/s ≈ **7 000 active users/min** of this session mix at full
  service; 10 000 users/min are absorbed with ~30 % fast 503s (clients retry after `Retry-After: 2`).
- **10 000 users/min: a single VPS with 4 dedicated vCPU / 8 GB RAM / NVMe**, running `docker compose --profile scale`
  (primary + 3 workers, `RATE_LIMIT_INSTANCES=4`). Prefer **8 vCPU / 16 GB** if live classes (WebSocket signaling,
  recordings) run at the same time as the peak, or when the CPUs are shared/burstable. Memory per instance stayed
  < 300 MB RSS; the seeded DB is ≈ 11 MB.
- Headroom signals (GET `/api/v1/metrics`): `vidyora_load_shed_requests_total` rising at normal traffic,
  `nodejs_eventloop_utilization` > 0.8 sustained, p95 bucket of `vidyora_http_request_duration_seconds` above
  0.3 s (reads) / 0.5 s (writes).

**When to move on (Postgres + Redis + SFU).**
- **PostgreSQL** when one host is no longer enough (more than ~8 vCPU of app work ≈ 25–30k users/min of this mix), when
  you need a second host for availability, when the write rate passes ~1 000 commits/s sustained (SQLite serialises
  writers; contention shows as `sqlite busy` warnings and event-loop lag), or the DB grows past ~10–20 GB.
- **Redis** at the same time: shared rate limits, public cache and job queue across hosts (today: the SQLite
  `rate_limits` table, per-process caches and a primary-only job runner), and a pub/sub so live-room state is not tied
  to one instance (today: nginx `hash $class_id consistent`).
- **SFU** (mediasoup/LiveKit/Jitsi) as soon as live classes regularly exceed ~6–8 video participants or several
  rooms run at once: VIDYORA Live is peer-to-peer mesh (server only relays signaling), so the limit is each
  participant's uplink, not the server.

## 8. Performance, stress and chaos tests

```bash
cd backend
node perf/load.mjs                    # §34 target model: 10 000 VUs over 60 s, temp-seeded DB, prints p50/p95/p99, RPS, CPU
node perf/load.mjs --compare          # same, without then with the v6 indexes
node perf/load.mjs --instances 4      # 1 primary + 3 workers behind a round-robin proxy (RATE_LIMIT_INSTANCES=4 → shared store)
node perf/stress.mjs --soak 180       # 1×→10× ramp, recovery, soak, kill -9 chaos; asserts no crash / no non-503 5xx / integrity
```
They seed a throw-away database (`perf/seed.mjs`: 2 000 students, 300 batches, 5 000 classes, 50 000 notifications …),
start `node src/server.js` in production mode on ports 5161–5169 and never touch port 5000 or `backend/data/vidyora.db`.
Signed-in users use pre-signed session cookies (like returning users); 10 % log in with a password. Each virtual user
gets its own `X-Forwarded-For` address (as behind nginx).

**Results 2026-12-09** (machine and caveats in §7). Seed: 2 073 users, 306 batches, 5 022 classes, 50 014
notifications, 2 400 doubts, 304 tests / 3 028 questions, 1 200 in-progress attempts.

`node perf/load.mjs` (1 instance) and `--instances 4`: see the table in §7.

`node perf/stress.mjs --soak 180` (1 instance, production mode):

| Phase | Result |
|---|---|
| Baseline probe (`GET /student/dashboard`, idle) | p50 5 ms, p95 17 ms |
| Ramp 1× → 3× → 5× → 10× (167 → 1 667 new sessions/s, 20 s each) | 148 191 requests; 108 475 shed (503 `OVERLOADED`), **0 other 5xx**, process alive, RSS max 301 MB. Served ≈ 450–650 rps at every stage (goodput stays at capacity). Admitted requests queue in TCP/socket buffers at 5–10× (p95 8–11 s), 1 103 generator sockets timed out/aborted — that is the overload behaviour, not errors. Probe during load: p50 148 ms, p95 407 ms. |
| Recovery after load stops | **3.8 s** to probes back under 100 ms, every probe 200 |
| Soak 180 s at 1× (167 sessions/s) | 195 272 requests (1 034 rps offered), 0 non-503 5xx, 39 % shed (host load 4–7). Admitted: read p95 125 ms / p99 314 ms, write p95 118 ms / p99 307 ms, login p95 268 ms. RSS first quarter 268 MB → last quarter 292 MB (stable: check passes; no growth trend) |
| Chaos: `kill -9` under 3× load, restart | ready again in **1.4 s**; interrupted YouTube upload (row `uploading`) resumed by the primary; `PRAGMA integrity_check` = **ok** |

All checks: `stress_process_alive`, `stress_no_5xx_except_overloaded`, `stress_recovered`, `soak_process_alive`,
`soak_no_5xx_except_overloaded`, `soak_memory_stable`, `chaos_ready_after_restart`, `chaos_jobs_resumed`,
`integrity_check` → all **true**.

Profiling (`node --cpu-prof`, 10k-VU model, shedding off) — biggest costs after this pass, for the module owners:
1. Per-request auth reload: `loadAuthUser` (src/modules/auth/auth.service.js:28) + `permissionsForRole` (:16) ≈ 10 %
   of main-thread CPU — 2 queries + a 30–96-element Set on EVERY authenticated request. A per-role permission cache
   (invalidated on role edits) would remove most of it.
2. `classesFor` (src/modules/student/student.service.js:42) ≈ 3.5 % — `datetime(starts_at, '+N minutes')` computed per
   row; storing `ends_at` (indexed) would make it an index range.
3. `queryMaterials` (src/modules/materials/materials.service.js:39) ≈ 2.4 %, `studentTest`
   (src/modules/tests/tests.service.js:305) ≈ 2 %, notifications `list` (src/modules/notifications/notifications.service.js:45) ≈ 2 %.
Fixed in this pass: prepared-statement cache (all modules; `db.prepare` re-parsed SQL every call), teacher doubt list
(src/modules/doubts/doubts.service.js:34, full scan → index; 4.1 → 0.23 ms per page), per-request settings memo
(`meetingProvider()` once per class row), public cache no longer flushed by exam answers, batched API rate-limit store.

## 9. Tunables (env, all optional)

| Variable | Default | Purpose |
|---|---|---|
| `LOG_LEVEL` / `LOG_FORMAT` | `info` / json (pretty in dev) | logging |
| `SLOW_REQUEST_MS` | 1000 | slow-request warning |
| `SHED_ELU` / `SHED_LAG_MS` / `SHED_MAX_INFLIGHT` / `SHED_HEAP_RATIO` / `SHED_MIN_ADMIT` | 0.97 / 200 / 400 / 0.85 / 0.05 | load shedding |
| `MAX_CONCURRENT_HEAVY` | 16 | concurrent uploads/exports/AI/recording chunks per instance |
| `REQUEST_DEADLINE_MS` | 30000 | per-request deadline (normal API requests) |
| `SHED_DISABLED` | 0 | benchmarks only |
| `HEADERS_TIMEOUT_MS` / `REQUEST_TIMEOUT_MS` / `KEEP_ALIVE_TIMEOUT_MS` / `SOCKET_IDLE_TIMEOUT_MS` | 20 s / 300 s / 65 s / 120 s | HTTP server timeouts |
| `SHUTDOWN_TIMEOUT_MS` | 10000 | drain budget |
| `DB_BUSY_TIMEOUT_MS` | 5000 | SQLite lock wait |
| `PASSWORD_WORKERS` / `PASSWORD_QUEUE_MAX` | CPU−1 (≤4) / 256 | bcrypt worker pool |
| `PUBLIC_CACHE_TTL_MS` | 30000 | in-process cache for `/api/v1/public/*` |
| `JOBS_MAX_QUEUE` | 1000 | background job queue bound |
| `SMTP_CIRCUIT_FAILURES` / `AI_CIRCUIT_FAILURES` / `GOOGLE_CIRCUIT_FAILURES` | 5 | circuit breakers |
| `INSTANCE_ROLE` / `INSTANCE_ID` | `primary` / – | multi-instance (only one primary) |
| `RATE_LIMIT_INSTANCES` | 1 | number of instances sharing the DB; > 1 switches the default store to `sqlite` |
| `RATE_LIMIT_STORE` | `sqlite` if instances > 1, else `memory` | `sqlite` = one exact shared budget (one UPSERT per limited request); `memory` with N instances = each enforces 1/N |
| `METRICS_TOKEN` | – | Bearer token (≥ 16 chars) for `GET /api/v1/metrics` from non-loopback scrapers (Docker host, Prometheus container) |
| `YOUTUBE_PICKUP_MS` | 15000 | primary polls for uploads queued through a worker |
| `RATE_LIMIT_FLUSH_MS` | 1000 | shared store of the global API limiter: deltas merged into the DB once per interval per instance |
| `STMT_CACHE_SIZE` | 500 | prepared-statement LRU (0 disables) |
| `DOCS_PUBLIC` | 0 | serve `/api/v1/openapi.yaml` in production |
