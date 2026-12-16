#!/bin/bash
# Pull a consistent copy of the server's databases into server-backup/ here: state.db, and state-<lang>.db for
# each language profile.
#
# The server holds the live data and no backup credentials; the laptop's daily restic job runs this first
# (ExecStartPre in ~/.config/systemd/user/restic-backup@frequent.service.d/), so the copy ends up in the backup.
#
#   scripts/pull_server_backup.sh [ssh-host]     # default: $PT_SERVER, else "rdwhite-vps" (~/.ssh/config)
#
# Restore: stop the container, copy server-backup/state.db and state-*.db to ~/mytube/data/ on the server, start it again.
set -euo pipefail

HOST="${1:-${PT_SERVER:-rdwhite-vps}}"
REMOTE_DIR="${PT_SERVER_DIR:-mytube}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/server-backup"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15)

# After a resume the network can take a while; the backup job that calls this shouldn't wait for ever.
for attempt in 1 2 3 4 5 6; do
    "${SSH[@]}" "$HOST" true 2>/dev/null && break
    [ "$attempt" -eq 6 ] && { echo "mytube backup: $HOST unreachable, keeping the previous copy" >&2; exit 1; }
    sleep 20
done

umask 077
mkdir -p "$DEST"
TMP="$(mktemp -d "$DEST/.incoming.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# SQLite's online backup of each database, run inside the container: safe while the server is writing.
"${SSH[@]}" "$HOST" "cd $REMOTE_DIR && docker compose exec -T web python -c '
import pathlib, sqlite3
out = pathlib.Path(\"/app/data/backup-snapshot\")
out.mkdir(exist_ok=True)
for f in [pathlib.Path(\"/app/data/state.db\"), *pathlib.Path(\"/app/data\").glob(\"state-*.db\")]:
    src, dst = sqlite3.connect(f), sqlite3.connect(out / f.name)
    src.backup(dst)
    dst.close()
    src.close()
'"
scp -q -o BatchMode=yes "$HOST:$REMOTE_DIR/data/backup-snapshot/*.db" "$TMP/"
"${SSH[@]}" "$HOST" "rm -rf $REMOTE_DIR/data/backup-snapshot"

for f in "$TMP"/*.db; do
    CHECK="$(python3 -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("pragma integrity_check").fetchone()[0])' "$f")"
    [ "$CHECK" = "ok" ] || { echo "mytube backup: $(basename "$f") failed its integrity check ($CHECK)" >&2; exit 1; }
done
[ -f "$TMP/state.db" ] || { echo "mytube backup: no state.db came down" >&2; exit 1; }

for f in "$TMP"/*.db; do
    mv -f "$f" "$DEST/$(basename "$f")"
    echo "mytube backup: $(basename "$f") ($(du -h "$DEST/$(basename "$f")" | cut -f1)) pulled from $HOST"
done
date -Is > "$DEST/pulled-at"
