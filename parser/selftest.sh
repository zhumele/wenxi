#!/usr/bin/env bash
# Self-test for the headless AsterLink parser service (M2 feasibility probe).
#
# Runs the compiled binary, exercises every route against real feijipan share
# links, and asserts on the actual responses. Exit code 0 == all checks passed.
#
# Usage:  ./selftest.sh [port]
#
# Requires outbound HTTPS to share.feijipan.com / api.feijipan.com.
set -uo pipefail

PORT="${1:-8788}"
BIN="$(cd "$(dirname "$0")" && pwd)/out/asterlink-parser"
BASE="http://127.0.0.1:${PORT}"
PASS=0
FAIL=0

ok()   { PASS=$((PASS+1)); printf '  \033[32mPASS\033[0m %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  \033[31mFAIL\033[0m %s\n' "$1"; }

# expect <description> <json> <python-assertion-over-d>
expect() {
  local desc="$1" json="$2" expr="$3"
  if printf '%s' "$json" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
except Exception as e:
    print('not json:', e); sys.exit(1)
sys.exit(0 if ($expr) else 1)
" 2>/dev/null; then
    ok "$desc"
  else
    bad "$desc"
    printf '       response: %s\n' "$(printf '%s' "$json" | head -c 300)"
  fi
}

if [[ ! -x "$BIN" ]]; then
  echo "binary not found: $BIN" >&2
  echo "build it first:  dart compile exe bin/server.dart -o out/asterlink-parser" >&2
  exit 2
fi

echo "== starting $BIN on port $PORT =="
"$BIN" "$PORT" > /tmp/asterlink-selftest.log 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null; wait $SERVER_PID 2>/dev/null' EXIT

for _ in $(seq 1 40); do
  curl -sf -m 1 "$BASE/health" > /dev/null 2>&1 && break
  sleep 0.25
done

post() { curl -s -m 60 -X POST "$BASE$1" -H 'Content-Type: application/json' -d "$2"; }

echo
echo "== 1. health / providers =="
expect "GET /health ok"            "$(curl -s -m 10 "$BASE/health")"     "d['ok'] is True"
expect "provider list has feijipan" "$(curl -s -m 10 "$BASE/providers")" "d['providers'][0]['id']=='Feijipan'"

echo
echo "== 2. /parse on a real public share (no passcode) =="
SHARE_OPEN='{"url":"https://share.feijipan.com/s/0EdkoxGQ"}'
R=$(post /parse "$SHARE_OPEN")
expect "returns ok + a file list"       "$R" "d['ok'] is True and d['count']>=1"
expect "files carry id/name/size"       "$R" "all(k in d['files'][0] for k in ('id','name','size','isDirectory'))"
expect "shareId echoed back"            "$R" "d['shareId']=='0EdkoxGQ'"

echo
echo "== 3. /link for a file in that share =="
FILE_ID=$(printf '%s' "$R" | python3 -c "import json,sys;d=json.load(sys.stdin);print([f['id'] for f in d['files'] if not f['isDirectory']][0])")
R2=$(post /link "{\"url\":\"https://share.feijipan.com/s/0EdkoxGQ\",\"fileId\":\"$FILE_ID\"}")
expect "returns a direct URL"           "$R2" "d['ok'] is True and d['url'].startswith('https://')"
expect "returns request headers"        "$R2" "isinstance(d['headers'],dict) and 'User-Agent' in d['headers']"

# The URL must actually serve bytes — that is the whole point of /link.
DL=$(printf '%s' "$R2" | python3 -c "import json,sys;print(json.load(sys.stdin)['url'])")
CODE=$(curl -s -o /dev/null -m 60 --range 0-1023 \
  -H 'Referer: https://www.feijipan.com/' \
  -w '%{http_code}' "$DL")
if [[ "$CODE" == "200" || "$CODE" == "206" ]]; then
  ok "download URL really serves bytes (HTTP $CODE)"
else
  bad "download URL serves bytes (got HTTP $CODE)"
fi

echo
echo "== 4. passcode-protected share =="
P='{"url":"https://share.feijipan.com/s/n4eIvPdv","passcode":"GAME"}'
RP=$(post /parse "$P")
expect "correct passcode lists files"   "$RP" "d['ok'] is True and d['count']>=1"
expect "wrong passcode is a clear 422"  "$(post /parse '{"url":"https://share.feijipan.com/s/n4eIvPdv","passcode":"XXXX"}')" "d['ok'] is False and d['error']=='parse_failed'"
expect "missing passcode is a 422 too"  "$(post /parse '{"url":"https://share.feijipan.com/s/n4eIvPdv"}')" "d['ok'] is False and '提取码' in d['message']"

echo
echo "== 5. error handling =="
expect "unknown route -> 404"           "$(curl -s -m 10 -X POST "$BASE/nope" -d '{}')" "d['error']=='not_found'"
expect "empty body -> 400"              "$(post /parse '{}')"                          "d['error']=='bad_request'"
expect "non-share URL -> 400"           "$(post /parse '{"url":"https://example.com/x"}')" "d['error']=='bad_request'"
# T20 wired the first-batch providers, so baidu is no longer "unsupported" and
# the old fixture (pan.baidu.com/s/1abc) now parses a real share. Point the
# case at 蓝奏云优享版 (ilanzou), which really has no share-parsing route.
expect "unsupported platform -> 422"    "$(post /parse '{"url":"https://www.ilanzou.com/s/abc123"}')" "d['ok'] is False"

echo
echo "== 6. binds loopback only =="
if ss -ltnp 2>/dev/null | grep -q "127.0.0.1:${PORT}"; then
  ok "listening on 127.0.0.1:${PORT}"
else
  bad "listening on 127.0.0.1:${PORT}"
fi

echo
echo "----------------------------------------"
printf 'passed %d, failed %d\n' "$PASS" "$FAIL"
[[ "$FAIL" -eq 0 ]] || exit 1
