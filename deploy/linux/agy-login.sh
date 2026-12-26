#!/usr/bin/env bash
set -euo pipefail

# Sign in Linux agy inside qq-agy-bridge's isolated agy-profile directory.
BRIDGE_DIR="${BRIDGE_DIR:-/opt/qq-agy-bridge}"
PROFILE="$BRIDGE_DIR/data/agy-profile"
mkdir -p "$PROFILE/.gemini" "$PROFILE/.config" "$PROFILE/.local/share" "$PROFILE/.cache" "$PROFILE/tmp"
chmod 0700 "$PROFILE"

# Safely parse AGY_PROXY_URL (or legacy HTTP_PROXY/HTTPS_PROXY) without executing proxy.env as shell code
PROXY_VAL="${AGY_PROXY_URL:-${HTTPS_PROXY:-${HTTP_PROXY:-}}}"
if [[ -z "$PROXY_VAL" && -r /etc/hakimi/proxy.env ]]; then
  while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
    line="${raw_line%$'\r'}"
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    key="${line%%=*}"
    val="${line#*=}"
    val="${val#\"}"
    val="${val%\"}"
    val="${val#\'}"
    val="${val%\'}"
    case "$key" in
      AGY_PROXY_URL) PROXY_VAL="$val"; break ;;
      HTTPS_PROXY|HTTP_PROXY|ALL_PROXY) [[ -z "$PROXY_VAL" ]] && PROXY_VAL="$val" ;;
    esac
  done < /etc/hakimi/proxy.env
fi

ENV_ARGS=(
  "HOME=$PROFILE"
  "GEMINI_HOME=$PROFILE/.gemini"
  "XDG_CONFIG_HOME=$PROFILE/.config"
  "XDG_DATA_HOME=$PROFILE/.local/share"
  "XDG_CACHE_HOME=$PROFILE/.cache"
  "TMPDIR=$PROFILE/tmp"
  "AGY_CLI_DISABLE_AUTO_UPDATE=true"
  "NO_PROXY=127.0.0.1,localhost,::1"
)
if [[ -n "$PROXY_VAL" ]]; then
  ENV_ARGS+=(
    "AGY_PROXY_URL=$PROXY_VAL"
    "HTTP_PROXY=$PROXY_VAL"
    "HTTPS_PROXY=$PROXY_VAL"
    "ALL_PROXY=$PROXY_VAL"
  )
fi

if [[ "$(id -u)" -eq 0 ]]; then
  chown -R hakimi:hakimi "$PROFILE"
  exec sudo -u hakimi env "${ENV_ARGS[@]}" /usr/local/bin/agy login --no-browser "$@"
else
  exec env "${ENV_ARGS[@]}" /usr/local/bin/agy login --no-browser "$@"
fi
