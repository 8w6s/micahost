#!/usr/bin/env bash
set -euo pipefail

APP_DIR=/opt/micahost/app
BACKUP_DIR=/opt/micahost/backups
STAMP="$(date -u +%Y%m%d-%H%M%S)"
TARGET="$BACKUP_DIR/micahost-$STAMP.sqlite"

mkdir -p "$BACKUP_DIR"
cd "$APP_DIR"
if [ -f "$APP_DIR/.env" ]; then
  DB_LINE="$(grep -E '^MICAHOST_DB=' "$APP_DIR/.env" | tail -n 1 || true)"
  if [ -n "$DB_LINE" ]; then
    DB_VAL="${DB_LINE#MICAHOST_DB=}"
    DB_VAL="${DB_VAL%\"}"
    DB_VAL="${DB_VAL#\"}"
    DB_VAL="${DB_VAL%\'}"
    DB_VAL="${DB_VAL#\'}"
    export MICAHOST_DB="$DB_VAL"
  fi
fi

/usr/local/bin/bun run db:backup -- "$TARGET"
chmod 600 "$TARGET"
find "$BACKUP_DIR" -name 'micahost-*.sqlite' -type f -mtime +14 -delete
echo "Backup OK: $TARGET"
