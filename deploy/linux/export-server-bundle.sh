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

if [[ -f "$BRIDGE_DIR/config.json" ]]; then
  cp "$BRIDGE_DIR/config.json" "$WORK/backup/config.json"
  chmod 0600 "$WORK/backup/config.json"
fi

for sub in persona.md memory stickers self-refs qzone-daily.json qzone-comments.json reminders.json memes.json combos.json events.json; do
  if [[ -e "$BRIDGE_DIR/data/$sub" ]]; then
    cp -r "$BRIDGE_DIR/data/$sub" "$WORK/backup/data/$sub"
  fi
done
for claim in "$BRIDGE_DIR"/data/qzone-daily.claim*; do
  if [[ -f "$claim" ]]; then
    cp "$claim" "$WORK/backup/data/"
  fi
done

if [[ -f "$BRIDGE_DIR/data/memory.db" ]]; then
  echo "[backup] Taking crash-consistent SQLite snapshot of memory.db..."
  /usr/local/bin/node -e '
    const { DatabaseSync } = require("node:sqlite");
    const out = process.argv[2].replace(/'\''/g, "'\'''\''");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    db.exec("VACUUM INTO '\''" + out + "'\''");
    db.close();
  ' "$BRIDGE_DIR/data/memory.db" "$WORK/backup/data/memory.db"
fi

find "$WORK/backup/data" -type d -exec chmod 0700 {} +
find "$WORK/backup/data" -type f -exec chmod 0600 {} +

echo "[backup] Creating private archive $OUT (mode 0600)..."
tar -C "$WORK" -czf "$OUT" backup
chmod 0600 "$OUT" 2>/dev/null || true
ls -lh "$OUT"
echo "[backup] Done! Keep this archive private (contains tokens & chat memories)."
