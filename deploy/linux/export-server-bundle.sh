#!/usr/bin/env bash
set -euo pipefail

# Export a private backup / server-to-server migration archive of qq-agy-bridge data & config
# (crash-consistent SQLite snapshot, memories, stickers, self-refs, persona, and config.json).
# Does NOT bundle third-party Linux QQ or SnowLuma binaries.
# Output permissions are strictly 0600 (contains tokens and private chat memories).
#
# Usage: sudo bash deploy/linux/export-server-bundle.sh [/root/qq-agy-backup.tar.gz]
umask 077

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run as root (sudo bash $0 [output-path])" >&2
  exit 1
fi

OUT="${1:-/root/qq-agy-backup.tar.gz}"
BRIDGE_DIR="${BRIDGE_DIR:-/opt/qq-agy-bridge}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "[backup] Collecting qq-agy-bridge config and persistent data..."
mkdir -p "$WORK/backup/data"

if [[ -f "$BRIDGE_DIR/config.json" && ! -L "$BRIDGE_DIR/config.json" ]]; then
  cp -P "$BRIDGE_DIR/config.json" "$WORK/backup/config.json"
  chmod 0600 "$WORK/backup/config.json"
fi

for sub in persona.md memory stickers self-refs qzone-daily.json qzone-daily-claims qzone-comments.json reminders.json memes.json owner-notes.json group-events.json recent-images.json combos.json events.json; do
  if [[ -L "$BRIDGE_DIR/data/$sub" ]]; then
    echo "WARNING: skipping symlinked data entry: $sub" >&2
    continue
  fi
  if [[ -e "$BRIDGE_DIR/data/$sub" ]]; then
    cp -aP "$BRIDGE_DIR/data/$sub" "$WORK/backup/data/$sub"
  fi
done
if [[ -f "$BRIDGE_DIR/data/searched-images/origins.json" && ! -L "$BRIDGE_DIR/data/searched-images/origins.json" ]]; then
  mkdir -p "$WORK/backup/data/searched-images"
  cp -P "$BRIDGE_DIR/data/searched-images/origins.json" "$WORK/backup/data/searched-images/origins.json"
fi
for claim in "$BRIDGE_DIR"/data/qzone-daily.claim*; do
  if [[ -f "$claim" && ! -L "$claim" ]]; then
    cp -P "$claim" "$WORK/backup/data/"
  fi
done

if [[ -f "$BRIDGE_DIR/data/memory.db" && ! -L "$BRIDGE_DIR/data/memory.db" ]]; then
  echo "[backup] Taking crash-consistent SQLite snapshot of memory.db..."
  DB_SNAP_DIR="$(mktemp -d)"
  trap 'rm -rf "$WORK" "$DB_SNAP_DIR"' EXIT
  if id -u hakimi >/dev/null 2>&1; then
    chown hakimi:hakimi "$DB_SNAP_DIR"
    chmod 0700 "$DB_SNAP_DIR"
    sudo -u hakimi /usr/local/bin/node -e '
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.prepare("VACUUM INTO ?").run(process.argv[2]);
      } finally { db.close(); }
    ' "$BRIDGE_DIR/data/memory.db" "$DB_SNAP_DIR/memory.db"
  else
    /usr/local/bin/node -e '
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.prepare("VACUUM INTO ?").run(process.argv[2]);
      } finally { db.close(); }
    ' "$BRIDGE_DIR/data/memory.db" "$DB_SNAP_DIR/memory.db"
  fi
  mv "$DB_SNAP_DIR/memory.db" "$WORK/backup/data/memory.db"
fi

find "$WORK/backup/data" -type d -exec chmod 0700 {} +
find "$WORK/backup/data" -type f -exec chmod 0600 {} +

echo "[backup] Creating private archive $OUT (mode 0600)..."
TMP_OUT="$(mktemp "$(dirname "$OUT")/.qq-agy-backup.XXXXXX")"
tar -C "$WORK" -czf "$TMP_OUT" backup
chmod 0600 "$TMP_OUT"
mv -f "$TMP_OUT" "$OUT"
ls -lh "$OUT"
echo "[backup] Done! Keep this archive private (contains tokens & chat memories)."
