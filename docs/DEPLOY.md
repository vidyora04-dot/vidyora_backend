# Deploying VIDYORA to a server

This guide puts VIDYORA on the internet on one Linux server (a "VPS"), with HTTPS, email, live classes and backups.
It is written step by step. Copy the commands one block at a time.

```
Internet ──HTTPS 443──> nginx (on the server, Let's Encrypt certificate)
                          └──> 127.0.0.1:5000 ──> Docker container "app"
                                                   ├─ API      /api/v1/*   (+ WebSocket /api/v1/live/ws)
                                                   ├─ website  /
                                                   └─ portal   /portal/
                                                   volumes: vidyora_data (database), vidyora_uploads (files, recordings)
Optional: coturn (TURN server) on UDP/TCP 3478 for live classes behind strict networks.
```

Files used (all in the **vidyora_backend** repo):

| File | What it is |
|---|---|
| `Dockerfile` | Builds one image: API server + website + portal. Runs as a non-root user. |
| `docker-compose.yml` | Starts the app (and, optionally, the TURN server). |
| `deploy/nginx.conf` | nginx site: HTTPS, WebSocket for live classes, big uploads for recordings. |
| `deploy/coturn/turnserver.conf` | Example TURN server settings. |
| `backend/.env.example` | All settings, with comments. You copy it to `backend/.env`. |
| `scripts/backup-db.sh` | Safe database backup (works while the server is running). |

---

## 1. What you need

- A VPS with **Ubuntu 22.04 or 24.04**, at least 2 CPU, 4 GB RAM, and enough disk for recordings
  (a 1-hour recorded class is roughly 300 MB–1 GB; the default recording quota is 50 GB).
- A **domain name**, for example `vidyora.example.com`. Below, replace `vidyora.example.com` with yours everywhere.
- An **email (SMTP) account** for sending mails (password reset, welcome, enquiry alerts). Any provider works:
  Google Workspace, Zoho, Amazon SES, Brevo, Mailgun, your hosting company…
- Optional: a second name for the TURN server, e.g. `turn.vidyora.example.com` (can be the same server).

## 2. Point the domain to the server

At your domain provider, create DNS records:

| Type | Name | Value |
|---|---|---|
| A | `vidyora.example.com` | the server's public IPv4 address |
| A | `www.vidyora.example.com` | the same IP (optional; nginx redirects it) |
| A | `turn.vidyora.example.com` | the same IP (optional, only for TURN) |

Wait until `ping vidyora.example.com` shows your server's IP (can take a few minutes up to a few hours).

## 3. Prepare the server

Log in as a user with `sudo` rights (`ssh you@SERVER_IP`), then:

```bash
sudo apt update && sudo apt -y upgrade
sudo apt -y install ca-certificates curl git nginx certbot python3-certbot-nginx ufw

# Firewall: SSH, HTTP, HTTPS (+ TURN ports, only if you use TURN — see step 10)
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

Install Docker (official packages):

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"    # then log out and log in again, so you can run docker without sudo
docker --version && docker compose version
```

> Port 5000 is **not** opened in the firewall. The app only listens on `127.0.0.1:5000`; only nginx can reach it.

## 4. Get the code

Both repos go side by side in one folder:

```bash
sudo mkdir -p /opt/vidyora && sudo chown "$USER": /opt/vidyora
cd /opt/vidyora
git clone https://github.com/vidyora04-dot/vidyora_backend.git
git clone https://github.com/vidyora04-dot/vidyora_frontend.git
cd vidyora_backend
```

All further commands run in `/opt/vidyora/vidyora_backend` unless said otherwise.

**Set your domain in the website's SEO links.** The public pages contain canonical / social-preview links and a
`sitemap.xml` / `robots.txt` that point to `http://localhost:5000`. Set them to your domain with
`scripts/set-site-origin.mjs` (Node, no dependencies; it detects whatever origin is currently there, so it is safe to run
again after every update or to change the domain later). Best done once in the source and committed, so it survives updates:

