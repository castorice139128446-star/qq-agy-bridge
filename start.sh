#!/bin/sh
set -eu

cd -P "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo 'Node.js 24 or newer is required on PATH.' >&2
  exit 127
fi
exec node src/index.js "$@"
