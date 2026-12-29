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

if ! id -u micahost >/dev/null 2>&1; then
  useradd --system --home-dir /opt/micahost --shell /usr/sbin/nologin micahost
fi

mkdir -p "$APP_DIR" "$DATA_DIR" "$BACKUP_DIR"
chown root:micahost /opt/micahost
chmod 750 /opt/micahost
chown -R micahost:micahost "$DATA_DIR" "$BACKUP_DIR"
chmod 700 "$DATA_DIR" "$BACKUP_DIR"

if ! command -v /usr/local/bin/bun >/dev/null 2>&1; then
  # Pinned to the CI/engines version; never float to latest as root.
  # Round7: installer via mktemp file, not pipe-to-bash.
  BUN_TMP="$(mktemp -d)"
  curl -fsSL https://bun.sh/install -o "$BUN_TMP/bun-install.sh"
  BUN_INSTALL=/usr/local bash "$BUN_TMP/bun-install.sh" bun-v1.4.5
  rm -rf "$BUN_TMP"
fi

# Pre-deploy safety: snapshot current code + DB so rollback.sh can undo
# this deploy. Skipped on first install (nothing to snapshot yet).
if [ -f "$APP_DIR/package.json" ]; then
  # Bughunt19: a failed snapshot must stop the deploy. Only archive
  # paths that exist (missing optional dirs used to force || true).
  SNAP_PATHS=""
  for p in package.json bun.lock bunfig.toml astro.config.mjs tsconfig.json dist server src public scripts eggs deploy agent; do
    [ -e "$APP_DIR/$p" ] && SNAP_PATHS="$SNAP_PATHS $p"
  done
  # shellcheck disable=SC2086
  tar -czf "$BACKUP_DIR/rollback-code-$STAMP.tar.gz" -C "$APP_DIR" $SNAP_PATHS
  chmod 600 "$BACKUP_DIR/rollback-code-$STAMP.tar.gz"
  echo "Rollback code snapshot: $BACKUP_DIR/rollback-code-$STAMP.tar.gz"
fi
if [ -f "$DATA_DIR/micahost.sqlite" ] && [ -f "$APP_DIR/package.json" ]; then
  # Round4: snapshot as the service user, not root — app code must
  # never execute as root, and root-created WAL/SHM files would
  # break the service's next DB open.
  su -s /bin/bash micahost -c "cd '$APP_DIR' && HOME=/tmp MICAHOST_DB='$DATA_DIR/micahost.sqlite' /usr/local/bin/bun run db:backup -- '$BACKUP_DIR/pre-deploy-$STAMP.sqlite'" || \
    { echo "ERROR: pre-deploy DB backup failed; aborting deploy" >&2; exit 1; }
fi

if [ -f "$RELEASE_TAR" ]; then
  # Bughunt19: validate + extract to staging BEFORE deleting live code.
  if [ -L "$RELEASE_TAR" ]; then
    echo "ERROR: release tarball is a symlink; refusing" >&2; exit 1
  fi
  if [ -n "${SUDO_USER:-}" ]; then
    tar_owner="$(stat -c %U "$RELEASE_TAR")"
    if [ "$tar_owner" != "root" ] && [ "$tar_owner" != "$SUDO_USER" ]; then
      echo "ERROR: release tarball owned by $tar_owner, not root/$SUDO_USER; refusing" >&2; exit 1
    fi
  fi
  validate_tar "$RELEASE_TAR"
  STAGE="$(mktemp -d /opt/micahost/.release-XXXXXX)"
  tar --no-same-owner --no-same-permissions -xzf "$RELEASE_TAR" -C "$STAGE"
  [ -f "$STAGE/package.json" ] || { echo "ERROR: release tar has no package.json" >&2; rm -rf "$STAGE"; exit 1; }
  rm -rf "$APP_DIR/dist" "$APP_DIR/server" "$APP_DIR/src" "$APP_DIR/public" "$APP_DIR/scripts" "$APP_DIR/eggs" "$APP_DIR/agent"
  cp -a "$STAGE/." "$APP_DIR/"
  rm -rf "$STAGE"
fi

normalize_app
su -s /bin/bash micahost -c "cd '$APP_DIR' && HOME=/tmp /usr/local/bin/bun install --production --frozen-lockfile --ignore-scripts"

# Fail before restarting anything if the production env is invalid.
su -s /bin/bash micahost -c "cd '$APP_DIR' && HOME=/tmp NODE_ENV=production /usr/local/bin/bun run env:check"

cp "$APP_DIR/deploy/oracle/micahost-web.service" /etc/systemd/system/
cp "$APP_DIR/deploy/oracle/micahost-api.service" /etc/systemd/system/
cp "$APP_DIR/deploy/oracle/micahost-wake-proxy.service" /etc/systemd/system/
# backup.sh/rollback.sh stay root-owned 750 (normalize_app).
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