```bash
cd /opt/vidyora/vidyora_backend
node scripts/set-site-origin.mjs https://vidyora.example.com ../vidyora_frontend/website --dry-run   # preview
node scripts/set-site-origin.mjs https://vidyora.example.com ../vidyora_frontend/website
```

Without the folder argument it uses `website/` next to `scripts/` (the workspace) or `../vidyora_frontend/website`.
`node scripts/set-site-origin.mjs --show` prints the origin currently in use.

## 5. Settings: `backend/.env`

```bash
cp backend/.env.example backend/.env
chmod 600 backend/.env
openssl rand -hex 48    # -> use as JWT_SECRET
openssl rand -hex 32    # -> use as APP_ENCRYPTION_KEY
nano backend/.env
```

Checklist — set these:

| Setting | Value | Why |
|---|---|---|
| `JWT_SECRET` | output of `openssl rand -hex 48` | Signs login sessions. The server refuses the example value. |
| `APP_ENCRYPTION_KEY` | output of `openssl rand -hex 32` | Encrypts YouTube secrets/tokens. **Required in production.** Keep a copy with your backups — if it is lost, stored YouTube secrets cannot be read (you would reconnect YouTube). |
| `PUBLIC_ORIGIN` | `https://vidyora.example.com` | Used in email links (password reset), the YouTube redirect URI and the live-class WebSocket check. No trailing `/`. |
| `ALLOWED_ORIGINS` | leave empty | Only needed if the portal must accept requests from another origin. nginx already redirects `www.` to the main domain. |
| `SMTP_HOST` | e.g. `smtp.zoho.in` | Without it, mails are not sent — they are only stored in the portal's Email outbox. |
| `SMTP_PORT` | `587` (or `465`) | |
| `SMTP_SECURE` | `0` for port 587 (STARTTLS), `1` for port 465 | |
| `SMTP_USER` / `SMTP_PASS` | your SMTP login | Never shown in the portal or logs. |
| `MAIL_FROM` | `"VIDYORA <no-reply@vidyora.example.com>"` | Sender shown to users. Use an address your SMTP provider allows (set up SPF/DKIM at the provider). |
| `ICE_SERVERS` | see step 10 | STUN/TURN for live classes over the internet. |
| `ANTHROPIC_API_KEY` | optional | Turns on the AI study assistant. |

Leave `PORT`, `NODE_ENV`, `DB_PATH`, `UPLOADS_DIR` and `TRUST_PROXY` as they are — `docker-compose.yml` sets the right
values for the container (`NODE_ENV=production`, `TRUST_PROXY=loopback,uniquelocal` so the app trusts nginx's
`X-Forwarded-*` headers, and data paths on the volumes).

Never set `DEV_RESET_LINKS`, `DEV_ERRORS`, `SEED_DEMO` or `ALLOW_DEMO_ACCOUNTS` on a real server.

> Docker Compose reads this file too. If a value contains a `$` sign (for example an SMTP password), write it as `$$`.

## 6. Build and start

```bash
mkdir -p backups && sudo chown 1000:1000 backups   # backup folder, writable by the app user (uid 1000)
docker compose up -d --build
docker compose ps                                  # "app" should become "healthy" after ~20 s
curl -s http://127.0.0.1:5000/api/v1/health        # {"status":"ok",...}
```

The build uses this repo as the main build context and `../vidyora_frontend` as the extra build context
`frontend` (see `additional_contexts` in `docker-compose.yml`) — so the image contains backend + website + portal.
If your frontend checkout is elsewhere: `FRONTEND_DIR=/path/to/vidyora_frontend docker compose up -d --build`.

## 7. First start: course catalogue and the first super admin

A production database never gets demo accounts. Create the course catalogue once, then your own super admin:

```bash
docker compose exec app npm run seed
docker compose exec app npm run create-admin -- --email you@your-school.in --name "Your Name"
```

