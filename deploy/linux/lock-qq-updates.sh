#!/usr/bin/env bash
set -euo pipefail

# Lock Linux QQ 3.2.35 (internal package version 3.2.34-53644) so it cannot hot-update or self-upgrade.
QQ_DIR="${QQ_DIR:-/opt/QQ-3.2.35}"
HAKIMI_HOME="${HAKIMI_HOME:-/var/lib/hakimi}"
VERSIONS_DIR="$HAKIMI_HOME/.config/QQ/versions"
CONFIG_FILE="$VERSIONS_DIR/config.json"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run as root (sudo bash $0)" >&2
  exit 1
fi

echo "[lock-qq] Locking QQ binaries and hot-update directory..."

if [[ -L "$HAKIMI_HOME" || -L "$HAKIMI_HOME/.config" || -L "$HAKIMI_HOME/.config/QQ" || -L "$VERSIONS_DIR" ]]; then
  echo "ERROR: Refusing to operate on symlinked QQ config path under $HAKIMI_HOME" >&2
  exit 1
fi

if [[ -d "$QQ_DIR" && ! -L "$QQ_DIR" ]]; then
  chown -R root:root "$QQ_DIR"
  chmod -R a-w "$QQ_DIR"
fi

mkdir -p "$HAKIMI_HOME/.config/QQ"
chown hakimi:hakimi "$HAKIMI_HOME/.config" "$HAKIMI_HOME/.config/QQ"
chmod 0700 "$HAKIMI_HOME/.config" "$HAKIMI_HOME/.config/QQ"

# Unlock temporarily if already locked from a previous run
if [[ -d "$VERSIONS_DIR" ]]; then
  command -v chattr >/dev/null 2>&1 && chattr -R -i "$VERSIONS_DIR" 2>/dev/null || true
  chmod -R u+w "$VERSIONS_DIR" 2>/dev/null || true
fi

mkdir -p "$VERSIONS_DIR"
chown root:root "$VERSIONS_DIR"
chmod 0755 "$VERSIONS_DIR"

if [[ -L "$CONFIG_FILE" || -L "$VERSIONS_DIR/setting.json" ]]; then
  echo "ERROR: Refusing to overwrite symlinked config.json or setting.json under $VERSIONS_DIR" >&2
  exit 1
fi

# Remove any downloaded hot-update packages or version folders (including any stray symlinks)
find "$VERSIONS_DIR" -mindepth 1 -maxdepth 1 ! -name 'config.json' ! -name 'setting.json' -exec rm -rf {} +

TMP_CONFIG="$(mktemp "$VERSIONS_DIR/.config.json.XXXXXX")"
cat > "$TMP_CONFIG" <<'EOF'
{
  "baseVersion": "3.2.34-53644",
  "curVersion": "3.2.34-53644",
  "prevVersion": "",
  "onErrorVersions": [],
  "buildId": "53644",
  "unzipRetryCount": 0,
  "readyVersion": "",
  "readyInstaller": ""
}
EOF
chown root:root "$TMP_CONFIG"
chmod 0444 "$TMP_CONFIG"
mv -f "$TMP_CONFIG" "$CONFIG_FILE"

if [[ ! -f "$VERSIONS_DIR/setting.json" ]]; then
  TMP_SETTING="$(mktemp "$VERSIONS_DIR/.setting.json.XXXXXX")"
  echo '{"launcherCounts":1}' > "$TMP_SETTING"
  chown root:root "$TMP_SETTING"
  chmod 0444 "$TMP_SETTING"
  mv -f "$TMP_SETTING" "$VERSIONS_DIR/setting.json"
fi

# Ownership root:root + read-only mode prevents non-root user `hakimi` from writing updates
chown -hR root:root "$VERSIONS_DIR"
chmod 0444 "$CONFIG_FILE" "$VERSIONS_DIR/setting.json"
chmod 0555 "$VERSIONS_DIR"

# Extra immutable flag on ext4/real Linux servers (verify and warn if filesystem doesn't support it)
if command -v chattr >/dev/null 2>&1; then
  if chattr +i "$CONFIG_FILE" "$VERSIONS_DIR" 2>/dev/null; then
    echo "[lock-qq] Verified ext4 immutable flag (+i) on $VERSIONS_DIR"
  else
    echo "[lock-qq] WARNING: chattr +i not supported on this filesystem; relying on root:root 0555/0444 read-only lock." >&2
  fi
fi

echo "[lock-qq] Done: $QQ_DIR (read-only) and $VERSIONS_DIR (pinned to 3.2.34-53644 / QQ-3.2.35)."
