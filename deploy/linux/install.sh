#!/usr/bin/env bash
set -euo pipefail

# Install / deploy Hakimi (吉米奈) full Linux stack on Ubuntu 24.04 x86_64 (tuned for 2C4G).
# Works identically on local WSL2 Ubuntu 24.04 (with systemd=true) and any real Ubuntu 24.04 VPS.
#
# Expected files in STAGE_DIR (default: directory containing this script or passed via --stage):
#   - QQ-3.2.35.tar.gz
#   - snowluma-2.4.0-clean.tar.gz
#   - qq-agy-bridge/ (or --bridge <path>)

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run as root (sudo bash $0 ...)" >&2
  exit 1
fi

umask 022

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
STAGE_DIR="$SCRIPT_DIR"
BRIDGE_SRC=""
BOT_QQ=""
PROXY_URL=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --stage) STAGE_DIR="$2"; shift 2 ;;
    --bridge) BRIDGE_SRC="$2"; shift 2 ;;
    --bot-qq) BOT_QQ="$2"; shift 2 ;;
    --proxy) PROXY_URL="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [[ ! "$BOT_QQ" =~ ^[1-9][0-9]{4,19}$ ]]; then
  echo "Please provide a valid bot QQ via --bot-qq <QQ号>" >&2
  exit 2
fi

if [[ -z "$BRIDGE_SRC" ]]; then
  if [[ -f "$SCRIPT_DIR/../../src/index.js" ]]; then
    BRIDGE_SRC="$(cd "$SCRIPT_DIR/../.." && pwd)"
  elif [[ -d "$STAGE_DIR/qq-agy-bridge" ]]; then
    BRIDGE_SRC="$STAGE_DIR/qq-agy-bridge"
  else
    echo "Cannot locate qq-agy-bridge source; pass --bridge <path>" >&2
    exit 1
  fi
fi

HAKIMI_HOME="/var/lib/hakimi"
BRIDGE_DST="/opt/qq-agy-bridge"
QQ_DST="/opt/QQ-3.2.35"
SL_DST="/opt/snowluma-2.4.0"

echo "=== [1/7] Creating service user 'hakimi' & trusted directories ==="
if ! id hakimi >/dev/null 2>&1; then
  useradd --system --home-dir "$HAKIMI_HOME" --create-home --shell /bin/bash hakimi
fi
mkdir -p "$HAKIMI_HOME" /etc/hakimi /usr/local/bin
chown hakimi:hakimi "$HAKIMI_HOME"
chmod 0750 "$HAKIMI_HOME"
chown root:root /usr/local /usr/local/bin /etc/hakimi
chmod 0755 /usr/local /usr/local/bin /etc/hakimi