`create-admin` asks for the password without showing it (at least 8 characters, with a letter and a number).
It prints no password. You can run it again later to reset the super admin's password.

> If you ever copied a database that has the demo accounts (password `Vidyora@123`), the server refuses to start in
> production until those accounts are removed or their passwords changed.

## 8. HTTPS with Let's Encrypt

Get the certificate (nginx is still running its default page at this point):

```bash
sudo certbot certonly --nginx -d vidyora.example.com -d www.vidyora.example.com \
  --agree-tos -m you@your-school.in --no-eff-email
```

(No `www` record? Drop `-d www.vidyora.example.com` and delete the `www` server block from the nginx file below.)

Install the VIDYORA nginx site:

```bash
sudo cp deploy/nginx.conf /etc/nginx/sites-available/vidyora
sudo sed -i 's/vidyora.example.com/YOUR.DOMAIN/g' /etc/nginx/sites-available/vidyora   # your real domain
sudo mkdir -p /var/www/certbot
sudo ln -sf /etc/nginx/sites-available/vidyora /etc/nginx/sites-enabled/vidyora
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

Open `https://vidyora.example.com/` and `https://vidyora.example.com/portal/login.html`, log in as the super admin.

Certificates renew automatically (`certbot.timer`). Test once: `sudo certbot renew --dry-run`.

What the nginx file does: redirects HTTP → HTTPS and `www` → main domain; forwards the WebSocket for live classes
(`/api/v1/live/ws`, 1-hour timeout); allows recording uploads up to ~2 GB on `/api/v1/recordings/` without buffering;
32 MB for other requests; does not log query strings (they can carry reset tokens).

## 9. Email

In the portal: **Super admin → Settings → Email** (`/portal/admin/email.html`). The status card shows `smtp` when
`SMTP_HOST` is set. Use **Send test email** to check. If you changed `backend/.env`, restart first:
`docker compose up -d` (it re-reads the file).

## 10. Live classes: STUN/TURN (`ICE_SERVERS`)

Live classes send video directly between browsers (WebRTC). With `ICE_SERVERS` empty they only work on the same
network. For real students on mobile data / home Wi-Fi / office networks you need STUN, and for some of them a
**TURN** relay.

Easiest start (STUN only, works for many users):

```
ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
```

Recommended (your own TURN server with coturn, included in `docker-compose.yml`):

