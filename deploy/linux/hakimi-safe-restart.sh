#!/usr/bin/env bash
set -euo pipefail

# Brick-proof test + git-checkpoint + restart + health-verify + auto-rollback for hakimi-bridge.
# Invoked by hakimi-ops via sudoers: sudo /usr/local/sbin/hakimi-safe-restart

BRIDGE_DIR="/opt/qq-agy-bridge"
cd "$BRIDGE_DIR"

echo "=== [1/4] Checking available memory ==="
AVAIL_MB="$(awk '/MemAvailable:/ {printf "%d", $2/1024}' /proc/meminfo)"
echo "MemAvailable=${AVAIL_MB} MiB"
if [[ "$AVAIL_MB" -lt 500 ]]; then
  echo "ERROR: Available memory too low (${AVAIL_MB} MiB < 500 MiB). Aborting restart to protect server." >&2
  exit 1
fi

# Reject symlinks in code directories and entrypoints before any root permission operations (prevent hakimi-ops -> root escalation).
for p in "$BRIDGE_DIR/src" "$BRIDGE_DIR/tests" "$BRIDGE_DIR/scripts" "$BRIDGE_DIR/deploy" "$BRIDGE_DIR/package.json" "$BRIDGE_DIR/config.example.json" "$BRIDGE_DIR/start.sh"; do
  if [[ -L "$p" ]]; then
    echo "ERROR: Refusing to operate on symlinked path: $p" >&2
    exit 1
  fi
done
if [[ -n "$(find "$BRIDGE_DIR/src" "$BRIDGE_DIR/tests" "$BRIDGE_DIR/scripts" "$BRIDGE_DIR/deploy" -type l -print -quit 2>/dev/null || true)" ]]; then
  echo "ERROR: Refusing to operate while symlinks exist under code directories." >&2
  exit 1
fi

echo "=== [2/4] Running full native test suite as user hakimi (low-memory serial mode) ==="
if ! sudo -u hakimi bash -c 'cd /opt/qq-agy-bridge && NODE_OPTIONS=--max-old-space-size=256 /usr/local/bin/node --test --test-concurrency=1'; then
  echo "ERROR: Tests failed! Refusing to restart hakimi-bridge so live bot stays intact." >&2
  exit 1
fi

# Ensure permissions stay clean without following symlinks; preserve +x on deploy/linux/*.sh
OPS_USER=""
if id -u hakimi-ops >/dev/null 2>&1; then
  OPS_USER="hakimi-ops"
  chown -hR hakimi-ops:hakimi-ops "$BRIDGE_DIR/src" "$BRIDGE_DIR/tests" "$BRIDGE_DIR/scripts" "$BRIDGE_DIR/deploy" "$BRIDGE_DIR/package.json" "$BRIDGE_DIR/config.example.json" "$BRIDGE_DIR/start.sh" 2>/dev/null || true
fi
/usr/local/bin/node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const root = process.argv[1];
  const dirs = ["src", "tests", "scripts", "deploy"];
  const safeChmod = (target, mode) => {
    const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { fs.fchmodSync(fd, mode); } finally { fs.closeSync(fd); }
  };
  const walk = (dir) => {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("unsafe dir: " + dir);
    safeChmod(dir, 0o755);
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) throw new Error("symlink found: " + full);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const isDeploySh = full.startsWith(path.join(root, "deploy", "linux") + path.sep) && ent.name.endsWith(".sh");
        safeChmod(full, isDeploySh ? 0o755 : 0o644);
      }
    }
  };
  for (const d of dirs) walk(path.join(root, d));
  safeChmod(path.join(root, "start.sh"), 0o755);
' "$BRIDGE_DIR"

HEALTH_PORT="$(/usr/local/bin/node -e '
  try {
    const c = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const p = Number(c?.healthPort);
    process.stdout.write(Number.isInteger(p) && p >= 1 && p <= 65535 ? String(p) : "3199");
  } catch { process.stdout.write("3199"); }
' "$BRIDGE_DIR/config.json")"

run_git() {
  if [[ -n "$OPS_USER" ]]; then
    sudo -u "$OPS_USER" git -C "$BRIDGE_DIR" "$@"
  else
    git -C "$BRIDGE_DIR" "$@"
  fi
}

check_health() {
  local seconds="$1"
  for _ in $(seq 1 "$seconds"); do
    if curl -sS --max-time 2 "http://127.0.0.1:${HEALTH_PORT}/health" 2>/dev/null | /usr/local/bin/node -e '
      const h = JSON.parse(require("fs").readFileSync(0, "utf8"));
      process.exit(h?.onebot?.ready === true && h?.brain?.policyReady === true ? 0 : 1);
    ' 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# Record rollback point (last committed HEAD in /opt/qq-agy-bridge git repo)
HAS_GIT=0
LAST_GOOD=""
if [[ -d "$BRIDGE_DIR/.git" ]]; then
  HAS_GIT=1
  LAST_GOOD="$(run_git rev-parse HEAD 2>/dev/null || true)"
fi

echo "=== [3/4] Restarting hakimi-bridge.service ==="
systemctl restart hakimi-bridge.service

echo "=== [4/4] Waiting up to 25s for /health ready (port ${HEALTH_PORT}) ==="
if check_health 25; then
  echo "SAFE_RESTART_OK: hakimi-bridge is active, onebot.ready=true, brain.policyReady=true."
  exit 0
fi

echo "ERROR: hakimi-bridge failed health check within 25s!" >&2
if [[ "$HAS_GIT" -eq 1 && -n "$LAST_GOOD" ]]; then
  echo "ROLLING BACK working tree to last known-good commit ${LAST_GOOD}..." >&2
  run_git checkout -- .
  systemctl restart hakimi-bridge.service
  if check_health 25; then
    echo "ROLLBACK_DONE: restored previous known-good revision and verified /health ready." >&2
  else
    echo "ROLLBACK_WARNING: restored working tree, but /health is still not ready after 25s!" >&2
  fi
fi
exit 1
