#!/usr/bin/env bash
set -euo pipefail

# Run on Oracle Cloud Ubuntu VPS (supports ARM64 Ampere A1 & x86_64 AMD)
# Usage: sudo bash deploy/oracle/deploy.sh

APP_DIR=/opt/micahost/app
DATA_DIR=/opt/micahost/data
BACKUP_DIR=/opt/micahost/backups
RELEASE_TAR="${1:-/tmp/micahost-release.tar.gz}"

if ! id -u micahost >/dev/null 2>&1; then
  useradd --system --home-dir /opt/micahost --shell /usr/sbin/nologin micahost
fi

mkdir -p "$APP_DIR" "$DATA_DIR" "$BACKUP_DIR"
chown -R micahost:micahost "$DATA_DIR" "$BACKUP_DIR"

if ! command -v /usr/local/bin/bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash
fi

if [ -f "$RELEASE_TAR" ]; then
  rm -rf "$APP_DIR/dist" "$APP_DIR/server" "$APP_DIR/src" "$APP_DIR/public"
  tar -xzf "$RELEASE_TAR" -C "$APP_DIR"
fi

chown -R micahost:micahost "$APP_DIR"
su -s /bin/bash micahost -c "cd '$APP_DIR' && /usr/local/bin/bun install --production --frozen-lockfile"

cp "$APP_DIR/deploy/oracle/micahost-web.service" /etc/systemd/system/
cp "$APP_DIR/deploy/oracle/micahost-api.service" /etc/systemd/system/
chmod 755 "$APP_DIR/deploy/oracle/backup.sh"
systemctl daemon-reload
systemctl enable --now micahost-api micahost-web
systemctl restart micahost-api micahost-web

sleep 3
curl -sf http://127.0.0.1:3001/health && echo
curl -sf http://127.0.0.1:4321/api/health && echo
