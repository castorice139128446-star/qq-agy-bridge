#!/usr/bin/env bash
set -euo pipefail

# Brick-proof test + git-checkpoint + restart + health-verify + auto-rollback for hakimi-bridge.
# Invoked by hakimi-ops via sudoers: sudo /usr/local/sbin/hakimi-safe-restart

BRIDGE_DIR="/opt/qq-agy-bridge"
cd "$BRIDGE_DIR"

echo "=== [1/4] Checking available memory ==="
AVAIL_MB="$(awk '/MemAvailable:/ {printf "%d", $2/1024}' /proc/meminfo)"
echo "MemAvailable=${AVAIL_MB} MiB"
if [[ "$AVAIL_MB" -lt 300 ]]; then
  echo "ERROR: Available memory too low (${AVAIL_MB} MiB < 300 MiB). Aborting restart to protect server." >&2
  exit 1
fi

echo "=== [2/4] Running full native test suite as user hakimi ==="
if ! sudo -u hakimi bash -c 'cd /opt/qq-agy-bridge && /usr/local/bin/node --test'; then
  echo "ERROR: Tests failed! Refusing to restart hakimi-bridge so live bot stays intact." >&2
  exit 1
fi

# Ensure permissions stay clean (code owned by hakimi-ops, non-writable by hakimi; data stays hakimi 700/600)
chown -R hakimi-ops:hakimi-ops "$BRIDGE_DIR/src" "$BRIDGE_DIR/tests" "$BRIDGE_DIR/scripts" "$BRIDGE_DIR/deploy" "$BRIDGE_DIR/package.json" "$BRIDGE_DIR/config.example.json" "$BRIDGE_DIR/start.sh" 2>/dev/null || true
find "$BRIDGE_DIR/src" "$BRIDGE_DIR/tests" "$BRIDGE_DIR/scripts" "$BRIDGE_DIR/deploy" -type d -exec chmod 0755 {} + 2>/dev/null || true
find "$BRIDGE_DIR/src" "$BRIDGE_DIR/tests" "$BRIDGE_DIR/scripts" "$BRIDGE_DIR/deploy" -type f -exec chmod 0644 {} + 2>/dev/null || true
chmod 0755 "$BRIDGE_DIR/start.sh" 2>/dev/null || true

# Record rollback point (last committed HEAD in /opt/qq-agy-bridge git repo)
HAS_GIT=0
if [[ -d "$BRIDGE_DIR/.git" ]]; then
  HAS_GIT=1
  LAST_GOOD="$(sudo -u hakimi-ops git -C "$BRIDGE_DIR" rev-parse HEAD 2>/dev/null || true)"
fi

echo "=== [3/4] Restarting hakimi-bridge.service ==="
systemctl restart hakimi-bridge.service

echo "=== [4/4] Waiting up to 25s for /health ready ==="
HEALTHY=0
for i in $(seq 1 25); do
  if curl -sS --max-time 2 http://127.0.0.1:3199/health 2>/dev/null | /usr/local/bin/node -e '
    const h = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.exit(h?.onebot?.ready === true && h?.brain?.policyReady === true ? 0 : 1);
  ' 2>/dev/null; then
    HEALTHY=1
    break
  fi
  sleep 1
done

if [[ "$HEALTHY" -eq 1 ]]; then
  echo "SAFE_RESTART_OK: hakimi-bridge is active, onebot.ready=true, brain.policyReady=true."
  exit 0
fi

echo "ERROR: hakimi-bridge failed health check within 25s!" >&2
if [[ "$HAS_GIT" -eq 1 && -n "${LAST_GOOD:-}" ]]; then
  echo "ROLLING BACK working tree to last known-good commit ${LAST_GOOD}..." >&2
  sudo -u hakimi-ops git -C "$BRIDGE_DIR" checkout -- .
  systemctl restart hakimi-bridge.service
  sleep 8
  echo "ROLLBACK_DONE: restored previous known-good revision." >&2
fi
exit 1