1. Edit `deploy/coturn/turnserver.conf`: set `external-ip` (the server's public IP), `realm`/`server-name`
   (`turn.vidyora.example.com`) and a long random password (`openssl rand -hex 24`) in `user=vidyora:...`.
2. Open the firewall:
   ```bash
   sudo ufw allow 3478/udp && sudo ufw allow 3478/tcp && sudo ufw allow 49160:49200/udp
   ```
   (Cloud providers often have their own firewall / "security group" too — open the same ports there.)
3. Start it: `docker compose --profile turn up -d`
4. Put it in `backend/.env` (one line), then `docker compose up -d`:
   ```
   ICE_SERVERS=[{"urls":"stun:turn.vidyora.example.com:3478"},{"urls":["turn:turn.vidyora.example.com:3478?transport=udp","turn:turn.vidyora.example.com:3478?transport=tcp"],"username":"vidyora","credential":"THE_SAME_PASSWORD"}]
   ```

Note: the TURN password is sent to logged-in live-class users by design (browsers need it). Use a dedicated password
used nowhere else. Video and audio stay encrypted end-to-end (DTLS-SRTP) even through TURN.

## 11. YouTube (optional)

1. In Google Cloud Console create an OAuth client (type "Web application") and enable **YouTube Data API v3**.
2. Add this **Authorized redirect URI** (exactly):
   `https://vidyora.example.com/api/v1/youtube/callback`
   (The portal page **Admin → YouTube** shows the same URI for copying. It comes from `PUBLIC_ORIGIN`.)
3. In the portal (super admin) → YouTube: paste the client ID and secret, click **Connect**.

## 12. Backups

Three things must be backed up: the **database**, the **uploaded files/recordings** and **`backend/.env`**
(it holds `APP_ENCRYPTION_KEY` and `JWT_SECRET`).

Database (safe while running; keeps the newest 14 copies in `./backups/`):

```bash
docker compose exec -T app bash /app/scripts/backup-db.sh
```

Uploaded files:

```bash
docker run --rm -v vidyora_uploads:/data:ro -v "$PWD/backups":/backup alpine \
  tar czf "/backup/uploads-$(date +%F).tar.gz" -C /data .
```

Run the database backup every night with cron (`crontab -e`):

```
30 2 * * * cd /opt/vidyora/vidyora_backend && docker compose exec -T app bash /app/scripts/backup-db.sh >> backups/backup.log 2>&1
```

Copy `backups/` and `backend/.env` to **another place** regularly (another server, encrypted cloud storage).
A backup that lives only on the same server is lost with the server. Backups contain personal data — keep them private.

Restore the database:

```bash
docker compose stop app
docker compose run --rm --no-deps -v "$PWD/backups":/restore app sh -c \
  'cp /restore/vidyora-YYYYMMDDTHHMMSSZ.db /app/backend/data/vidyora.db && rm -f /app/backend/data/vidyora.db-wal /app/backend/data/vidyora.db-shm'
docker compose up -d
```

Restore uploads:

```bash
docker run --rm -v vidyora_uploads:/data -v "$PWD/backups":/backup alpine \
  sh -c 'tar xzf /backup/uploads-YYYY-MM-DD.tar.gz -C /data && chown -R 1000:1000 /data'
```

## 13. Updating to a new version

```bash
cd /opt/vidyora/vidyora_backend
docker compose exec -T app bash /app/scripts/backup-db.sh    # backup first
git pull
git -C ../vidyora_frontend pull
docker compose up -d --build                                  # database migrations run automatically at start
docker compose ps && curl -s http://127.0.0.1:5000/api/v1/health/ready   # 200 {"status":"ready"} when DB, schema and uploads are OK
docker image prune -f                                         # remove old images
```

If the nginx file changed in the update, copy it again (step 8). Read `backend/.env.example` for new settings.

## 14. Logs and problems

```bash
docker compose logs -f app          # app logs: one JSON object per line (no passwords, tokens, cookies or reset links)
docker compose logs app | grep '"request_id":"<id>"'   # everything about one request (id from the X-Request-Id header
                                                       # or the "request_id" a user sees in an error message)
curl -s http://127.0.0.1:5000/api/v1/health/ready       # readiness: db / migrations / uploads checks
sudo tail -f /var/log/nginx/vidyora.access.log /var/log/nginx/error.log
```

Log level: `LOG_LEVEL=debug|info|warn|error` in `backend/.env` (default `info`). The runbook for incidents, backups and
restore drills, secret rotation and capacity limits is **docs/OPERATIONS.md**.

| Problem | Fix |
|---|---|
| App restarts, log says `APP_ENCRYPTION_KEY` / `JWT_SECRET` | Set them in `backend/.env` (step 5), then `docker compose up -d`. |
| Log says demo accounts are present | Remove/change those accounts (or start with a fresh database), see step 7. |
| "cross-site request blocked" when logging in | Open the site by the exact `PUBLIC_ORIGIN` address over HTTPS; check that the nginx file is installed (it sends `X-Forwarded-Proto`). |
| Live class: camera works but others never appear | Add STUN/TURN (step 10); open the TURN ports in every firewall. |
| Live class: "connection lost" right away | The `/api/v1/live/ws` block must be in the nginx site; `PUBLIC_ORIGIN` must match the address in the browser. |
| Recording upload fails (413) | Use `deploy/nginx.conf` (it allows ~2 GB on `/api/v1/recordings/`). |
| Mails not arriving | Portal → Email → status and outbox show the error. Check SMTP settings, SPF/DKIM at your provider. |
| Backup: "Permission denied" | `sudo chown 1000:1000 backups` |

## 14b. Scaling: several app instances on one host (§34)

One instance is enough for most schools (see the measured numbers in docs/OPERATIONS.md). If CPU is the limit on a
bigger VPS, run a primary and up to three workers that share the same database and uploads volume:

1. In `backend/.env` add `RATE_LIMIT_INSTANCES=4`. With more than one instance every rate limit (login, register,
   password reset, uploads, AI, the global API budget …) is kept in ONE shared budget in the database
   (`rate_limits` table, one small write per limited request), so a client gets exactly the configured budget no matter
   which instance answers. `RATE_LIMIT_STORE=memory` opts out: each instance then enforces ¼ of every budget in memory
   (no DB write, but only approximate). Account lockouts and other throttles are stored in the database and are always
   shared.
2. `docker compose --profile scale up -d` → `app` (primary, 127.0.0.1:5000) + `app-w1..w3` (workers, 5001–5003).
   Only the primary runs the scheduler (reminders, test auto-close, purges), recording maintenance and resumes
   YouTube uploads (`INSTANCE_ROLE=primary|worker`).
3. In `/etc/nginx/sites-available/vidyora` un-comment the worker `server` lines in **both** upstreams (`vidyora_app`
   and `vidyora_live`), then `sudo nginx -t && sudo systemctl reload nginx`.
   - `vidyora_app` balances API/static requests (`least_conn`).
   - `vidyora_live` uses `hash $vidyora_live_key consistent` (the `class_id`): a live room exists in the memory of one
     instance, so its WebSocket and `GET /api/v1/live/classes/:id` must always reach that instance.
4. Rolling update: `docker compose up -d --no-deps app-w1` (then w2, w3, then app). On SIGTERM an instance reports
   `not_ready`, closes live sockets with code 1001 (clients reconnect), drains requests and exits within ~10 s.

5. Every instance needs its own `INSTANCE_ID` (log field `instance`, metrics label) — compose sets `app`, `w1`–`w3`.
   Background jobs (YouTube uploads) run on the primary only: a publish requested through a worker is picked up by the
   primary within `YOUTUBE_PICKUP_MS` (15 s).

Rules: all instances must run on the **same host** (SQLite WAL needs a local filesystem — never NFS/SMB). For several
hosts, move to PostgreSQL + Redis first (docs/OPERATIONS.md "Capacity and when to move on").

### Without Docker: systemd

```ini
# /etc/systemd/system/vidyora@.service   — start with: systemctl enable --now vidyora@5000 vidyora@5001
[Unit]
Description=VIDYORA app instance on port %i
After=network.target

[Service]
User=vidyora
WorkingDirectory=/opt/vidyora/backend
EnvironmentFile=/opt/vidyora/backend/.env
Environment=NODE_ENV=production PORT=%i INSTANCE_ID=%i
# exactly one primary: override with `systemctl edit vidyora@5000` → Environment=INSTANCE_ROLE=primary
Environment=INSTANCE_ROLE=worker
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning src/server.js
Restart=always
RestartSec=2
KillSignal=SIGTERM
TimeoutStopSec=20
LimitNOFILE=65536
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/opt/vidyora/backend/data /opt/vidyora/backend/uploads /opt/vidyora/backend/backups

[Install]
WantedBy=multi-user.target
```

## 14c. Metrics (Prometheus, §34.6)

`GET /api/v1/metrics` returns Prometheus text for ONE instance: request counts and latency histograms by route template
and status, event-loop lag/utilisation, heap/RSS, live WebSocket sockets/rooms, job queue depth, load-shed counts,
circuit-breaker states and the database size. Labels never contain personal data (route templates such as
`/api/v1/batches/:id`, never real URLs, ids or emails).

Who may read it:
- a **direct loopback** connection that did not come through a proxy (`curl http://127.0.0.1:5000/api/v1/metrics` on a
  host without Docker; inside a container: `docker compose exec app node -e "fetch('http://127.0.0.1:5000/api/v1/metrics').then(r=>r.text()).then(console.log)"`);
- or anyone sending `Authorization: Bearer <METRICS_TOKEN>` — set `METRICS_TOKEN` (≥ 16 characters,
  `openssl rand -hex 24`) in `backend/.env`. **With Docker you need the token** to scrape from the host, because
  published ports make host connections arrive from the Docker bridge address, not loopback.
- everybody else gets `404`. `deploy/nginx.conf` also denies `/api/v1/metrics` for the public site — keep that block.

Prometheus on the same host (one job per instance):

```yaml
scrape_configs:
  - job_name: vidyora
    scrape_interval: 15s
    authorization: { type: Bearer, credentials: "<METRICS_TOKEN>" }
    static_configs:
      - targets: ["127.0.0.1:5000"]          # add 127.0.0.1:5001-5003 with --profile scale
```

Useful alerts: `vidyora_load_shed_requests_total` rising, `vidyora_circuit_breaker_state == 2`, p95 of
`vidyora_http_request_duration_seconds` above 0.3 s (reads) / 0.5 s (writes), `rate(vidyora_http_requests_total{status=~"5..",status!="503"}[5m]) > 0`,
`nodejs_eventloop_lag_seconds{quantile="0.99"} > 0.2`, `vidyora_db_size_bytes{file="wal"}` > 64 MB for long.

## 15. Privacy and security checklist

- `backend/.env` is `chmod 600`, never committed, never shared in chat or email.
- Only ports 22, 80, 443 (and TURN ports if used) are open. Port 5000 stays private.
- No demo accounts; use `create-admin` for the first super admin; give staff their own accounts.
- Keep the server updated (`sudo apt upgrade`) and update VIDYORA regularly (step 13).
- Backups are private (they contain students' personal data) and stored off the server.
- Recordings: teachers confirm consent before recording; everyone in the class sees "REC". Set a retention period
  (portal settings `recording_retention_days`) so old recordings are deleted automatically.
- Publishing to YouTube requires the 3-point checklist (teacher consent, no student personal data, not paid content).
- The website's privacy page explains recordings and the AI assistant — keep it accurate for your school, and name a
  contact for data requests (users can export their data; admins can anonymize accounts).

## 16. CI (GitHub Actions)

- **vidyora_backend** → `.github/workflows/ci.yml`: Node 22, `cd backend && npm ci && npm test` (with the frontend repo
  checked out next to it), then builds the Docker image and checks `/api/v1/health`. If `vidyora_frontend` is a private
  repo, add a read-only token as the repository secret `FRONTEND_REPO_TOKEN`.
- **vidyora_frontend** → `.github/workflows/ci.yml`: runs `.github/scripts/check-frontend.mjs` — `node --check` on every
  website/portal JS file, JSON/manifest parse, no external CDN assets, no secrets, local asset links exist.
  Run it locally: `node .github/scripts/check-frontend.mjs .`

The workflow sources live in the development workspace under `deploy/github/`; `scripts/sync-repos.sh` copies them into
each repo (see below).

## 17. For developers: workspace → repos

Development happens in one workspace (`backend/`, `website/`, `portal/`, `docs/`, `scripts/`, `qa/`, `deploy/` side by
side). `scripts/sync-repos.sh` copies it into the two repo folders:

```bash
scripts/sync-repos.sh --dry-run            # what would change
scripts/sync-repos.sh "Describe the change" # copy + commit in each repo (never pushes)
git -C ~/Desktop/vidyora-github/vidyora_backend push
git -C ~/Desktop/vidyora-github/vidyora_frontend push
```

It never copies `.env`, databases, uploads, backups or `node_modules`, and never overwrites the repos' own
`README.md` / `.gitignore`.

Build the image straight from the workspace (no second repo needed):

```bash
FRONTEND_DIR=. docker compose build
# or: docker build --build-context frontend=. -t vidyora .
```
