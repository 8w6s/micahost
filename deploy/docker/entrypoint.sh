#!/bin/sh
# Micahost container entrypoint: env gate, then web + API under one
# supervisor. If either process exits, kill the other and exit with its
# code so Docker/compose restart policy sees the failure (no zombie
# half-up panel). SIGTERM/SIGINT are forwarded to both children.
#
# One-off commands pass through untouched so ops runbook steps work
# against the same image + volume WITHOUT booting the panel:
#   docker compose run --rm --no-deps micahost \
#     bun run server/restore.ts /restore-in/<file>.sqlite --force
# (Restore must never run under a live panel: its open SQLite handle
# would keep pointing at the pre-restore file.)
set -u
# Round4: DB/WAL/backup files created by either process (or a one-off
# restore) are private by default, matching systemd UMask=0077.
umask 077
cd "${MICAHOST_APP_DIR:-/app}" || exit 1

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

# Fail fast on broken production config before opening any port —
# same gate as systemd ExecStartPre on the Oracle path.
bun run scripts/check-env.ts || exit 1

mkdir -p "$(dirname "${MICAHOST_DB:-/data/micahost.sqlite}")" \
         "${MICAHOST_BACKUP_DIR:-/data/backups/files}"

bun run server/index.ts &
api_pid=$!
bun run dist/server/entry.mjs &
web_pid=$!

signalled=0
shutdown() {
  signalled=1
  kill -TERM "$api_pid" "$web_pid" 2>/dev/null
}
trap shutdown TERM INT

# POSIX sh has no wait -n; poll both children.
while kill -0 "$api_pid" 2>/dev/null && kill -0 "$web_pid" 2>/dev/null; do
  sleep 2
done

# One died (or we were signalled): stop the survivor, reap, propagate.
# A deliberate SIGTERM (docker compose down / update) is a clean stop,
# not a crash: exit 0 instead of the children's 143 so restart policy
# and monitoring do not read every deploy as a failure.
was_signalled=$signalled
kill -TERM "$api_pid" "$web_pid" 2>/dev/null
wait "$api_pid" 2>/dev/null; api_code=$?
wait "$web_pid" 2>/dev/null; web_code=$?
if [ "$was_signalled" -eq 1 ]; then exit 0; fi
if [ "$api_code" -ne 0 ]; then exit "$api_code"; fi
exit "$web_code"
