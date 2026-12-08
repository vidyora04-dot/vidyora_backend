#!/usr/bin/env bash
# Copy this workspace into the two GitHub repo folders (ARCHITECTURE.md §28.4).
#
#   scripts/sync-repos.sh --dry-run              show what would change, touch nothing
#   scripts/sync-repos.sh                        sync + show `git status --short` (no commit)
#   scripts/sync-repos.sh "Commit message"       sync + commit in each repo that has changes
#
# Workspace                         -> repo
#   backend/ docs/ scripts/ qa/ deploy/,
#   Dockerfile .dockerignore docker-compose.yml   -> vidyora_backend/
#   deploy/github/backend-ci.yml                  -> vidyora_backend/.github/workflows/ci.yml
#   website/ portal/                              -> vidyora_frontend/
#   deploy/github/frontend-ci.yml                 -> vidyora_frontend/.github/workflows/ci.yml
#   deploy/github/check-frontend.mjs              -> vidyora_frontend/.github/scripts/check-frontend.mjs
#
# Never copied: node_modules, .env, databases, uploads/, backups/, artifacts/, .DS_Store, logs.
# Never touched: each repo's own README.md, .gitignore, .git/ and other .github/ files; the workspace README.md.
# Never pushes — push manually after reviewing:  git -C <repo> push
#
# Repo locations: VIDYORA_GITHUB_DIR (default ~/Desktop/vidyora-github), or BACKEND_REPO / FRONTEND_REPO.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GH_DIR="${VIDYORA_GITHUB_DIR:-$HOME/Desktop/vidyora-github}"
BACKEND_REPO="${BACKEND_REPO:-$GH_DIR/vidyora_backend}"
FRONTEND_REPO="${FRONTEND_REPO:-$GH_DIR/vidyora_frontend}"
TRAILER="Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"

DRY=0
MSG=""
while [ $# -gt 0 ]; do
  case "$1" in
    -n|--dry-run) DRY=1 ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) if [ -n "$MSG" ]; then echo "Only one commit message argument is allowed (quote it)." >&2; exit 2; fi; MSG="$1" ;;
  esac
  shift
done
if [ "$DRY" = 1 ] && [ -n "$MSG" ]; then
  echo "--dry-run never commits; the message is ignored."
  MSG=""
fi

for repo in "$BACKEND_REPO" "$FRONTEND_REPO"; do
  if [ ! -d "$repo/.git" ]; then
    echo "Not a git repository: $repo (clone it first or set BACKEND_REPO / FRONTEND_REPO)." >&2
    exit 1
  fi
done
for p in backend docs scripts qa deploy website portal Dockerfile .dockerignore docker-compose.yml \
         deploy/github/backend-ci.yml deploy/github/frontend-ci.yml deploy/github/check-frontend.mjs; do
  if [ ! -e "$ROOT/$p" ]; then echo "Missing in workspace: $p" >&2; exit 1; fi
done

# Same excludes everywhere. Without --delete-excluded, excluded files that exist in a repo are left alone.
EXCLUDES=(
  --exclude=node_modules/ --exclude=.git/ --exclude=.env --exclude='.env.*.local' --exclude='.env.local'
  --exclude='*.db' --exclude='*.db-*' --exclude='*.sqlite' --exclude='*.sqlite3'
  --exclude=uploads/ --exclude=backups/ --exclude=artifacts/
  --exclude=.DS_Store --exclude='*.log' --exclude=.claude/
)
RSYNC_FLAGS=(-a --delete --itemize-changes "${EXCLUDES[@]}")
[ "$DRY" = 1 ] && RSYNC_FLAGS+=(--dry-run)

say() { printf '\n== %s\n' "$*"; }

# sync_dir <workspace-subdir> <repo>: mirror one folder (deletes files removed from the workspace, except excluded ones).
sync_dir() {
  local name="$1" repo="$2"
  rsync "${RSYNC_FLAGS[@]}" "$ROOT/$name/" "$repo/$name/" | sed "s|^|  $name/: |" || true
}

# install_file <workspace-file> <repo> <path-in-repo>: copy one file, print it if it changes.
install_file() {
  local src="$ROOT/$1" repo="$2" dest="$3"
  if [ -f "$repo/$dest" ] && cmp -s "$src" "$repo/$dest"; then return 0; fi
  echo "  $dest  <- $1"
  if [ "$DRY" = 0 ]; then
    mkdir -p "$(dirname "$repo/$dest")"
    cp "$src" "$repo/$dest"
  fi
}

say "Backend repo: $BACKEND_REPO"
for d in backend docs scripts qa deploy; do sync_dir "$d" "$BACKEND_REPO"; done
for f in Dockerfile .dockerignore docker-compose.yml; do install_file "$f" "$BACKEND_REPO" "$f"; done
install_file deploy/github/backend-ci.yml "$BACKEND_REPO" .github/workflows/ci.yml

say "Frontend repo: $FRONTEND_REPO"
for d in website portal; do sync_dir "$d" "$FRONTEND_REPO"; done
install_file deploy/github/frontend-ci.yml "$FRONTEND_REPO" .github/workflows/ci.yml
install_file deploy/github/check-frontend.mjs "$FRONTEND_REPO" .github/scripts/check-frontend.mjs

if [ "$DRY" = 1 ]; then
  say "Dry run: nothing was changed. Lines above starting with '>f' / 'cd' are files/folders that would be copied, '*deleting' would be removed."
  exit 0
fi

# Refuse to commit anything that must never be in git (belt and braces on top of the excludes + .gitignore).
FORBIDDEN='(^|/)\.env$|\.db$|\.db-(wal|shm|journal)$|\.sqlite3?$|(^|/)uploads/|(^|/)backups/|(^|/)node_modules/'

for repo in "$BACKEND_REPO" "$FRONTEND_REPO"; do
  say "git status --short ($(basename "$repo"))"
  if [ -z "$(git -C "$repo" status --porcelain)" ]; then
    echo "  (no changes)"
    continue
  fi
  git -C "$repo" status --short
  if [ -n "$MSG" ]; then
    git -C "$repo" add -A
    bad="$(git -C "$repo" diff --cached --name-only | grep -E "$FORBIDDEN" || true)"
    if [ -n "$bad" ]; then
      git -C "$repo" reset -q
      echo "Refusing to commit in $repo — these files must never be committed:" >&2
      echo "$bad" >&2
      exit 1
    fi
    printf '%s\n\n%s\n' "$MSG" "$TRAILER" | git -C "$repo" commit -q -F -
    echo "  committed: $(git -C "$repo" log -1 --oneline)"
  fi
done

if [ -n "$MSG" ]; then
  say "Done. Nothing was pushed. Review, then push manually:"
  echo "  git -C \"$BACKEND_REPO\" push"
  echo "  git -C \"$FRONTEND_REPO\" push"
else
  say "Synced without committing. To commit: scripts/sync-repos.sh \"Your message\""
fi
