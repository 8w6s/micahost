#!/usr/bin/env bash
set -euo pipefail

# Daily panel backup: SQLite snapshot (db:backup, VACUUM INTO + integrity
# check) + eggs/ tarball + sha256 manifest. Recipes, settings, catalog and
# orders live inside the DB, so the DB snapshot covers them; eggs/ is in
# git too, the tarball just pins the exact deployed revision.
# NOT included: .env (secrets) — keep an encrypted offsite copy separately
# (docs/deploy.md "Backup & restore"). Game-server files live on the node
# (/var/lib/mica-agent/servers) and need their own backup.
# Retention: 14 days local. Copy offsite daily (rclone/restic) — a backup
# on the same disk is not a backup.

APP_DIR=/opt/micahost/app
BACKUP_DIR=/opt/micahost/backups
STAMP="$(date -u +%Y%m%d-%H%M%S)"
TARGET="$BACKUP_DIR/micahost-$STAMP.sqlite"
EGGS_TARGET="$BACKUP_DIR/micahost-eggs-$STAMP.tar.gz"
MANIFEST="$BACKUP_DIR/micahost-$STAMP.sha256"
RETENTION_DAYS="${MICAHOST_BACKUP_RETENTION_DAYS:-14}"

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

if [ -d "$APP_DIR/eggs" ]; then
  tar -czf "$EGGS_TARGET" -C "$APP_DIR" eggs
  chmod 600 "$EGGS_TARGET"
fi

MANIFEST_FILES=("$(basename "$TARGET")")
[ -f "$EGGS_TARGET" ] && MANIFEST_FILES+=("$(basename "$EGGS_TARGET")")
(cd "$BACKUP_DIR" && sha256sum "${MANIFEST_FILES[@]}" > "$MANIFEST")
chmod 600 "$MANIFEST"

find "$BACKUP_DIR" \( -name 'micahost-*.sqlite' -o -name 'micahost-eggs-*.tar.gz' -o -name 'micahost-*.sha256' \) \
  -type f -mtime +"$RETENTION_DAYS" -delete
echo "Backup OK: $TARGET"