echo "=== [2/7] Installing Ubuntu 24.04 runtime dependencies ==="
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
PKGS=(
  xvfb scrot xdotool curl ca-certificates xz-utils tar python3 python3-pil bubblewrap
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

echo "=== [3/7] Ensuring Node.js 24+ and Linux agy CLI (root-owned) ==="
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

echo "=== [4/7] Deploying Linux QQ 3.2.35 and SnowLuma 2.4.0 ==="
# Stop services in reverse dependency order before upgrading binaries
if pidof systemd >/dev/null 2>&1; then
  systemctl stop hakimi-bridge.service 2>/dev/null || true
  systemctl stop hakimi-qq.service 2>/dev/null || true
  systemctl stop hakimi-snowluma.service 2>/dev/null || true
fi

if [[ -f "$STAGE_DIR/QQ-3.2.35.tar.gz" ]]; then
  if [[ -d "$QQ_DST" ]]; then
    chmod -R u+w "$QQ_DST" 2>/dev/null || true
    rm -rf "$QQ_DST"
  fi
  tar --no-same-owner -C /opt -xzf "$STAGE_DIR/QQ-3.2.35.tar.gz"
elif [[ ! -x "$QQ_DST/qq" ]]; then
  echo "ERROR: $STAGE_DIR/QQ-3.2.35.tar.gz not found and $QQ_DST/qq is not installed." >&2
  exit 1
fi

if [[ -f "$STAGE_DIR/snowluma-2.4.0-clean.tar.gz" ]]; then
  TMP_SL=""
  if [[ -d "$SL_DST" ]]; then
    TMP_SL="$(mktemp -d)"
    for keep in config data logs; do
      if [[ -d "$SL_DST/$keep" ]]; then
        cp -a "$SL_DST/$keep" "$TMP_SL/"
      fi
    done
  fi
  rm -rf "$SL_DST"
  tar --no-same-owner -C /opt -xzf "$STAGE_DIR/snowluma-2.4.0-clean.tar.gz"
  mkdir -p "$SL_DST/config" "$SL_DST/data" "$SL_DST/logs"
  if [[ -n "$TMP_SL" ]]; then
    for keep in config data logs; do
      if [[ -d "$TMP_SL/$keep" ]]; then
        cp -a "$TMP_SL/$keep/." "$SL_DST/$keep/"
      fi
    done
    rm -rf "$TMP_SL"
  fi
  # Program files owned by root:root (read-only for hakimi); only runtime dirs owned by hakimi
  chown -R root:root "$SL_DST"
  chmod +x "$SL_DST/launcher.sh" "$SL_DST/node" 2>/dev/null || true
  chown -R hakimi:hakimi "$SL_DST/config" "$SL_DST/data" "$SL_DST/logs"
  chmod 0700 "$SL_DST/config" "$SL_DST/data" "$SL_DST/logs"
elif [[ ! -x "$SL_DST/launcher.sh" ]]; then
  echo "ERROR: $STAGE_DIR/snowluma-2.4.0-clean.tar.gz not found and $SL_DST is not installed." >&2
  exit 1
else
  # Normalize permissions even on in-place upgrade
  chown -R root:root "$SL_DST"
  chmod +x "$SL_DST/launcher.sh" "$SL_DST/node" 2>/dev/null || true
  mkdir -p "$SL_DST/config" "$SL_DST/data" "$SL_DST/logs"
  chown -R hakimi:hakimi "$SL_DST/config" "$SL_DST/data" "$SL_DST/logs"
  chmod 0700 "$SL_DST/config" "$SL_DST/data" "$SL_DST/logs"
fi

# Lock QQ updates
bash "$SCRIPT_DIR/lock-qq-updates.sh"

echo "=== [5/7] Configuring SnowLuma 2.4.0 OneBot v11 (127.0.0.1:3000/3001) ==="
mkdir -p "$SL_DST/config"
if [[ ! -f "$SL_DST/config/consent.json" ]]; then
  cat > "$SL_DST/config/consent.json" <<'EOF'
{
  "version": "dcb31a7b03a0b64d",
  "acceptedAt": "2026-12-22T06:00:00.000Z"
}
EOF
fi
if [[ ! -f "$SL_DST/config/runtime.json" ]]; then
  cat > "$SL_DST/config/runtime.json" <<'EOF'
{
  "webuiPort": 5099,
  "hookAutoLoad": true,
  "webuiHost": "127.0.0.1",
  "webuiTls": {
    "enabled": false
  },
  "trustProxy": "",
  "logMaxTotalMb": 512,
  "logRetainDays": 7,
  "logPerUin": false
}
EOF
fi

ONEBOT_CFG="$SL_DST/config/onebot_${BOT_QQ}.json"
if [[ ! -f "$ONEBOT_CFG" ]]; then
  OB_WS_TOKEN="$(/usr/local/bin/node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')"
  OB_HTTP_TOKEN="$OB_WS_TOKEN"
  OB_WS_TOKEN="$OB_WS_TOKEN" OB_HTTP_TOKEN="$OB_HTTP_TOKEN" ONEBOT_CFG="$ONEBOT_CFG" /usr/local/bin/node -e '
    const fs = require("node:fs");
    const cfg = {
      mode: "snapshot",
      networks: {
        httpServers: [{
          name: "http-default",
          accessToken: process.env.OB_HTTP_TOKEN,
          messageFormat: "array",
          reportSelfMessage: false,
          host: "127.0.0.1",
          port: 3000,
          path: "/",
          enableWebSocket: false,
          enableSse: false
        }],
        httpClients: [],
        wsServers: [{
          name: "ws-default",
          accessToken: process.env.OB_WS_TOKEN,
          messageFormat: "array",
          reportSelfMessage: false,
          host: "127.0.0.1",
          port: 3001,
          path: "/",
          role: "Universal"
        }],
        wsClients: []
      },
      statusCommand: { enabled: false, swallow: false, cooldownSeconds: 5, trigger: "#sl" },
      historySync: { enabled: false },
      notifications: { channelIds: [] }
    };
    fs.writeFileSync(process.env.ONEBOT_CFG, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  '
else
  OB_WS_TOKEN="$(ONEBOT_CFG="$ONEBOT_CFG" /usr/local/bin/node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.env.ONEBOT_CFG,"utf8")); console.log(c.networks?.wsServers?.[0]?.accessToken || "")')"
  OB_HTTP_TOKEN="$(ONEBOT_CFG="$ONEBOT_CFG" /usr/local/bin/node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.env.ONEBOT_CFG,"utf8")); console.log(c.networks?.httpServers?.[0]?.accessToken || c.networks?.wsServers?.[0]?.accessToken || "")')"
fi
chown -R hakimi:hakimi "$SL_DST/config"
find "$SL_DST/config" -type f -exec chmod 0600 {} +
chmod 0700 "$SL_DST/config"

echo "=== [6/7] Deploying qq-agy-bridge & normalizing strict permissions ==="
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

# Strictly root-owned code & deploy scripts (non-writable by runtime user hakimi)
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

# Migrate persistent data only on first install (prefer crash-consistent SQLite snapshot)
mkdir -p "$BRIDGE_DST/data"
if [[ "$SRC_REAL" != "$DST_REAL" ]]; then
  if [[ -f "$STAGE_DIR/memory-snapshot.db" && ! -e "$BRIDGE_DST/data/memory.db" ]]; then
    cp "$STAGE_DIR/memory-snapshot.db" "$BRIDGE_DST/data/memory.db"
  elif [[ -f "$BRIDGE_SRC/data/memory.db" && ! -e "$BRIDGE_DST/data/memory.db" ]]; then
    SRC_DB="$BRIDGE_SRC/data/memory.db" DST_DB="$BRIDGE_DST/data/memory.db" /usr/local/bin/node -e '
      const { DatabaseSync } = require("node:sqlite");
      const out = process.env.DST_DB.replace(/'\''/g, "'\'''\''");
      const db = new DatabaseSync(process.env.SRC_DB, { readOnly: true });
      db.exec("VACUUM INTO '\''" + out + "'\''");
      db.close();
    '
  fi
  if [[ -d "$BRIDGE_SRC/data" ]]; then
    for sub in persona.md memory stickers self-refs qzone-daily.json qzone-comments.json reminders.json; do
      if [[ -e "$BRIDGE_SRC/data/$sub" && ! -e "$BRIDGE_DST/data/$sub" ]]; then
        cp -r "$BRIDGE_SRC/data/$sub" "$BRIDGE_DST/data/$sub"
      fi
    done
  fi
fi

# Generate/update Linux config.json safely via env vars (no code interpolation)
if [[ "$SRC_REAL" != "$DST_REAL" && -f "$BRIDGE_SRC/config.json" && ! -f "$BRIDGE_DST/config.json" ]]; then
  cp "$BRIDGE_SRC/config.json" "$BRIDGE_DST/config.json"
fi
if [[ -f "$BRIDGE_DST/config.json" && -n "${OB_WS_TOKEN:-}" ]]; then
  BRIDGE_CFG="$BRIDGE_DST/config.json" OB_WS_TOKEN="$OB_WS_TOKEN" OB_HTTP_TOKEN="$OB_HTTP_TOKEN" BOT_QQ="$BOT_QQ" /usr/local/bin/node -e '
    const fs = require("node:fs");
    const p = process.env.BRIDGE_CFG;
    const c = JSON.parse(fs.readFileSync(p, "utf8"));
    c.bot = { ...c.bot, selfId: process.env.BOT_QQ };
    c.onebot = {
      ...c.onebot,
      wsUrl: "ws://127.0.0.1:3001",
      httpUrl: "http://127.0.0.1:3000",
      accessToken: process.env.OB_WS_TOKEN,
      httpToken: process.env.OB_HTTP_TOKEN || process.env.OB_WS_TOKEN
    };
    c.brain = { ...c.brain, agyBin: "/usr/local/bin/agy" };
    fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  '
fi

# Strictly hakimi-only private permissions on data/ and config.json
chown -R hakimi:hakimi "$BRIDGE_DST/data"
find "$BRIDGE_DST/data" -type d -exec chmod 0700 {} +
find "$BRIDGE_DST/data" -type f -exec chmod 0600 {} +
if [[ -f "$BRIDGE_DST/config.json" ]]; then
  chown hakimi:hakimi "$BRIDGE_DST/config.json"
  chmod 0600 "$BRIDGE_DST/config.json"
fi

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

echo "=== [7/7] Installing 2C4G-tuned systemd services ==="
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

cat > /etc/systemd/system/hakimi-snowluma.service <<'EOF'
[Unit]
Description=Hakimi SnowLuma 2.4.0 Protocol Endpoint
After=network-online.target hakimi-xdpy.service
Wants=network-online.target hakimi-xdpy.service

[Service]
Type=simple
User=hakimi
Group=hakimi
UMask=0077
WorkingDirectory=/opt/snowluma-2.4.0
Environment=HOME=/var/lib/hakimi
Environment=DISPLAY=:99
Environment=NODE_OPTIONS=--max-old-space-size=384
ExecStart=/opt/snowluma-2.4.0/launcher.sh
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

cat > /etc/systemd/system/hakimi-qq.service <<'EOF'
[Unit]
Description=Hakimi Linux QQ 3.2.35 (Update-Locked)
After=network-online.target hakimi-xdpy.service hakimi-snowluma.service
Wants=network-online.target hakimi-snowluma.service

[Service]
Type=simple
User=hakimi
Group=hakimi
WorkingDirectory=/opt/QQ-3.2.35
Environment=HOME=/var/lib/hakimi
Environment=DISPLAY=:99
ExecStart=/opt/QQ-3.2.35/qq --no-sandbox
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
Description=Hakimi QQ Antigravity Bridge (qq-agy-bridge)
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

if pidof systemd >/dev/null 2>&1; then
  systemctl daemon-reload
  systemctl enable hakimi-xdpy.service hakimi-snowluma.service hakimi-qq.service hakimi-bridge.service
  echo "Systemd services enabled."
else
  echo "WARNING: systemd is not PID 1 yet. Enable systemd in /etc/wsl.conf and restart WSL."
fi

echo "=== Install complete! ==="
echo "Next steps:"
echo "  1. Sign in Linux agy CLI: sudo bash /opt/qq-agy-bridge/deploy/linux/agy-login.sh"
echo "  2. Start QQ stack:        sudo systemctl start hakimi-xdpy hakimi-snowluma hakimi-qq"
echo "  3. Grab QQ QR code:       sudo bash /opt/qq-agy-bridge/deploy/linux/grab-qr.sh --out /tmp/qq-qr.png"
echo "  4. Start bridge:          sudo systemctl start hakimi-bridge"
echo "  5. SnowLuma WebUI: http://127.0.0.1:5099  |  Hakimi WebUI: http://127.0.0.1:3199"
