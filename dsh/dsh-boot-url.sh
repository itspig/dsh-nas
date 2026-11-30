#!/usr/bin/env bash
# Wait briefly for dsh-web to print its startup URL, then record URL and launch token under /run/dsh.
set -euo pipefail

LOG="${DSH_WEB_LOG:-/var/log/dsh-web.log}"
OUT="${DSH_BOOT_URL_FILE:-/run/dsh/boot-url.txt}"
TOK="${DSH_TOKEN_FILE_AUTO:-/run/dsh/.dsh-launch-token}"

mkdir -p "$(dirname "$OUT")" "$(dirname "$TOK")"

for _ in $(seq 1 60); do
  URL=$(grep -h 'dsh web:' "$LOG" 2>/dev/null | grep 'token=' | tail -1 | sed -E 's/^.*dsh web: *//' || true)
  if [ -n "$URL" ]; then
    printf '%s\n' "$URL" > "$OUT"
    TOKEN=$(printf '%s' "$URL" | sed -n 's/.*[?&]token=\([^&#]*\).*/\1/p')
    if [ -n "$TOKEN" ]; then
      umask 077
      printf '%s\n' "$TOKEN" > "$TOK"
    fi
    exit 0
  fi
  sleep 0.5
done

exit 0
