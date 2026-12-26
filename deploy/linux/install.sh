#!/usr/bin/env bash
set -euo pipefail

# Install / deploy qq-agy-bridge Linux server stack on Ubuntu 24.04 x86_64 (tuned for 2C4G servers).
#
# Usage:
#   sudo bash deploy/linux/install.sh [options]
#
# Options:
#   --bridge <dir>        Path to qq-agy-bridge source (default: repo root of this script)
#   --qq-dir <dir>        Installed Linux QQ 3.2.35 directory (default: auto-detect /opt/QQ-3.2.35 or /opt/QQ)
#   --snowluma-dir <dir>  Installed SnowLuma v2.4.2 directory (default: /opt/snowluma-2.4.2)
#   --bot-qq <qq>         Optional bot QQ number to write into config.json
#   --proxy <url>         Optional proxy ONLY for agy CLI child process (QQ/SnowLuma/bridge stay DIRECT)

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run as root (sudo bash $0 ...)" >&2
  exit 1
fi

umask 022

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BRIDGE_SRC=""
QQ_DST=""
SL_DST="/opt/snowluma-2.4.2"
BOT_QQ=""
PROXY_URL=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bridge) BRIDGE_SRC="$2"; shift 2 ;;
    --qq-dir) QQ_DST="$2"; shift 2 ;;
    --snowluma-dir) SL_DST="$2"; shift 2 ;;
    --bot-qq) BOT_QQ="$2"; shift 2 ;;
    --proxy) PROXY_URL="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [[ -n "$BOT_QQ" && ! "$BOT_QQ" =~ ^[1-9][0-9]{4,19}$ ]]; then
  echo "Invalid --bot-qq: $BOT_QQ" >&2
  exit 2
fi

if [[ -z "$BRIDGE_SRC" ]]; then
  if [[ -f "$SCRIPT_DIR/../../src/index.js" ]]; then
    BRIDGE_SRC="$(cd "$SCRIPT_DIR/../.." && pwd)"
  else
    echo "Cannot locate qq-agy-bridge source; pass --bridge <path>" >&2
    exit 1
  fi
fi

if [[ -z "$QQ_DST" ]]; then
  if [[ -x "/opt/QQ-3.2.35/qq" ]]; then
    QQ_DST="/opt/QQ-3.2.35"
  elif [[ -x "/opt/QQ/qq" ]]; then
    QQ_DST="/opt/QQ"
  else
    QQ_DST="/opt/QQ-3.2.35"
  fi
fi

HAKIMI_HOME="/var/lib/hakimi"
BRIDGE_DST="/opt/qq-agy-bridge"

echo "=== [1/6] Creating service user 'hakimi' & trusted directories ==="
if ! id hakimi >/dev/null 2>&1; then
  useradd --system --home-dir "$HAKIMI_HOME" --create-home --shell /bin/bash hakimi
fi
mkdir -p "$HAKIMI_HOME" /etc/hakimi /usr/local/bin
chown hakimi:hakimi "$HAKIMI_HOME"
chmod 0750 "$HAKIMI_HOME"
chown root:root /usr/local /usr/local/bin /etc/hakimi
chmod 0755 /usr/local /usr/local/bin /etc/hakimi

echo "=== [2/6] Installing Ubuntu 24.04 runtime dependencies (incl. ffmpeg & Pillow) ==="
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
PKGS=(
  xvfb scrot xdotool ffmpeg curl ca-certificates xz-utils tar python3 python3-pil bubblewrap
  libnss3 libnspr4 libdrm2 libdbus-1-3 libxkbcommon0 libxcomposite1
  libxdamage1 libxfixes3 libxrandr2 libgbm1 libxshmfence1 libnotify4
  libsecret-1-0 libxcb-dri3-0 libxtst6 libxss1 libpci3 fonts-noto-cjk
)
for pkg in libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libasound2t64 libgtk-3-0t64 libvips42t64; do
  if apt-cache show "$pkg" >/dev/null 2>&1; then
    PKGS+=("$pkg")
  else
    PKGS+=("${pkg%t64}")
  fi
done
apt-get install -y -qq --no-install-recommends "${PKGS[@]}"

# Allow unprivileged bubblewrap user namespaces on Ubuntu 24.04 without disabling global AppArmor
if [[ -d /etc/apparmor.d ]] && command -v apparmor_parser >/dev/null 2>&1; then
  cat > /etc/apparmor.d/bwrap <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
