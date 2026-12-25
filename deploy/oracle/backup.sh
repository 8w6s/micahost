#!/usr/bin/env bash
set -euo pipefail

# Daily panel backup: SQLite snapshot (db:backup, VACUUM INTO + integrity
# check) + eggs/ tarball + sha256 manifest. Recipes, settings, catalog and
# orders live inside the DB, so the DB snapshot covers them; eggs/ is in
# git too, the tarball just pins the exact deployed revision.
# NOT included: .env (secrets) — keep an encrypted offsite copy separately
# (docs/deploy.md "Backup & restore"). Game/code server files are backed
# up automatically by the panel scheduler (egg backup paths via Mica
# Agent, artifacts under MICAHOST_BACKUP_DIR).
# Retention: 14 days local. When MICAHOST_BACKUP_OFFSITE_CMD is set (env
# or .env), it runs here for the DB + eggs artifacts with the same
# MICAHOST_BACKUP_* variables the panel hook uses (rclone/restic) — a
# backup on the same disk is not a backup.

APP_DIR=/opt/micahost/app
BACKUP_DIR=/opt/micahost/backups
STAMP="$(date -u +%Y%m%d-%H%M%S)"
TARGET="$BACKUP_DIR/micahost-$STAMP.sqlite"
EGGS_TARGET="$BACKUP_DIR/micahost-eggs-$STAMP.tar.gz"
MANIFEST="$BACKUP_DIR/micahost-$STAMP.sha256"
RETENTION_DAYS="${MICAHOST_BACKUP_RETENTION_DAYS:-14}"

mkdir -p "$BACKUP_DIR"
cd "$APP_DIR"
read_env_key() {
  local key="$1" line val
  [ -f "$APP_DIR/.env" ] || return 0
  line="$(grep -E "^${key}=" "$APP_DIR/.env" | tail -n 1 || true)"
  [ -n "$line" ] || return 0
  val="${line#${key}=}"
  val="${val%\"}"; val="${val#\"}"
  val="${val%\'}"; val="${val#\'}"
  printf '%s' "$val"
}
if [ -z "${MICAHOST_DB:-}" ]; then
  DB_VAL="$(read_env_key MICAHOST_DB)"
  [ -n "$DB_VAL" ] && export MICAHOST_DB="$DB_VAL"
fi
if [ -z "${MICAHOST_BACKUP_OFFSITE_CMD:-}" ]; then
  OFFSITE_VAL="$(read_env_key MICAHOST_BACKUP_OFFSITE_CMD)"
  [ -n "$OFFSITE_VAL" ] && export MICAHOST_BACKUP_OFFSITE_CMD="$OFFSITE_VAL"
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

# Offsite hook (same contract as server/service-backups.ts). A hook
# failure must not delete the local backup, but must fail the cron run
# loudly so monitoring notices.
if [ -n "${MICAHOST_BACKUP_OFFSITE_CMD:-}" ]; then
  run_offsite() {
    local artifact="$1" kind="$2"
    MICAHOST_BACKUP_ARTIFACT="$artifact" \
    MICAHOST_BACKUP_ID="$kind-$STAMP" \
    MICAHOST_BACKUP_SERVICE_ID="$kind" \
    MICAHOST_BACKUP_KIND="$kind" \
    MICAHOST_BACKUP_SHA256="$(sha256sum "$artifact" | cut -d' ' -f1)" \
    MICAHOST_BACKUP_SIZE_BYTES="$(stat -c%s "$artifact")" \
      sh -c "$MICAHOST_BACKUP_OFFSITE_CMD"
  }
  run_offsite "$TARGET" panel-db
  [ -f "$EGGS_TARGET" ] && run_offsite "$EGGS_TARGET" panel-eggs
  echo "Offsite hook OK"
fi

find "$BACKUP_DIR" \( -name 'micahost-*.sqlite' -o -name 'micahost-eggs-*.tar.gz' -o -name 'micahost-*.sha256' \) \
  -type f -mtime +"$RETENTION_DAYS" -delete
echo "Backup OK: $TARGET"
