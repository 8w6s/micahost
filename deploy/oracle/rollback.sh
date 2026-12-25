#!/usr/bin/env bash
set -euo pipefail

# Undo a deploy made by deploy.sh: restore the code snapshot taken just
# before it and restart. Usage:
#   sudo bash deploy/oracle/rollback.sh <yyyymmdd-hhmmss>
# The DB is NOT rolled back automatically (new code may have migrated it;
# rolling the DB back loses orders/payments since the deploy). If you
# really must, restore the pre-deploy snapshot manually with db:restore
# after stopping the services — see docs/deploy.md.

APP_DIR=/opt/micahost/app
BACKUP_DIR=/opt/micahost/backups
STAMP="${1:-}"

if [ -z "$STAMP" ]; then
  echo "Usage: sudo bash deploy/oracle/rollback.sh <yyyymmdd-hhmmss>" >&2
  echo "Available snapshots:" >&2
  ls -1 "$BACKUP_DIR"/rollback-code-*.tar.gz 2>/dev/null >&2 || echo "  (none)" >&2
  exit 2
fi

SNAPSHOT="$BACKUP_DIR/rollback-code-$STAMP.tar.gz"
if [ ! -f "$SNAPSHOT" ]; then
  echo "No such snapshot: $SNAPSHOT" >&2
  exit 1
fi

systemctl stop micahost-web micahost-api micahost-wake-proxy 2>/dev/null || true
rm -rf "$APP_DIR/dist" "$APP_DIR/server" "$APP_DIR/src" "$APP_DIR/public" "$APP_DIR/scripts" "$APP_DIR/eggs"
tar -xzf "$SNAPSHOT" -C "$APP_DIR"
chown -R micahost:micahost "$APP_DIR"
[ -f "$APP_DIR/.env" ] && chmod 600 "$APP_DIR/.env"
su -s /bin/bash micahost -c "cd '$APP_DIR' && /usr/local/bin/bun install --production --frozen-lockfile"
systemctl start micahost-api micahost-web
sleep 3
curl -sf http://127.0.0.1:3001/health && echo
curl -sf http://127.0.0.1:4321/api/health && echo
echo "Rollback to $STAMP OK. DB was left as-is; pre-deploy DB snapshot (if any): $BACKUP_DIR/pre-deploy-$STAMP.sqlite"
