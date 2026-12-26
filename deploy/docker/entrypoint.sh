#!/bin/sh
# Micahost container entrypoint: env gate, then web + API under one
# supervisor. If either process exits, kill the other and exit with its
# code so Docker/compose restart policy sees the failure (no zombie
# half-up panel). SIGTERM/SIGINT are forwarded to both children.
set -u
cd /app

# Fail fast on broken production config before opening any port —
# same gate as systemd ExecStartPre on the Oracle path.
bun run scripts/check-env.ts || exit 1

mkdir -p "$(dirname "${MICAHOST_DB:-/data/micahost.sqlite}")" \
         "${MICAHOST_BACKUP_DIR:-/data/backups/files}"

bun run server/index.ts &
api_pid=$!
bun run dist/server/entry.mjs &
web_pid=$!

shutdown() {
  kill -TERM "$api_pid" "$web_pid" 2>/dev/null
}
trap shutdown TERM INT

# POSIX sh has no wait -n; poll both children.
while kill -0 "$api_pid" 2>/dev/null && kill -0 "$web_pid" 2>/dev/null; do
  sleep 2
done

# One died (or we were signalled): stop the survivor, reap, propagate.
shutdown
wait "$api_pid" 2>/dev/null; api_code=$?
wait "$web_pid" 2>/dev/null; web_code=$?
if [ "$api_code" -ne 0 ]; then exit "$api_code"; fi
exit "$web_code"