EOF
  apparmor_parser -r /etc/apparmor.d/bwrap 2>/dev/null || true
fi

echo "=== [3/6] Ensuring Node.js 24+ and Linux agy CLI (root-owned) ==="
NEED_NODE=1
if [[ -x /usr/local/bin/node ]]; then
  NODE_MAJOR="$(/usr/local/bin/node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
  if [[ "$NODE_MAJOR" -ge 24 ]]; then
    NEED_NODE=0
    chown root:root /usr/local/bin/node
    chmod 0755 /usr/local/bin/node
    echo "Found Node.js $(/usr/local/bin/node -v), skipping install."
  fi
fi
if [[ "$NEED_NODE" -eq 1 ]]; then
  NODE_VER="v24.19.0"
  ARCH="$(uname -m)"
  if [[ "$ARCH" != "x86_64" ]]; then
    echo "Unsupported arch: $ARCH (expected x86_64)" >&2
    exit 1
  fi
  echo "Installing Node.js $NODE_VER..."
  NODE_TMP="$(mktemp -d)"
  trap 'rm -rf "$NODE_TMP"' EXIT
  curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz" -o "$NODE_TMP/node.tar.xz"
  curl -fsSL "https://nodejs.org/dist/${NODE_VER}/SHASUMS256.txt" -o "$NODE_TMP/SHASUMS256.txt"
  (cd "$NODE_TMP" && grep " node-${NODE_VER}-linux-x64.tar.xz$" SHASUMS256.txt | sed "s/node-${NODE_VER}-linux-x64.tar.xz/node.tar.xz/" | sha256sum -c -)
  tar --no-same-owner -C /usr/local --strip-components=1 -xJf "$NODE_TMP/node.tar.xz"
  chown -R root:root /usr/local/bin/node /usr/local/bin/npm /usr/local/bin/npx /usr/local/lib/node_modules 2>/dev/null || true
  chmod 0755 /usr/local/bin/node
  rm -rf "$NODE_TMP"
  trap - EXIT
  echo "Installed Node.js $(/usr/local/bin/node -v)"
fi

if [[ ! -x /usr/local/bin/agy ]]; then
  echo "Installing Linux agy CLI..."
  TMP_AGY_HOME="$(mktemp -d)"
  HOME="$TMP_AGY_HOME" bash -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash'
  AGY_FOUND="$(find "$TMP_AGY_HOME" -maxdepth 4 -name agy -type f -executable 2>/dev/null | head -n 1 || true)"
  if [[ -z "$AGY_FOUND" ]]; then
    rm -rf "$TMP_AGY_HOME"
    echo "ERROR: Linux agy CLI installation did not produce an executable binary." >&2
    exit 1
  fi
  install -m 0755 -o root -g root "$AGY_FOUND" /usr/local/bin/agy
  rm -rf "$TMP_AGY_HOME"
  echo "Installed agy $(/usr/local/bin/agy --version 2>/dev/null || true)"
else
  chown root:root /usr/local/bin/agy
  chmod 0755 /usr/local/bin/agy
fi

echo "=== [4/6] Checking Linux QQ 3.2.35 & SnowLuma v2.4.2 directories ==="
if [[ -x "$QQ_DST/qq" ]]; then
  echo "Found Linux QQ at $QQ_DST; locking auto-updates..."
  QQ_DIR="$QQ_DST" bash "$SCRIPT_DIR/lock-qq-updates.sh"
else
  echo "NOTE: Linux QQ not found at $QQ_DST yet."
  echo "      Please install Linux QQ 3.2.35 (x86_64, 3.2.34-53644) into $QQ_DST, then run:"
  echo "      sudo QQ_DIR=$QQ_DST bash $BRIDGE_DST/deploy/linux/lock-qq-updates.sh"
fi

if [[ -x "$SL_DST/launcher.sh" ]]; then
  echo "Found SnowLuma at $SL_DST; normalizing runtime directory permissions..."
  mkdir -p "$SL_DST/config" "$SL_DST/data" "$SL_DST/logs"
  chown -R hakimi:hakimi "$SL_DST/config" "$SL_DST/data" "$SL_DST/logs"
  chmod 0700 "$SL_DST/config" "$SL_DST/data" "$SL_DST/logs"
