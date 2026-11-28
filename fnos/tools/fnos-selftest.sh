#!/bin/bash
# 文析助手 fnOS 生命周期脚本自测（临时环境模拟，不依赖飞牛实机）
# 用法: bash /tmp/al-selftest.sh
set -u

SRC="$(cd "$(dirname "$0")/.." && pwd)/cmd"
T=/tmp/al-selftest.$$
PASS=0
FAIL=0

rm -rf "$T"
mkdir -p "$T/app/bin" "$T/var" "$T/tmp" "$T/share/asterlink/downloads"
cp "$SRC"/* "$T/"
chmod +x "$T"/*

cat > "$T/app/bin/wenxi-server" <<'EOS'
#!/bin/bash
echo "fake-up port=${ASTERLINK_PORT:-} data=${ASTERLINK_DATA_DIR:-} dl=${ASTERLINK_DOWNLOAD_DIR:-} token=[${ASTERLINK_API_TOKEN:-}]"
trap 'exit 0' TERM
while :; do sleep 1; done
EOS
chmod +x "$T/app/bin/wenxi-server"

# 清除本机继承的 TRIM_/wizard_ 变量（否则测的不是脚本逻辑）
CLEAN=""
for v in $(env | grep -oE '^(TRIM_[A-Za-z0-9_]*|wizard_[A-Za-z0-9_]*)=' | tr -d '='); do
    CLEAN="$CLEAN -u $v"
done

run() {
    # $1 = script name, rest = args
    local script="$1"; shift
    # shellcheck disable=SC2086
    env $CLEAN \
        TRIM_APPNAME=asterlink \
        TRIM_APPVER=2.5.0 \
        TRIM_OLD_APPVER= \
        TRIM_APP_STATUS=START \
        TRIM_APPDEST="$T/app" \
        TRIM_APPDEST_VOL=/vol1 \
        TRIM_PKGETC="$T/etc" \
        TRIM_PKGVAR="$T/var" \
        TRIM_PKGTMP="$T/tmp" \
        TRIM_PKGHOME="$T/home" \
        TRIM_PKGMETA="$T/meta" \
        TRIM_DATA_SHARE_PATHS="${SHARE_PATHS-$T/share/asterlink/downloads}" \
        TRIM_SERVICE_PORT="${SVC_PORT-8787}" \
        TRIM_SYS_ARCH=x86 \
        TRIM_SYS_VERSION=1.2.1102 \
        TRIM_TEMP_LOGFILE="$T/tmp/err.txt" \
        TRIM_USERNAME=asterlink \
        TRIM_GROUPNAME=asterlink \
        TRIM_UID=900 \
        TRIM_GID=900 \
        TRIM_RUN_USERNAME=asterlink \
        TRIM_RUN_GROUPNAME=asterlink \
        TRIM_RUN_UID=900 \
        TRIM_RUN_GID=900 \
        ${EXTRA_ENV:-} \
        "$T/$script" "$@"
}

check() {
    # $1 = 描述, $2 = 期望值, $3 = 实际值
    if [ "$2" = "$3" ]; then
        printf '  PASS  %-58s (期望 %s, 实际 %s)\n' "$1" "$2" "$3"
        PASS=$((PASS + 1))
    else
        printf '  FAIL  %-58s (期望 %s, 实际 %s)\n' "$1" "$2" "$3"
        FAIL=$((FAIL + 1))
    fi
}

stdout_bytes() { wc -c < "$T/tmp/out" | tr -d ' '; }

echo "############ 1. 语法检查 ############"
for f in main install_init install_callback uninstall_init uninstall_callback upgrade_init upgrade_callback config_init config_callback; do
    if bash -n "$T/$f" 2>/dev/null; then
        printf '  PASS  bash -n %s\n' "$f"; PASS=$((PASS + 1))
    else
        printf '  FAIL  bash -n %s\n' "$f"; FAIL=$((FAIL + 1))
    fi
done

echo
echo "############ 2. main status（未运行 -> 3） ############"
: > "$T/tmp/err.txt"
run main status > "$T/tmp/out" 2>&1; rc=$?
check "status 未运行退出码" "3" "$rc"
check "status 未运行 stdout 为空" "0" "$(stdout_bytes)"
check "status 未运行不写错误文件" "0" "$(wc -c < "$T/tmp/err.txt" | tr -d ' ')"

echo
echo "############ 3. main start（二进制缺失 -> 1，错误入 TRIM_TEMP_LOGFILE） ############"
mv "$T/app/bin/wenxi-server" "$T/app/bin/wenxi-server.bak"
: > "$T/tmp/err.txt"
run main start > "$T/tmp/out" 2>&1; rc=$?
check "start 缺失二进制退出码" "1" "$rc"
check "start 缺失二进制 stdout 为空" "0" "$(stdout_bytes)"
check "  -> 错误已写 TRIM_TEMP_LOGFILE" "1" "$([ -s "$T/tmp/err.txt" ] && echo 1 || echo 0)"
echo "        错误内容: $(cat "$T/tmp/err.txt")"
mv "$T/app/bin/wenxi-server.bak" "$T/app/bin/wenxi-server"
chmod -x "$T/app/bin/wenxi-server"
: > "$T/tmp/err.txt"
run main start > "$T/tmp/out" 2>&1; rc=$?
check "start 二进制不可执行退出码" "1" "$rc"
chmod +x "$T/app/bin/wenxi-server"

echo
echo "############ 4. main start（正常 -> 0） ############"
: > "$T/var/info.log"
: > "$T/tmp/err.txt"
run main start > "$T/tmp/out" 2>&1; rc=$?
check "start 成功退出码" "0" "$rc"
check "start 成功 stdout 为空" "0" "$(stdout_bytes)"
check "start 后 pid 文件存在" "1" "$([ -s "$T/var/app.pid" ] && echo 1 || echo 0)"
echo "        启动日志: $(grep 'starting wenxi' "$T/var/info.log" | tail -1)"
echo "        子进程环境: $(grep 'fake-up' "$T/var/info.log" | tail -1)"

echo
echo "############ 5. main status（运行中 -> 0）/ start 幂等 ############"
run main status > "$T/tmp/out" 2>&1; rc=$?
check "status 运行中退出码" "0" "$rc"
check "status 运行中 stdout 为空" "0" "$(stdout_bytes)"
run main start > "$T/tmp/out" 2>&1; rc=$?
check "start 重复调用幂等退出码" "0" "$rc"

echo
echo "############ 6. main stop（运行中 -> 0；再调 -> 0） ############"
sleep 1
run main stop > "$T/tmp/out" 2>&1; rc=$?
check "stop 退出码" "0" "$rc"
check "stop stdout 为空" "0" "$(stdout_bytes)"
check "stop 后 pid 文件已删" "1" "$([ -e "$T/var/app.pid" ] && echo 0 || echo 1)"
check "stop 后进程已退出" "0" "$(pgrep -f "$T/app/bin/wenxi-server" | wc -l | tr -d ' ')"
run main stop > "$T/tmp/out" 2>&1; rc=$?
check "stop 重复调用幂等退出码" "0" "$rc"

echo
echo "############ 7. main status 各种脏 pid 文件 ############"
: > "$T/tmp/err.txt"
echo "999999" > "$T/var/app.pid"
run main status > "$T/tmp/out" 2>&1; rc=$?
check "status: pid 已死 -> 3" "3" "$rc"
check "status: pid 已死时清理 pid 文件" "1" "$([ -e "$T/var/app.pid" ] && echo 0 || echo 1)"
echo "abc" > "$T/var/app.pid"
run main status > "$T/tmp/out" 2>&1; rc=$?
check "status: pid 内容损坏 -> 3（自愈）" "3" "$rc"
check "status: 损坏 pid 文件被清理" "1" "$([ -e "$T/var/app.pid" ] && echo 0 || echo 1)"
: > "$T/var/app.pid"
run main status > "$T/tmp/out" 2>&1; rc=$?
check "status: pid 文件为空 -> 3" "3" "$rc"
rm -f "$T/var/app.pid"

echo
echo "############ 8. main 参数异常 -> 1，错误入日志 ############"
: > "$T/tmp/err.txt"
run main restart > "$T/tmp/out" 2>&1; rc=$?
check "未知子命令退出码" "1" "$rc"
check "未知子命令 stdout 为空" "0" "$(stdout_bytes)"
echo "        错误内容: $(cat "$T/tmp/err.txt")"
: > "$T/tmp/err.txt"
run main > "$T/tmp/out" 2>&1; rc=$?
check "无参数退出码" "1" "$rc"
echo "        错误内容: $(cat "$T/tmp/err.txt")"

echo
echo "############ 9. 下载目录解析 ############"
dl_of_start() {
    : > "$T/var/info.log"
    run main start > "$T/tmp/out" 2>&1
    local rc=$?
    grep 'starting wenxi' "$T/var/info.log" | tail -1 | grep -o 'downloads=[^ ]*' | cut -d= -f2
    run main stop > /dev/null 2>&1
    return $rc
}
SHARE_PATHS="" dl_of_start > "$T/tmp/dl"; check "未设置 SHARE_PATHS -> PKGVAR/downloads" "$T/var/downloads" "$(cat "$T/tmp/dl")"
SHARE_PATHS="/" dl_of_start > "$T/tmp/dl"; check "只有 / -> 回落 PKGVAR/downloads" "$T/var/downloads" "$(cat "$T/tmp/dl")"
SHARE_PATHS="relative/dir" dl_of_start > "$T/tmp/dl"; check "相对路径 -> 回落 PKGVAR/downloads" "$T/var/downloads" "$(cat "$T/tmp/dl")"
SHARE_PATHS=":$T/share/asterlink/downloads:" dl_of_start > "$T/tmp/dl"; check "前后有冒号 -> 取中间合法绝对路径" "$T/share/asterlink/downloads" "$(cat "$T/tmp/dl")"
mkdir -p "$T/share/other"
SHARE_PATHS="$T/share/asterlink/downloads:$T/share/other" dl_of_start > "$T/tmp/dl"; check "冒号分隔多路径 -> 取第一个" "$T/share/asterlink/downloads" "$(cat "$T/tmp/dl")"
SHARE_PATHS="$T/share/asterlink/downloads $T/share/other" dl_of_start > "$T/tmp/dl"; check "空格分隔多路径 -> 取第一个" "$T/share/asterlink/downloads" "$(cat "$T/tmp/dl")"
SHARE_PATHS="$T/share/nope $T/share/other" dl_of_start > "$T/tmp/dl"; check "空格分隔且首个不存在 -> 取第一个(仍按序)" "$T/share/nope" "$(cat "$T/tmp/dl")"
SHARE_PATHS="$T/share/nope2" dl_of_start > "$T/tmp/dl"; check "单个不存在绝对路径 -> 取它(由start创建)" "$T/share/nope2" "$(cat "$T/tmp/dl")"
SHARE_PATHS="/proc/nonexistent-xyz:$T/share/asterlink/downloads" dl_of_start > "$T/tmp/dl"; check "第一个不可写 -> 回落 PKGVAR/downloads" "$T/var/downloads" "$(cat "$T/tmp/dl")"
SHARE_PATHS="$T/share/asterlink/downloads" dl_of_start > "$T/tmp/dl"; check "正常单路径 -> 采用" "$T/share/asterlink/downloads" "$(cat "$T/tmp/dl")"

echo
echo "############ 10. 端口优先级 ############"
port_of_start() {
    : > "$T/var/info.log"
    run main start > "$T/tmp/out" 2>&1
    grep 'starting wenxi' "$T/var/info.log" | tail -1 | grep -o 'port=[0-9]*' | cut -d= -f2
    run main stop > /dev/null 2>&1
}
SVC_PORT=8787 port_of_start > "$T/tmp/p"; check "TRIM_SERVICE_PORT=8787" "8787" "$(cat "$T/tmp/p")"
SVC_PORT="" EXTRA_ENV="wizard_port=9999" port_of_start > "$T/tmp/p"; check "PORT 空 + wizard_port=9999" "9999" "$(cat "$T/tmp/p")"
SVC_PORT="" port_of_start > "$T/tmp/p"; check "两者都空 -> 8787" "8787" "$(cat "$T/tmp/p")"
SVC_PORT=9123 port_of_start > "$T/tmp/p"; check "TRIM_SERVICE_PORT 优先于 wizard_port" "9123" "$(cat "$T/tmp/p")"

echo
echo "############ 11. 启动即崩 -> 1（不当成成功） ############"
cp "$T/app/bin/wenxi-server" "$T/app/bin/wenxi-server.bak"
printf '#!/bin/bash\necho "cannot bind 8787"\nexit 9\n' > "$T/app/bin/wenxi-server"
chmod +x "$T/app/bin/wenxi-server"
: > "$T/tmp/err.txt"
run main start > "$T/tmp/out" 2>&1; rc=$?
check "子进程秒退时 start 退出码" "1" "$rc"
check "  -> 不留脏 pid 文件" "1" "$([ -e "$T/var/app.pid" ] && echo 0 || echo 1)"
echo "        错误内容: $(cat "$T/tmp/err.txt")"
mv "$T/app/bin/wenxi-server.bak" "$T/app/bin/wenxi-server"; chmod +x "$T/app/bin/wenxi-server"

echo
echo "############ 12. install_init ############"
rm -rf "$T/var"; mkdir -p "$T/var"
: > "$T/tmp/err.txt"
run install_init > "$T/tmp/out" 2>&1; rc=$?
check "install_init 退出码" "0" "$rc"
check "install_init stdout 为空" "0" "$(stdout_bytes)"
check "install_init 建出 PKGVAR/downloads" "1" "$([ -d "$T/var/downloads" ] && echo 1 || echo 0)"
run install_init > "$T/tmp/out" 2>&1; check "install_init 可重复执行" "0" "$?"

echo
echo "############ 13. install_callback（关键：install.log 环境快照） ############"
: > "$T/tmp/err.txt"
run install_callback > "$T/tmp/out" 2>&1; rc=$?
check "install_callback 退出码" "0" "$rc"
check "install_callback stdout 为空" "0" "$(stdout_bytes)"
check "install.log 已生成" "1" "$([ -s "$T/var/install.log" ] && echo 1 || echo 0)"
for k in TRIM_DATA_SHARE_PATHS TRIM_SERVICE_PORT TRIM_SYS_ARCH TRIM_APPDEST TRIM_PKGVAR; do
    if grep -q "^${k}=" "$T/var/install.log"; then
        printf '  PASS  install.log 含 %s = %s\n' "$k" "$(grep "^${k}=" "$T/var/install.log" | tail -1 | cut -d= -f2-)"
        PASS=$((PASS + 1))
    else
        printf '  FAIL  install.log 缺 %s\n' "$k"; FAIL=$((FAIL + 1))
    fi
done
run install_callback > "$T/tmp/out" 2>&1; check "install_callback 可重复执行" "0" "$?"

echo
echo "############ 14. upgrade_init / upgrade_callback ############"
: > "$T/var/info.log"
run main start > /dev/null 2>&1
: > "$T/tmp/err.txt"
run upgrade_init > "$T/tmp/out" 2>&1; rc=$?
check "upgrade_init 退出码" "0" "$rc"
check "upgrade_init stdout 为空" "0" "$(stdout_bytes)"
check "upgrade_init 停掉了服务" "3" "$(run main status >/dev/null 2>&1; echo $?)"
: > "$T/tmp/err.txt"
run upgrade_callback > "$T/tmp/out" 2>&1; rc=$?
check "upgrade_callback 退出码（含自动重新拉起）" "0" "$rc"
check "upgrade_callback stdout 为空" "0" "$(stdout_bytes)"
check "upgrade_callback 把服务拉起来了" "0" "$(run main status >/dev/null 2>&1; echo $?)"
run main stop > /dev/null 2>&1

echo
echo "############ 15. uninstall_init / uninstall_callback ############"
: > "$T/var/info.log"
run main start > /dev/null 2>&1
: > "$T/tmp/err.txt"
run uninstall_init > "$T/tmp/out" 2>&1; rc=$?
check "uninstall_init 退出码" "0" "$rc"
check "uninstall_init stdout 为空" "0" "$(stdout_bytes)"
check "uninstall_init 停掉了服务" "3" "$(run main status >/dev/null 2>&1; echo $?)"
check "uninstall_init 后无残留进程" "0" "$(pgrep -f "$T/app/bin/wenxi-server" | wc -l | tr -d ' ')"
: > "$T/tmp/err.txt"
run uninstall_callback > "$T/tmp/out" 2>&1; rc=$?
check "uninstall_callback 退出码" "0" "$rc"
check "uninstall_callback stdout 为空" "0" "$(stdout_bytes)"
run uninstall_init > "$T/tmp/out" 2>&1; check "uninstall_init 未运行时也返回 0" "0" "$?"

echo
echo "############ 16. config_init / config_callback ############"
: > "$T/tmp/err.txt"
run config_init > "$T/tmp/out" 2>&1; rc=$?
check "config_init 无 wizard_port 时通过" "0" "$rc"
EXTRA_ENV="wizard_port=8788" run config_init > "$T/tmp/out" 2>&1; check "config_init 合法端口通过" "0" "$?"
EXTRA_ENV="wizard_port=abc" run config_init > "$T/tmp/out" 2>&1; rc=$?
check "config_init 非数字端口拒绝" "1" "$rc"
echo "        错误内容: $(cat "$T/tmp/err.txt")"
EXTRA_ENV="wizard_port=99" run config_init > "$T/tmp/out" 2>&1; check "config_init 端口过短拒绝" "1" "$?"
EXTRA_ENV="wizard_port=99999" run config_init > "$T/tmp/out" 2>&1; check "config_init 端口过长拒绝" "1" "$?"
# callback：服务未运行时不主动拉起
run config_callback > "$T/tmp/out" 2>&1; rc=$?
check "config_callback 服务未运行时退出码" "0" "$rc"
check "config_callback 未运行时不去拉起服务" "3" "$(run main status >/dev/null 2>&1; echo $?)"
# callback：服务运行中时重启
run main start > /dev/null 2>&1
old_pid=$(cat "$T/var/app.pid" | tr -d '[:space:]')
: > "$T/tmp/err.txt"
run config_callback > "$T/tmp/out" 2>&1; rc=$?
new_pid=$(cat "$T/var/app.pid" 2>/dev/null | tr -d '[:space:]')
check "config_callback 运行中时退出码" "0" "$rc"
check "config_callback 重启后服务在运行" "0" "$(run main status >/dev/null 2>&1; echo $?)"
check "config_callback 重启换了新 pid" "1" "$([ "$old_pid" != "$new_pid" ] && echo 1 || echo 0)"
run main stop > /dev/null 2>&1

echo
echo "############ 17. 权限不足时 status -> 1（ST_ERROR 分支） ############"
echo "1" > "$T/var/app.pid"
chmod 000 "$T/var/app.pid"
if [ -r "$T/var/app.pid" ]; then
    echo "  SKIP  当前用户可读 chmod 000 文件，无法构造该场景"
else
    : > "$T/tmp/err.txt"
    run main status > "$T/tmp/out" 2>&1; rc=$?
    check "pid 文件不可读时 status -> 1" "1" "$rc"
fi
chmod 644 "$T/var/app.pid" 2>/dev/null; rm -f "$T/var/app.pid"

echo
echo "=================================================="
echo "总计: PASS=$PASS FAIL=$FAIL"
echo "临时环境保留在 $T （含 var/info.log、var/install.log）"
echo "=================================================="
[ "$FAIL" -eq 0 ] || exit 1
exit 0
