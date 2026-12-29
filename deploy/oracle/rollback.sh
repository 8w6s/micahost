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

# Bughunt19: validate + stage before stopping/deleting anything.
tar -tzf "$SNAPSHOT" >/dev/null
STAGE="$(mktemp -d /opt/micahost/.rollback-XXXXXX)"
tar -xzf "$SNAPSHOT" -C "$STAGE"
[ -f "$STAGE/package.json" ] || { echo "ERROR: snapshot has no package.json" >&2; rm -rf "$STAGE"; exit 1; }
systemctl stop micahost-web micahost-api micahost-wake-proxy 2>/dev/null || true
rm -rf "$APP_DIR/dist" "$APP_DIR/server" "$APP_DIR/src" "$APP_DIR/public" "$APP_DIR/scripts" "$APP_DIR/eggs" "$APP_DIR/agent"
cp -a "$STAGE/." "$APP_DIR/"
rm -rf "$STAGE"
chown -R micahost:micahost "$APP_DIR"
[ -f "$APP_DIR/.env" ] && chmod 600 "$APP_DIR/.env"
su -s /bin/bash micahost -c "cd '$APP_DIR' && /usr/local/bin/bun install --production --frozen-lockfile"
systemctl start micahost-api micahost-web
# Bughunt19: rollback used to leave the wake proxy stopped forever.
if grep -qE '^MICAHOST_WAKE_PROXY_PORT=[0-9]+' "$APP_DIR/.env" 2>/dev/null; then
  systemctl start micahost-wake-proxy || true
fi
sleep 3
curl -sf http://127.0.0.1:3001/health && echo
curl -sf http://127.0.0.1:4321/api/health && echo
echo "Rollback to $STAMP OK. DB was left as-is; pre-deploy DB snapshot (if any): $BACKUP_DIR/pre-deploy-$STAMP.sqlite"