else
  echo "NOTE: SnowLuma not found at $SL_DST yet."
  echo "      Please download official SnowLuma v2.4.2 (linux-x64) from:"
  echo "      https://github.com/SnowLuma/SnowLuma/releases"
  echo "      Unpack into $SL_DST and follow README.md to accept its EULA & configure OneBot v11."
fi

echo "=== [5/6] Deploying qq-agy-bridge & normalizing strict permissions ==="
mkdir -p "$BRIDGE_DST"
SRC_REAL="$(realpath "$BRIDGE_SRC")"
DST_REAL="$(realpath "$BRIDGE_DST")"

if [[ "$SRC_REAL" != "$DST_REAL" ]]; then
  for item in src scripts tests deploy package.json config.example.json start.sh; do
    if [[ -e "$BRIDGE_SRC/$item" ]]; then
      rm -rf "$BRIDGE_DST/$item"
      cp -r "$BRIDGE_SRC/$item" "$BRIDGE_DST/$item"
    fi
  done
else
  echo "Source equals destination ($DST_REAL); skipping self-copy and normalizing permissions."
fi

for item in src scripts tests deploy package.json config.example.json start.sh; do
  if [[ -e "$BRIDGE_DST/$item" ]]; then
    chown -R root:root "$BRIDGE_DST/$item"
    if [[ -d "$BRIDGE_DST/$item" ]]; then
      find "$BRIDGE_DST/$item" -type d -exec chmod 0755 {} +
      find "$BRIDGE_DST/$item" -type f -exec chmod 0644 {} +
    else
      chmod 0644 "$BRIDGE_DST/$item"
    fi
  fi
done
chown root:root "$BRIDGE_DST"
chmod 0755 "$BRIDGE_DST" "$BRIDGE_DST/start.sh"
find "$BRIDGE_DST/deploy/linux" -maxdepth 1 -type f -name '*.sh' -exec chmod 0755 {} + 2>/dev/null || true

mkdir -p "$BRIDGE_DST/data/self-refs"
if [[ ! -f "$BRIDGE_DST/data/persona.md" && -f "$BRIDGE_SRC/data/persona.example.md" ]]; then
  cp "$BRIDGE_SRC/data/persona.example.md" "$BRIDGE_DST/data/persona.md"
fi

if [[ ! -f "$BRIDGE_DST/config.json" ]]; then
  cp "$BRIDGE_DST/config.example.json" "$BRIDGE_DST/config.json"
  BRIDGE_CFG="$BRIDGE_DST/config.json" BOT_QQ="$BOT_QQ" /usr/local/bin/node -e '
    const fs = require("node:fs");
    const p = process.env.BRIDGE_CFG;
    const c = JSON.parse(fs.readFileSync(p, "utf8"));
    if (process.env.BOT_QQ) c.bot = { ...c.bot, selfId: process.env.BOT_QQ };
    c.brain = { ...c.brain, agyBin: "/usr/local/bin/agy" };
    fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  '
fi

chown -R hakimi:hakimi "$BRIDGE_DST/data"
find "$BRIDGE_DST/data" -type d -exec chmod 0700 {} +
find "$BRIDGE_DST/data" -type f -exec chmod 0600 {} +
chown hakimi:hakimi "$BRIDGE_DST/config.json"
chmod 0600 "$BRIDGE_DST/config.json"

