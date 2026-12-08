#!/usr/bin/env bash
# Delete the VIDYORA SQLite database and recreate it with fresh demo data.
# Stop the server first.
set -euo pipefail

export PATH="$HOME/.local/node/bin:$PATH"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/backend"

if [ ! -d node_modules ]; then
  npm install --no-fund --no-audit
fi

npm run --silent db:reset
echo "Database reset complete."
