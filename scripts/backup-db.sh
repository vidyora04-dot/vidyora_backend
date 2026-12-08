#!/usr/bin/env bash
# Online backup of the VIDYORA SQLite database (safe while the server is running): VACUUM INTO a timestamped
# file in backend/backups/, keeping the newest 14. Usage: scripts/backup-db.sh [path/to/vidyora.db]
# Uploaded files (backend/uploads/) and backend/.env (APP_ENCRYPTION_KEY!) must be backed up separately.
set -euo pipefail

export PATH="$HOME/.local/node/bin:$PATH"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND="$ROOT/backend"
DB_FILE="${1:-${DB_PATH:-$BACKEND/data/vidyora.db}}"
OUT_DIR="${BACKUP_DIR:-$BACKEND/backups}"
KEEP="${BACKUP_KEEP:-14}"

if [ ! -f "$DB_FILE" ]; then
  echo "Database not found: $DB_FILE" >&2
  exit 1
fi

umask 077
mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET="$OUT_DIR/vidyora-$STAMP.db"

node --disable-warning=ExperimentalWarning -e '
const { DatabaseSync } = require("node:sqlite");
const [src, dest] = process.argv.slice(1);
const db = new DatabaseSync(src, { readOnly: true });
db.exec("PRAGMA busy_timeout = 10000");
db.prepare("VACUUM INTO ?").run(dest);
db.close();
const check = new DatabaseSync(dest, { readOnly: true });
const ok = check.prepare("PRAGMA integrity_check").get();
check.close();
if (Object.values(ok)[0] !== "ok") { console.error("Integrity check failed for", dest); process.exit(1); }
' "$DB_FILE" "$TARGET"

chmod 600 "$TARGET"
echo "Backup written: $TARGET"

# Keep only the newest $KEEP backups.
COUNT=0
for f in $(ls -1t "$OUT_DIR"/vidyora-*.db 2>/dev/null); do
  COUNT=$((COUNT + 1))
  if [ "$COUNT" -gt "$KEEP" ]; then
    rm -f "$f"
    echo "Removed old backup: $f"
  fi
done
