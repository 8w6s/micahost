#!/usr/bin/env bash
set -euo pipefail

APP_DIR=/opt/micahost/app
BACKUP_DIR=/opt/micahost/backups
STAMP="$(date -u +%Y%m%d-%H%M%S)"
TARGET="$BACKUP_DIR/micahost-$STAMP.sqlite"

mkdir -p "$BACKUP_DIR"
cd "$APP_DIR"
set -a
# shellcheck disable=SC1091
source "$APP_DIR/.env"
set +a

/usr/local/bin/bun run db:backup -- "$TARGET"
chmod 600 "$TARGET"
find "$BACKUP_DIR" -name 'micahost-*.sqlite' -type f -mtime +14 -delete
echo "Backup OK: $TARGET"
