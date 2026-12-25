#!/usr/bin/env bash
set -euo pipefail

# Run on the panel host (Oracle Cloud Ubuntu VPS or any Ubuntu panel host;
# supports ARM64 Ampere A1 & x86_64). Usage:
#   sudo bash deploy/oracle/deploy.sh [/tmp/micahost-release.tar.gz]
# Full runbook: docs/deploy.md. Rollback: deploy/oracle/rollback.sh.

APP_DIR=/opt/micahost/app
DATA_DIR=/opt/micahost/data
BACKUP_DIR=/opt/micahost/backups
RELEASE_TAR="${1:-/tmp/micahost-release.tar.gz}"
STAMP="$(date -u +%Y%m%d-%H%M%S)"

if ! id -u micahost >/dev/null 2>&1; then
  useradd --system --home-dir /opt/micahost --shell /usr/sbin/nologin micahost
fi

mkdir -p "$APP_DIR" "$DATA_DIR" "$BACKUP_DIR"
chown -R micahost:micahost "$DATA_DIR" "$BACKUP_DIR"

if ! command -v /usr/local/bin/bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash
fi

# Pre-deploy safety: snapshot current code + DB so rollback.sh can undo
# this deploy. Skipped on first install (nothing to snapshot yet).
if [ -f "$APP_DIR/package.json" ]; then
  tar -czf "$BACKUP_DIR/rollback-code-$STAMP.tar.gz" -C "$APP_DIR" \
    package.json bun.lock astro.config.mjs tsconfig.json dist server src public scripts eggs deploy 2>/dev/null || true
  chmod 600 "$BACKUP_DIR/rollback-code-$STAMP.tar.gz" || true
  echo "Rollback code snapshot: $BACKUP_DIR/rollback-code-$STAMP.tar.gz"
fi
if [ -f "$DATA_DIR/micahost.sqlite" ] && [ -f "$APP_DIR/package.json" ]; then
  (cd "$APP_DIR" && MICAHOST_DB="$DATA_DIR/micahost.sqlite" \
    /usr/local/bin/bun run db:backup -- "$BACKUP_DIR/pre-deploy-$STAMP.sqlite") || \
    echo "WARNING: pre-deploy DB backup failed; continuing (check disk space)"
fi

if [ -f "$RELEASE_TAR" ]; then
  rm -rf "$APP_DIR/dist" "$APP_DIR/server" "$APP_DIR/src" "$APP_DIR/public" "$APP_DIR/scripts" "$APP_DIR/eggs"
  tar -xzf "$RELEASE_TAR" -C "$APP_DIR"
fi

chown -R micahost:micahost "$APP_DIR"
[ -f "$APP_DIR/.env" ] && chmod 600 "$APP_DIR/.env"
su -s /bin/bash micahost -c "cd '$APP_DIR' && /usr/local/bin/bun install --production --frozen-lockfile"

# Fail before restarting anything if the production env is invalid.
su -s /bin/bash micahost -c "cd '$APP_DIR' && NODE_ENV=production /usr/local/bin/bun run env:check"

cp "$APP_DIR/deploy/oracle/micahost-web.service" /etc/systemd/system/
cp "$APP_DIR/deploy/oracle/micahost-api.service" /etc/systemd/system/
cp "$APP_DIR/deploy/oracle/micahost-wake-proxy.service" /etc/systemd/system/
chmod 755 "$APP_DIR/deploy/oracle/backup.sh" "$APP_DIR/deploy/oracle/rollback.sh"
systemctl daemon-reload
systemctl enable --now micahost-api micahost-web
systemctl restart micahost-api micahost-web
# Wake proxy is opt-in: enable only when MICAHOST_WAKE_PROXY_PORT is set.
if grep -qE '^MICAHOST_WAKE_PROXY_PORT=[0-9]+' "$APP_DIR/.env" 2>/dev/null; then
  systemctl enable --now micahost-wake-proxy
  systemctl restart micahost-wake-proxy
fi

sleep 3
curl -sf http://127.0.0.1:3001/health && echo
curl -sf http://127.0.0.1:4321/api/health && echo
echo "Deploy OK ($STAMP). Rollback: sudo bash $APP_DIR/deploy/oracle/rollback.sh $STAMP"
echo "Public smoke: bun run smoke -- https://micahost.space"
