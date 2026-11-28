#!/usr/bin/env bash
# Account-store self-test for the headless AsterLink parser service (T20).
#
# Exercises the account API closed loop — PUT -> GET -> DELETE -> export ->
# import — plus the file-permission discipline and the backup-format
# round-trip. No network access is required: everything hits local files.
#
# Usage:  ./selftest_accounts.sh [port]
#
# The state directory is a fresh temp dir, so this never touches real accounts.
set -uo pipefail

PORT="${1:-8788}"
BIN="$(cd "$(dirname "$0")" && pwd)/out/asterlink-parser"
BASE="http://127.0.0.1:${PORT}"
STATE="$(mktemp -d /tmp/asterlink-accounts-test.XXXXXX)"
PASS=0
FAIL=0

ok()   { PASS=$((PASS+1)); printf '  \033[32mPASS\033[0m %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  \033[31mFAIL\033[0m %s\n' "$1"; }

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

echo "== starting $BIN on port $PORT (state: $STATE) =="
ASTERLINK_STATE_DIR="$STATE" "$BIN" "$PORT" > "$STATE/server.log" 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null; wait $SERVER_PID 2>/dev/null; rm -rf "$STATE"' EXIT

for _ in $(seq 1 40); do
  curl -sf -m 1 "$BASE/health" > /dev/null 2>&1 && break
  sleep 0.25
done

put()    { curl -s -m 10 -X PUT "$BASE$1" -H 'Content-Type: application/json' -d "$2"; }
post()   { curl -s -m 30 -X POST "$BASE$1" -H 'Content-Type: application/json' -d "$2"; }
del()    { curl -s -m 10 -X DELETE "$BASE$1"; }

echo
echo "== 1. PUT upsert (cookie + token, multi-account labels) =="
R=$(put /accounts/Quark '{"label":"家庭号","credential":{"type":"cookie","value":"SID=top-secret-cookie"},"note":"n1"}')
expect "cookie account created"        "$R" "d['ok'] is True and d['created'] is True and d['account']['label']=='家庭号'"
expect "new account is active"         "$R" "d['account']['active'] is True"
R=$(put /accounts/Wopan '{"credential":{"type":"token","value":"aaaaaaaaaaaaaaaa.bbbbbbbb.cccccccc"}}')
expect "token account defaults label"  "$R" "d['account']['label']=='default'"
R=$(put /accounts/quark '{"label":"备用","credential":{"type":"cookie","value":"SID=second-secret"}}')
expect "second account same platform"  "$R" "d['created'] is True and d['account']['active'] is False"

echo
echo "== 2. GET /accounts (never leaks secret bodies) =="
R=$(curl -s -m 10 "$BASE/accounts")
expect "lists 3 accounts"              "$R" "len(d['accounts'])==3"
expect "no secret material in listing" "$R" "'secret' not in json.dumps(d, ensure_ascii=False) and 'SID=' not in json.dumps(d) and 'top-secret' not in json.dumps(d)"
expect "carries platform/label/updatedAt" "$R" "all(k in d['accounts'][0] for k in ('platform','label','hasCredential','updatedAt'))"

echo
echo "== 3. DELETE one label, keep the rest =="
R=$(del '/accounts/Quark?label=%E5%A4%87%E7%94%A8')
expect "delete by label"               "$R" "d['ok'] is True and d['deleted']==1"
R=$(curl -s -m 10 "$BASE/accounts")
expect "two accounts remain"           "$R" "len(d['accounts'])==2"

echo
echo "== 4. export: plain v2 + encrypted v1 (app backup format) =="
curl -s -m 10 -o "$STATE/plain.json" "$BASE/accounts/export"
R=$(cat "$STATE/plain.json")
expect "plain export is v2 envelope"   "$R" "d['format']=='asterlink-backup-v2' and d['data']['package']=='com.asterlink.app'"
expect "payload has cloudAccounts"     "$R" "len(d['data']['cloudAccounts'])==2"
curl -s -m 30 -o "$STATE/enc.json" "$BASE/accounts/export?password=testpass123"
R=$(cat "$STATE/enc.json")
expect "encrypted export is v1 envelope" "$R" "d['format']=='asterlink-backup-v1' and d['kdf']=='PBKDF2WithHmacSHA1'"

echo
echo "== 5. import round-trip with read-back verification =="
del /accounts/Quark > /dev/null
del /accounts/Wopan > /dev/null
R=$(curl -s -m 10 "$BASE/accounts")
expect "store emptied"                 "$R" "d['accounts']==[]"
python3 - "$STATE" <<'EOF' > "$STATE/import.json"
import json, sys
data = open(sys.argv[1] + '/plain.json', encoding='utf-8').read()
json.dump({"password": "", "data": data}, sys.stdout, ensure_ascii=False)
EOF
R=$(post /accounts/import "$(cat "$STATE/import.json")")
expect "import reports imported"       "$R" "all(x['status']=='imported' for x in d['results']) and len(d['results'])==2"
R=$(curl -s -m 10 "$BASE/accounts")
expect "accounts restored"             "$R" "len(d['accounts'])==2"
R=$(post /accounts/import "$(cat "$STATE/import.json")")
expect "re-import skips identical"     "$R" "all(x['status']=='skipped' for x in d['results'])"

echo
echo "== 6. encrypted import + wrong password =="
python3 - "$STATE" <<'EOF' > "$STATE/import-enc.json"
import json, sys
data = open(sys.argv[1] + '/enc.json', encoding='utf-8').read()
json.dump({"password": "testpass123", "data": data}, sys.stdout, ensure_ascii=False)
EOF
R=$(post /accounts/import "$(cat "$STATE/import-enc.json")")
expect "encrypted import accepted"     "$R" "d['ok'] is True"
python3 - "$STATE" <<'EOF' > "$STATE/import-bad.json"
import json, sys
data = open(sys.argv[1] + '/enc.json', encoding='utf-8').read()
json.dump({"password": "wrongpass", "data": data}, sys.stdout, ensure_ascii=False)
EOF
R=$(post /accounts/import "$(cat "$STATE/import-bad.json")")
expect "wrong password -> 400"         "$R" "d['ok'] is False and d['error']=='bad_request'"

echo
echo "== 7. storage file discipline (0600 file / 0700 dirs) =="
F="$STATE/asterlink-parser/secure-store/accounts.json"
if stat -c '%a' "$F" 2>/dev/null | grep -q '^600$'; then ok "accounts.json is 0600"; else bad "accounts.json is 0600"; fi
if stat -c '%a' "$(dirname "$F")" 2>/dev/null | grep -q '^700$'; then ok "secure-store dir is 0700"; else bad "secure-store dir is 0700"; fi

echo
echo "----------------------------------------"
printf 'passed %d, failed %d\n' "$PASS" "$FAIL"
[[ "$FAIL" -eq 0 ]] || exit 1
