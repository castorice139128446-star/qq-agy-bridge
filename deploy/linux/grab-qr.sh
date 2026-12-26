#!/usr/bin/env bash
set -euo pipefail

# Capture the Linux QQ 3.2.35 QR login screen from virtual display :99.
# Automatically checks "自动登录" if unchecked and clicks "刷新" if the QR expired (or --refresh).
# Usage: sudo bash /opt/qq-agy-bridge/deploy/linux/grab-qr.sh [--refresh] [--out /tmp/qq-qr.png]

umask 077
export DISPLAY=:99
OUT_PATH="/tmp/qq-qr.png"
FORCE_REFRESH=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --refresh) FORCE_REFRESH=1; shift ;;
    --out) OUT_PATH="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

WIN_ID=""
WX=480
WY=170
WW=320
WH=460

# Match only login-dialog-sized QQ windows (exclude full post-login main windows)
for id in $(xdotool search --name "^QQ$" 2>/dev/null || true); do
  eval "$(xdotool getwindowgeometry --shell "$id" 2>/dev/null || true)"
  if [[ "${WIDTH:-0}" -ge 250 && "${WIDTH:-0}" -le 520 && "${HEIGHT:-0}" -ge 350 && "${HEIGHT:-0}" -le 650 ]]; then
    WIN_ID="$id"
    WX="$X"
    WY="$Y"
    WW="$WIDTH"
    WH="$HEIGHT"
    break
  fi
done

if [[ -z "$WIN_ID" ]]; then
  echo "ERROR: Linux QQ login window not found on DISPLAY=:99 (maybe already logged in or hakimi-qq not running)." >&2
  exit 1
fi

RAW_PNG="$(mktemp /tmp/qq-login-raw.XXXXXX.png)"
trap 'rm -f "$RAW_PNG"' EXIT

capture_raw() {
  xdotool mousemove 10 10 2>/dev/null || true
  scrot -o "$RAW_PNG"
}

xdotool windowactivate --sync "$WIN_ID" 2>/dev/null || true
capture_raw

STATUS="$(python3 - "$RAW_PNG" "$WX" "$WY" "$WW" "$WH" <<'PY'
import sys
from PIL import Image

raw_path = sys.argv[1]
wx, wy, ww, wh = map(int, sys.argv[2:6])
im = Image.open(raw_path).convert('RGB')
W, H = im.size

def clamp(v, lo, hi):
    return max(lo, min(hi, v))

red = 0
y0, y1 = clamp(wy + int(wh * 0.45), 0, H), clamp(wy + int(wh * 0.58), 0, H)
x0, x1 = clamp(wx + int(ww * 0.22), 0, W), clamp(wx + int(ww * 0.78), 0, W)
for y in range(y0, y1):
    for x in range(x0, x1):
        r, g, b = im.getpixel((x, y))
        if r > 190 and g < 100 and b < 100:
            red += 1

blue = 0
y0, y1 = clamp(wy + int(wh * 0.77), 0, H), clamp(wy + int(wh * 0.85), 0, H)
x0, x1 = clamp(wx + int(ww * 0.35), 0, W), clamp(wx + int(ww * 0.49), 0, W)
for y in range(y0, y1):
    for x in range(x0, x1):
        r, g, b = im.getpixel((x, y))
        if b > 190 and r < 80:
            blue += 1

print(f'RED={red} BLUE={blue}')
PY
)"
RED_CNT="$(echo "$STATUS" | sed -n 's/.*RED=\([0-9]*\).*/\1/p')"
BLUE_CNT="$(echo "$STATUS" | sed -n 's/.*BLUE=\([0-9]*\).*/\1/p')"

CLICKED=0
if [[ "$FORCE_REFRESH" -eq 1 || "${RED_CNT:-0}" -ge 30 ]]; then
  xdotool mousemove $((WX + WW / 2)) $((WY + WH * 61 / 100)) click 1
  CLICKED=1
  sleep 1.2
fi

if [[ "${BLUE_CNT:-0}" -lt 20 ]]; then
  xdotool mousemove $((WX + WW * 42 / 100)) $((WY + WH * 81 / 100)) click 1
  CLICKED=1
  sleep 0.8
fi

if [[ "$CLICKED" -eq 1 ]]; then
  sleep 1.0
  capture_raw
fi

python3 - "$RAW_PNG" "$OUT_PATH" "$WX" "$WY" "$WW" "$WH" <<'PY'
import sys
from PIL import Image

raw_path, out_path = sys.argv[1], sys.argv[2]
wx, wy, ww, wh = map(int, sys.argv[3:7])
im = Image.open(raw_path)
pad = 16
box = (max(0, wx - pad), max(0, wy - pad), min(im.width, wx + ww + pad), min(im.height, wy + wh + pad))
crop = im.crop(box)
crop = crop.resize((crop.width * 2, crop.height * 2), Image.Resampling.NEAREST)
crop.save(out_path)
PY

chmod 0600 "$OUT_PATH" 2>/dev/null || true
echo "QR_SAVED=$OUT_PATH"
