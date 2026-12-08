# VIDYORA — Backend (API + server)

Node.js 22 + Express REST API (`/api/v1`), SQLite (built-in `node:sqlite`), JWT httpOnly-cookie auth, RBAC,
live classes (WebRTC signaling), recordings, YouTube publishing, AI assistant.
The same server also serves the website (`/`) and portal (`/portal/`) from the **vidyora_frontend** repo.

## Layout

```
backend/   API server (src/, test/, .env.example)
docs/      ARCHITECTURE.md — the shared contract (API, DB, roles, design)
scripts/   start.sh, reset-db.sh, backup-db.sh
qa/        Browser end-to-end tests (puppeteer-core + installed Chrome)
```

## Run locally

Clone both repos side by side:

```bash
git clone https://github.com/vidyora04-dot/vidyora_backend.git
git clone https://github.com/vidyora04-dot/vidyora_frontend.git
cd vidyora_backend
./scripts/start.sh        # creates backend/.env with random secrets, seeds demo data, starts :5000
```

The server finds the frontend at `../vidyora_frontend/{website,portal}` automatically
(or set `WEBSITE_DIR` / `PORTAL_DIR` in `backend/.env`).

| What | URL |
|---|---|
| Website | http://localhost:5000/ |
| Portal login | http://localhost:5000/portal/login.html |
| API health | http://localhost:5000/api/v1/health |

Reset to fresh demo data: `./scripts/reset-db.sh`

Demo accounts (password `Vidyora@123`): superadmin@ / admin@ / teacher@ / student@vidyora.local.
**Remove or change these before going to production.**

## Tests

```bash
cd backend && npm install && npm test           # API/unit suite (temp DB)
cd ../qa && npm install && npm run e2e          # browser E2E on an isolated server (temp DB)
```

Never commit `backend/.env`, the database (`backend/data/*.db`) or `backend/uploads/`.