# Dedicated AGY_PROXY_URL env file (ONLY applied to agy child process; QQ, SnowLuma & bridge Node stay DIRECT!)
if [[ -n "$PROXY_URL" ]]; then
  if [[ "$PROXY_URL" =~ [[:cntrl:]\;\`\$] ]]; then
    echo "ERROR: Invalid characters in --proxy URL." >&2
    exit 2
  fi
  cat > /etc/hakimi/proxy.env <<EOF
# Dedicated proxy for agy CLI child process only (QQ, SnowLuma, and bridge HTTP/media stay DIRECT).
AGY_PROXY_URL=${PROXY_URL}
EOF
  chmod 0640 /etc/hakimi/proxy.env
  chown root:hakimi /etc/hakimi/proxy.env
elif [[ ! -f /etc/hakimi/proxy.env ]]; then
  cat > /etc/hakimi/proxy.env <<'EOF'
# Optional dedicated proxy for agy CLI child process only.
# QQ, SnowLuma, and bridge Node HTTP calls do NOT use this proxy.
# AGY_PROXY_URL=http://127.0.0.1:7897
EOF
  chmod 0640 /etc/hakimi/proxy.env
  chown root:hakimi /etc/hakimi/proxy.env
fi

echo "=== [6/6] Installing 2C4G-tuned systemd services ==="
cat > /etc/systemd/system/hakimi-xdpy.service <<'EOF'
[Unit]
Description=Hakimi Virtual X Display (:99)
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/Xvfb :99 -screen 0 1280x800x24 -nolisten tcp
Restart=always
RestartSec=3s
CPUWeight=50
MemoryHigh=256M
MemoryMax=384M
TasksMax=64

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/hakimi-snowluma.service <<EOF
[Unit]
Description=SnowLuma Protocol Endpoint (OneBot v11)
After=network-online.target hakimi-xdpy.service
Wants=network-online.target hakimi-xdpy.service

[Service]
Type=simple
User=hakimi
Group=hakimi
UMask=0077
WorkingDirectory=${SL_DST}
Environment=HOME=/var/lib/hakimi
Environment=DISPLAY=:99
Environment=NODE_OPTIONS=--max-old-space-size=384
ExecStart=${SL_DST}/launcher.sh
Restart=on-failure
RestartSec=8s
TimeoutStopSec=45s
KillMode=control-group
NoNewPrivileges=true
CapabilityBoundingSet=CAP_SYS_PTRACE
AmbientCapabilities=CAP_SYS_PTRACE
CPUWeight=120
MemoryHigh=384M
MemoryMax=512M
TasksMax=128

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/hakimi-qq.service <<EOF
[Unit]
Description=Linux QQ 3.2.35 (Update-Locked)
After=network-online.target hakimi-xdpy.service hakimi-snowluma.service
Wants=network-online.target hakimi-snowluma.service

[Service]
Type=simple
User=hakimi
Group=hakimi
WorkingDirectory=${QQ_DST}
Environment=HOME=/var/lib/hakimi
Environment=DISPLAY=:99
ExecStart=${QQ_DST}/qq --no-sandbox
Restart=on-failure
RestartSec=10s
TimeoutStopSec=30s
KillMode=control-group
NoNewPrivileges=true
CPUWeight=100
MemoryHigh=950M
MemoryMax=1350M
TasksMax=512

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/hakimi-bridge.service <<'EOF'
[Unit]
Description=QQ Antigravity Bridge (qq-agy-bridge)
After=network-online.target hakimi-snowluma.service hakimi-qq.service
Wants=network-online.target

[Service]
Type=simple
User=hakimi
Group=hakimi
UMask=0077
WorkingDirectory=/opt/qq-agy-bridge
Environment=HOME=/var/lib/hakimi
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=NODE_OPTIONS=--max-old-space-size=384
EnvironmentFile=-/etc/hakimi/proxy.env
ExecStart=/opt/qq-agy-bridge/start.sh
Restart=on-failure
RestartSec=5s
TimeoutStopSec=30s
KillMode=control-group
CPUWeight=150
MemoryHigh=900M
MemoryMax=1200M
TasksMax=192

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable hakimi-xdpy.service hakimi-snowluma.service hakimi-qq.service hakimi-bridge.service

echo "=== Install complete! ==="
echo "Next steps (see README.md for full configuration details):"
echo "  1. Ensure Linux QQ 3.2.35 is in ${QQ_DST} and run lock-qq-updates.sh"
echo "  2. Ensure official SnowLuma v2.4.2 is in ${SL_DST} and configure OneBot v11 (WS 3001 / HTTP 3000)"
echo "  3. Edit /opt/qq-agy-bridge/config.json and /opt/qq-agy-bridge/data/persona.md"
echo "  4. Sign in agy CLI:  sudo bash /opt/qq-agy-bridge/deploy/linux/agy-login.sh"
echo "  5. Start QQ stack:   sudo systemctl start hakimi-xdpy hakimi-snowluma hakimi-qq"
echo "  6. Grab QQ QR code:  sudo bash /opt/qq-agy-bridge/deploy/linux/grab-qr.sh --out /tmp/qq-qr.png"
echo "  7. Start bridge:     sudo systemctl start hakimi-bridge"
echo "  8. Check health:     curl -s http://127.0.0.1:3199/health"
