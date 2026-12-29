#!/usr/bin/env bash
set -euo pipefail

# Daily panel DB backup for the Docker Compose path
# (docs/production-deploy.md §5). Run from the repo directory on the
# panel host, e.g. host cron:
#   15 3 * * * cd /opt/micahost && deploy/docker/backup.sh >> /var/log/micahost-backup.log 2>&1
#
# What it does:
#   1. VACUUM INTO snapshot inside the running container
#      (server/backup.ts, integrity-checked, safe while panel runs)
#      -> /data/backups/micahost-<stamp>.sqlite on the volume.
#   2. Copies it OUT to the host (a backup that only lives on the
#      volume dies with the volume) + sha256 manifest, chmod 600.
#   3. Runs MICAHOST_BACKUP_OFFSITE_CMD (host env or .env) on the
#      host copy with the same MICAHOST_BACKUP_* contract as
#      deploy/oracle/backup.sh — rclone/restic live on the host.
#   4. Prunes host copies and volume copies older than retention.
#
# NOT included: .env (secrets — encrypted offsite copy separately)
# and game/code file artifacts under /data/backups/files (the panel
# scheduler + offsite hook cover those; copy the volume for a full
# host-loss restore, docs/production-deploy.md §5).

COMPOSE_DIR="${MICAHOST_COMPOSE_DIR:-$PWD}"
HOST_BACKUP_DIR="${MICAHOST_HOST_BACKUP_DIR:-$COMPOSE_DIR/backups}"
RETENTION_DAYS="${MICAHOST_BACKUP_RETENTION_DAYS:-14}"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
# Round4: retention feeds find -mtime; a non-integer/zero value must
# fail before any backup/prune, never prune with a guessed window.
case "$RETENTION_DAYS" in
  ''|*[!0-9]*) echo "ERROR: MICAHOST_BACKUP_RETENTION_DAYS must be an integer 1-3650" >&2; exit 1 ;;
esac
if [ "$RETENTION_DAYS" -lt 1 ] || [ "$RETENTION_DAYS" -gt 3650 ]; then
  echo "ERROR: MICAHOST_BACKUP_RETENTION_DAYS must be an integer 1-3650" >&2; exit 1
fi

NAME="micahost-$STAMP.sqlite"

cd "$COMPOSE_DIR"
mkdir -p "$HOST_BACKUP_DIR"
chmod 700 "$HOST_BACKUP_DIR"

docker compose exec -T micahost bun run server/backup.ts "/data/backups/$NAME"
docker compose cp "micahost:/data/backups/$NAME" "$HOST_BACKUP_DIR/$NAME"
chmod 600 "$HOST_BACKUP_DIR/$NAME"
(cd "$HOST_BACKUP_DIR" && sha256sum "$NAME" > "micahost-$STAMP.sha256")
chmod 600 "$HOST_BACKUP_DIR/micahost-$STAMP.sha256"

# Offsite hook: host env wins, else read .env next to compose file
# (same key the panel uses for service-file artifacts).
if [ -z "${MICAHOST_BACKUP_OFFSITE_CMD:-}" ] && [ -f "$COMPOSE_DIR/.env" ]; then
  line="$(grep -E '^MICAHOST_BACKUP_OFFSITE_CMD=' "$COMPOSE_DIR/.env" | tail -n 1 || true)"
  if [ -n "$line" ]; then
    val="${line#MICAHOST_BACKUP_OFFSITE_CMD=}"
    val="${val%\"}"; val="${val#\"}"
    val="${val%\'}"; val="${val#\'}"
    MICAHOST_BACKUP_OFFSITE_CMD="$val"
  fi
fi
if [ -n "${MICAHOST_BACKUP_OFFSITE_CMD:-}" ]; then
  MICAHOST_BACKUP_ARTIFACT="$HOST_BACKUP_DIR/$NAME" \
  MICAHOST_BACKUP_ID="panel-db-$STAMP" \
  MICAHOST_BACKUP_SERVICE_ID="panel-db" \
  MICAHOST_BACKUP_KIND="panel-db" \
  MICAHOST_BACKUP_SHA256="$(sha256sum "$HOST_BACKUP_DIR/$NAME" | cut -d' ' -f1)" \
  MICAHOST_BACKUP_SIZE_BYTES="$(stat -c%s "$HOST_BACKUP_DIR/$NAME")" \
    sh -c "$MICAHOST_BACKUP_OFFSITE_CMD"
  echo "Offsite hook OK"
else
  echo "WARNING: MICAHOST_BACKUP_OFFSITE_CMD unset — backup only on panel host disk" >&2
fi

find "$HOST_BACKUP_DIR" \( -name 'micahost-*.sqlite' -o -name 'micahost-*.sha256' \) \
  -type f -mtime +"$RETENTION_DAYS" -delete
docker compose exec -T micahost \
  find /data/backups -maxdepth 1 -name 'micahost-*.sqlite' -type f \
  -mtime +"$RETENTION_DAYS" -delete

echo "Backup OK: $HOST_BACKUP_DIR/$NAME"
