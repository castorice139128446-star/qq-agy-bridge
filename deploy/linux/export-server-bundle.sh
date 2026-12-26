#!/usr/bin/env bash
set -euo pipefail

# Export a self-contained migration bundle for a future Ubuntu 24.04 x86_64 cloud server (2C4G recommended).
# Output permissions are strictly 0600 (contains config.json tokens and private chat memories).
# Output: /root/hakimi-linux-bundle.tar.gz (or path passed as $1)
umask 077

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run as root (sudo bash $0 [output-path])" >&2
  exit 1
fi

OUT="${1:-/root/hakimi-linux-bundle.tar.gz}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "[export] Collecting qq-agy-bridge (code + data, excluding transient cache/logs)..."
mkdir -p "$WORK/bundle/qq-agy-bridge/data"
for item in src scripts tests deploy package.json config.example.json config.json start.sh; do
  if [[ -e "/opt/qq-agy-bridge/$item" ]]; then
    cp -r "/opt/qq-agy-bridge/$item" "$WORK/bundle/qq-agy-bridge/$item"
  fi
done

# Normalize code permissions inside exported bundle (no 777 leakage)
for item in src scripts tests deploy package.json config.example.json start.sh; do
  if [[ -d "$WORK/bundle/qq-agy-bridge/$item" ]]; then
    find "$WORK/bundle/qq-agy-bridge/$item" -type d -exec chmod 0755 {} +
    find "$WORK/bundle/qq-agy-bridge/$item" -type f -exec chmod 0644 {} +
  elif [[ -f "$WORK/bundle/qq-agy-bridge/$item" ]]; then
    chmod 0644 "$WORK/bundle/qq-agy-bridge/$item"
  fi
done
chmod 0755 "$WORK/bundle/qq-agy-bridge/start.sh" 2>/dev/null || true
find "$WORK/bundle/qq-agy-bridge/deploy/linux" -maxdepth 1 -type f -name '*.sh' -exec chmod 0755 {} + 2>/dev/null || true
chmod 0600 "$WORK/bundle/qq-agy-bridge/config.json" 2>/dev/null || true

for sub in persona.md memory stickers self-refs qzone-daily.json qzone-comments.json reminders.json; do
  if [[ -e "/opt/qq-agy-bridge/data/$sub" ]]; then
    cp -r "/opt/qq-agy-bridge/data/$sub" "$WORK/bundle/qq-agy-bridge/data/$sub"
  fi
done
for claim in /opt/qq-agy-bridge/data/qzone-daily.claim*; do
  if [[ -f "$claim" ]]; then
    cp "$claim" "$WORK/bundle/qq-agy-bridge/data/"
  fi
done
find "$WORK/bundle/qq-agy-bridge/data" -type d -exec chmod 0700 {} +
find "$WORK/bundle/qq-agy-bridge/data" -type f -exec chmod 0600 {} +

if [[ -f "/opt/qq-agy-bridge/data/memory.db" ]]; then
  echo "[export] Taking crash-consistent SQLite snapshot of memory.db..."
  /usr/local/bin/node -e '
    const { DatabaseSync } = require("node:sqlite");
    const out = process.argv[1].replace(/'\''/g, "'\'''\''");
    const db = new DatabaseSync("/opt/qq-agy-bridge/data/memory.db", { readOnly: true });
    db.exec("VACUUM INTO '\''" + out + "'\''");
    db.close();
  ' "$WORK/bundle/memory-snapshot.db"
  chmod 0600 "$WORK/bundle/memory-snapshot.db"
fi

echo "[export] Packing QQ-3.2.35 and clean SnowLuma 2.4.0..."
tar -C /opt -czf "$WORK/bundle/QQ-3.2.35.tar.gz" QQ-3.2.35
tar -C /opt --exclude="snowluma-2.4.0/config" --exclude="snowluma-2.4.0/data" --exclude="snowluma-2.4.0/logs" -czf "$WORK/bundle/snowluma-2.4.0-clean.tar.gz" snowluma-2.4.0
install -m 0755 /opt/qq-agy-bridge/deploy/linux/install.sh "$WORK/bundle/install.sh"
install -m 0755 /opt/qq-agy-bridge/deploy/linux/lock-qq-updates.sh "$WORK/bundle/lock-qq-updates.sh"
install -m 0755 /opt/qq-agy-bridge/deploy/linux/agy-login.sh "$WORK/bundle/agy-login.sh"
install -m 0755 /opt/qq-agy-bridge/deploy/linux/grab-qr.sh "$WORK/bundle/grab-qr.sh"

echo "[export] Creating private bundle $OUT (mode 0600)..."
tar -C "$WORK" -czf "$OUT" bundle
chmod 0600 "$OUT" 2>/dev/null || true
ls -lh "$OUT"
echo "[export] Done! Keep this archive private (contains tokens & chat memories)."
echo "[export] On a new Ubuntu 24.04 x86_64 (2C4G) server, upload $OUT and run:"
echo "  tar -xzf $(basename "$OUT") && sudo bash bundle/install.sh --stage \$PWD/bundle --bridge \$PWD/bundle/qq-agy-bridge"
