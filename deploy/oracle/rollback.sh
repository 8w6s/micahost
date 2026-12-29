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

# Round4 trust boundary: the panel user must not own the code, deploy
# scripts, systemd units or .env that root later executes/copies
# (sudo deploy/rollback, root-cron backup.sh reading the offsite hook
# from .env). App is root:micahost read-only for the service; only
# node_modules (reinstalled from the frozen lockfile each deploy),
# data/ and backups/ are micahost-writable. ProtectSystem=strict
# already made the app tree read-only at runtime, so the in-panel
# env editor / self-update were never usable on this path.
normalize_app() {
  if [ -L "$APP_DIR/.env" ]; then
    echo "ERROR: $APP_DIR/.env is a symlink; refusing to deploy" >&2; exit 1
  fi
  rm -rf "$APP_DIR/node_modules"
  chown -R root:micahost "$APP_DIR"
  find "$APP_DIR" -type d -exec chmod 750 {} +
  find "$APP_DIR" -type f -exec chmod 640 {} +
  chmod 750 "$APP_DIR"/deploy/oracle/*.sh
  if [ -f "$APP_DIR/.env" ]; then
    chown root:micahost "$APP_DIR/.env"
    chmod 640 "$APP_DIR/.env"
  fi
  mkdir -p "$APP_DIR/node_modules"
  chown micahost:micahost "$APP_DIR/node_modules"
  chmod 700 "$APP_DIR/node_modules"
}

# Round4: a release/snapshot tarball extracted as root must not carry
# absolute paths, .. components or link members (link-then-file
# members are the classic tar arbitrary-write shape, and the release
# path defaults to a predictable /tmp name).
validate_tar() {
  local tarball="$1" listing types
  listing="$(tar -tzf "$tarball")" || return 1
  if printf '%s\n' "$listing" | grep -qE '^/|(^|/)\.\.(/|$)'; then
    echo "ERROR: $tarball contains absolute or .. paths; refusing" >&2; return 1
  fi
  types="$(tar -tvzf "$tarball" | cut -c1)"
  if printf '%s' "$types" | grep -q '[lhcbp]'; then
    echo "ERROR: $tarball contains link/device/fifo members; refusing" >&2; return 1
  fi
}

if [ -z "$STAMP" ]; then
  echo "Usage: sudo bash deploy/oracle/rollback.sh <yyyymmdd-hhmmss>" >&2
  echo "Available snapshots:" >&2
  ls -1 "$BACKUP_DIR"/rollback-code-*.tar.gz 2>/dev/null >&2 || echo "  (none)" >&2
  exit 2
fi

# Round4: stamp is a path component; only the deploy format is valid.
if ! printf '%s' "$STAMP" | grep -qE '^[0-9]{8}-[0-9]{6}$'; then
  echo "ERROR: invalid snapshot stamp: $STAMP" >&2; exit 2
fi
SNAPSHOT="$BACKUP_DIR/rollback-code-$STAMP.tar.gz"
if [ ! -f "$SNAPSHOT" ]; then
  echo "No such snapshot: $SNAPSHOT" >&2
  exit 1
fi

# Bughunt19: validate + stage before stopping/deleting anything.
validate_tar "$SNAPSHOT"
STAGE="$(mktemp -d /opt/micahost/.rollback-XXXXXX)"
tar --no-same-owner --no-same-permissions -xzf "$SNAPSHOT" -C "$STAGE"
[ -f "$STAGE/package.json" ] || { echo "ERROR: snapshot has no package.json" >&2; rm -rf "$STAGE"; exit 1; }
systemctl stop micahost-web micahost-api micahost-wake-proxy 2>/dev/null || true
rm -rf "$APP_DIR/dist" "$APP_DIR/server" "$APP_DIR/src" "$APP_DIR/public" "$APP_DIR/scripts" "$APP_DIR/eggs" "$APP_DIR/agent"
cp -a "$STAGE/." "$APP_DIR/"
rm -rf "$STAGE"
normalize_app
su -s /bin/bash micahost -c "cd '$APP_DIR' && HOME=/tmp /usr/local/bin/bun install --production --frozen-lockfile --ignore-scripts"
# Units roll back with the code, not just the app tree.
cp "$APP_DIR/deploy/oracle/micahost-web.service" /etc/systemd/system/
cp "$APP_DIR/deploy/oracle/micahost-api.service" /etc/systemd/system/
cp "$APP_DIR/deploy/oracle/micahost-wake-proxy.service" /etc/systemd/system/
systemctl daemon-reload
systemctl start micahost-api micahost-web
# Bughunt19: rollback used to leave the wake proxy stopped forever.
if grep -qE '^MICAHOST_WAKE_PROXY_PORT=[0-9]+' "$APP_DIR/.env" 2>/dev/null \
  && ! grep -qE '^MICAHOST_WAKE_PROXY_EMBEDDED=1' "$APP_DIR/.env" 2>/dev/null; then
  systemctl start micahost-wake-proxy || true
fi
sleep 3
curl -sf http://127.0.0.1:3001/health && echo
curl -sf http://127.0.0.1:4321/api/health && echo
echo "Rollback to $STAMP OK. DB was left as-is; pre-deploy DB snapshot (if any): $BACKUP_DIR/pre-deploy-$STAMP.sqlite"
