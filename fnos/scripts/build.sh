#!/bin/bash
# 文析助手 (AsterLink) fnOS 打包脚本
#
#   bash wenxi/fnos/scripts/build.sh [x86|arm]
#
# 一条命令跑完：前端构建 → 拷进 Go embed 目录 → 编静态二进制 → fnpack build → 收进 dist/
#
# 用法:
#   bash fnos/scripts/build.sh          # 默认 x86
#   bash fnos/scripts/build.sh arm      # ARM 版
#   SKIP_WEBUI=1 bash fnos/scripts/build.sh   # 跳过前端（仅调试打包链路，产物不可交付）
#
# 退出码: 0 成功；非 0 失败（任一步失败都立即中止）
#
# ⚠️ 关键：fnpack build 打包失败时退出码仍然是 0（实测 fnpack 1.2.4）。
#    因此绝不能用 `set -e` 判定打包结果，必须显式 grep "Packing successfully" + 校验产物文件存在。

set -euo pipefail

# ---------------------------------------------------------------- 路径
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FNOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_DIR="$(cd "${FNOS_DIR}/.." && pwd)"
WEBUI_DIR="${REPO_DIR}/webui"
GOPEED_DIR="${REPO_DIR}/native/gopeed"
SERVER_SRC="${GOPEED_DIR}/cmd/wenxi-server"
EMBED_WEB_DIR="${SERVER_SRC}/web"
BIN_OUT="${FNOS_DIR}/app/bin/wenxi-server"
DIST_DIR="${REPO_DIR}/dist"

# M2：Dart 解析服务（wenxi-parser）双进程之二
PARSER_DIR="${REPO_DIR}/parser"
PARSER_SRC="${PARSER_DIR}/bin/server.dart"
PARSER_BIN_OUT="${FNOS_DIR}/app/bin/wenxi-parser"
# 构建缓存根：GOCACHE/GOMODCACHE/Dart SDK/HOME/PUB_CACHE 都落在工作区可写目录
CACHE_ROOT="$(cd "${REPO_DIR}/.." && pwd)"

# ---------------------------------------------------------------- 参数
ARCH="${1:-x86}"
case "${ARCH}" in
    x86)
        GOARCH_VALUE="amd64"
        ;;
    arm)
        GOARCH_VALUE="arm64"
        ;;
    *)
        echo "错误: 未知架构 '${ARCH}'，只支持 x86 或 arm" >&2
        exit 1
        ;;
esac

FPK_NAME="asterlink-${ARCH}.fpk"

log() { printf '\n=== %s ===\n' "$1"; }
die() { printf '错误: %s\n' "$1" >&2; exit 1; }

log "构建目标: ARCH=${ARCH} (GOARCH=${GOARCH_VALUE})"
echo "仓库根目录: ${REPO_DIR}"

# ---------------------------------------------------------------- 环境
# 缓存目录默认落在仓库旁的 .build/（可用环境变量 GOCACHE/GOMODCACHE 覆盖）
REPO_PARENT="$(cd "${REPO_DIR}/.." && pwd)"
export GOCACHE="${GOCACHE:-${REPO_PARENT}/.build/gocache}"
export GOMODCACHE="${GOMODCACHE:-${REPO_PARENT}/.build/gomod}"
# Go 需在 PATH 中（1.24+）；Dart SDK 的定位见 wenxi/parser/README.md
export CGO_ENABLED=0
export GOOS=linux
export GOARCH="${GOARCH_VALUE}"

echo "GOCACHE=${GOCACHE}"
echo "GOMODCACHE=${GOMODCACHE}"

# ---------------------------------------------------------------- 0. 前置检查
log "0/6 前置检查"

command -v go >/dev/null 2>&1 || die "找不到 go，请确认 Go 1.24+ 已在 PATH 中"
command -v fnpack >/dev/null 2>&1 || die "找不到 fnpack（应为 /usr/local/bin/fnpack）"
echo "go:     $(go version)"
echo "fnpack: $(command -v fnpack)"

[ -d "${GOPEED_DIR}" ] || die "缺少 Go 源码目录: ${GOPEED_DIR}"
[ -f "${SERVER_SRC}/main.go" ] || die "缺少服务入口: ${SERVER_SRC}/main.go"
# M2：Dart 解析服务源码（构建期需要，产物只带二进制、源码不进包）
[ -d "${PARSER_DIR}" ] || die "缺少 Dart 解析服务目录: ${PARSER_DIR}"
[ -f "${PARSER_SRC}" ] || die "缺少 Dart 解析服务入口: ${PARSER_SRC}"
[ -f "${PARSER_DIR}/pubspec.yaml" ] || die "缺少 ${PARSER_DIR}/pubspec.yaml"

# fnpack 强制项预检 —— 失败信息比 fnpack 内建的更可读（且 fnpack 失败仍返 0）
for required in manifest config/privilege config/resource ICON.PNG ICON_256.PNG app/ui/config cmd/main; do
    [ -f "${FNOS_DIR}/${required}" ] || die "缺少 fnpack 必需文件: fnos/${required}"
done
echo "fnpack 必需文件: 齐备"

# T4 门禁：没有真实前端产物就硬失败，绝不用占位页静默出包
if [ "${SKIP_WEBUI:-0}" = "1" ]; then
    echo "⚠️  SKIP_WEBUI=1：跳过前端构建，产物仅供调试打包链路，不可交付"
else
    [ -d "${WEBUI_DIR}" ] || die "缺少前端工程目录: ${WEBUI_DIR}"
    [ -f "${WEBUI_DIR}/package.json" ] || die "缺少 ${WEBUI_DIR}/package.json"
    [ -f "${WEBUI_DIR}/package-lock.json" ] || die "缺少 ${WEBUI_DIR}/package-lock.json（npm ci 需要 lockfile）"
fi

# ---------------------------------------------------------------- 1. 前端
log "1/6 构建前端 webui"

if [ "${SKIP_WEBUI:-0}" = "1" ]; then
    echo "已跳过（SKIP_WEBUI=1）"
    [ -d "${WEBUI_DIR}/dist" ] || die "SKIP_WEBUI=1 但 webui/dist 不存在，无法继续"
else
    if [ ! -d "${WEBUI_DIR}/node_modules" ] || [ ! -f "${WEBUI_DIR}/node_modules/.package-lock.json" ]; then
        echo "node_modules 不完整，执行 npm ci ..."
        ( cd "${WEBUI_DIR}" && npm ci )
    else
        echo "node_modules 已存在，跳过 npm ci（如需强制重装请先删掉它）"
    fi

    ( cd "${WEBUI_DIR}" && npm run build )

    [ -f "${WEBUI_DIR}/dist/index.html" ] || die "webui 构建后没有 dist/index.html —— 前端构建失败，请先完成 T4"
    echo "前端产物:"
    find "${WEBUI_DIR}/dist" -type f -printf '  %p (%s bytes)\n'
fi

# ---------------------------------------------------------------- 2. 拷前端进 embed 目录
log "2/6 同步前端产物到 Go embed 目录"

[ -d "${WEBUI_DIR}/dist" ] || die "webui/dist 缺失，请先完成 T4（前端工程）后重试。不接受用占位页出正式包。"

mkdir -p "${EMBED_WEB_DIR}"
# 只清 web/ 下的产物，保留 T3 可能放在这里的东西之外的一切（web/ 本就是 embed 专用目录）
find "${EMBED_WEB_DIR}" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
cp -a "${WEBUI_DIR}/dist/." "${EMBED_WEB_DIR}/"

# ---- 2b. 许可文件同步进 embed 目录 ----
# Go 服务把 embed 的 web/ 挂在 PathPrefix("/")（pkg/rest/server.go），
# 而 fnos/app/ui/licenses/ 是应用中心侧的目录，两者不互通。
# 不拷这一份，前端「关于」页链的 /licenses/LICENSE.txt 必然 404，
# AGPL §13 的「提供许可全文」就只落在安装目录里、网络用户取不到。
LICENSE_SRC="${FNOS_DIR}/app/ui/licenses"
if [ -d "${LICENSE_SRC}" ]; then
    mkdir -p "${EMBED_WEB_DIR}/licenses"
    cp -a "${LICENSE_SRC}/." "${EMBED_WEB_DIR}/licenses/"
    echo "已同步许可文件到 ${EMBED_WEB_DIR}/licenses/ （共 $(find "${EMBED_WEB_DIR}/licenses" -type f | wc -l) 个文件）"
else
    echo "⚠️  警告: ${LICENSE_SRC} 不存在，产物内将缺少 /licenses/* —— 不满足 AGPL §13，不可对外分发" >&2
fi

[ -f "${EMBED_WEB_DIR}/index.html" ] || die "拷贝后 ${EMBED_WEB_DIR}/index.html 不存在"
echo "已同步到 ${EMBED_WEB_DIR}:"
find "${EMBED_WEB_DIR}" -type f -printf '  %p (%s bytes)\n'

# ---------------------------------------------------------------- 3. 编译 wenxi-parser（Dart AOT）
log "3/6 编译 wenxi-parser（Dart 静态 AOT）"

# T8 硬坑：dart pub get 把分析/统计状态写 $HOME，$HOME 不可写时**构建期直接失败**
# （PathAccessException: Creation failed ... .dart-tool, Permission denied）。
# 把 HOME/PUB_CACHE/XDG_DATA_HOME 全部钉到工作区可写目录（运行期同一套落点见 cmd/main）。
OLD_HOME="${HOME:-}"
export HOME="${CACHE_ROOT}/.home"
export PUB_CACHE="${CACHE_ROOT}/.pubcache"
export XDG_DATA_HOME="${HOME}/.local/share"
mkdir -p "${HOME}" "${PUB_CACHE}" "${XDG_DATA_HOME}" 2>/dev/null || true
echo "HOME=${HOME}  PUB_CACHE=${PUB_CACHE}"

# ---- 找 Dart SDK（位置见 wenxi/parser/README.md）；找不到就按 README 装 ----
DART_BIN=""
for cand in \
    "${CACHE_ROOT}/.dart-sdk/dart-sdk/bin/dart" \
    "${PARSER_DIR}/../.dart-sdk/dart-sdk/bin/dart" \
    "${PARSER_DIR}/.dart-sdk/dart-sdk/bin/dart"; do
    if [ -x "${cand}" ]; then DART_BIN="${cand}"; break; fi
done
if [ -z "${DART_BIN}" ] && command -v dart >/dev/null 2>&1; then
    DART_BIN="$(command -v dart)"
fi

if [ -z "${DART_BIN}" ]; then
    echo "未找到 Dart SDK，按 wenxi/parser/README.md 下载安装 ..."
    DART_SDK_VER="3.14.1"
    # SDK 跑在构建机上，按构建机架构选 SDK（编译目标由 --target-arch 决定，与 SDK 架构无关）
    case "$(uname -m)" in
        aarch64|arm64) SDK_ARCH="arm64" ;;
        *) SDK_ARCH="x64" ;;
    esac
    SDK_URL="https://storage.googleapis.com/dart-archive/channels/stable/release/${DART_SDK_VER}/sdk/dartsdk-linux-${SDK_ARCH}-release.zip"
    SDK_ZIP="${CACHE_ROOT}/dartsdk.zip"
    PROXY="${DART_SDK_PROXY:-http://127.0.0.1:7890}"
    echo "下载 ${SDK_URL}（先试代理 ${PROXY}，失败再直连）"
    curl -fL --proxy "${PROXY}" -o "${SDK_ZIP}" "${SDK_URL}" 2>/dev/null \
        || curl -fL -o "${SDK_ZIP}" "${SDK_URL}" \
        || die "Dart SDK 下载失败（代理与直连都失败）"
    command -v unzip >/dev/null 2>&1 || die "缺少 unzip，无法解压 Dart SDK"
    mkdir -p "${CACHE_ROOT}/.dart-sdk"
    unzip -q -o "${SDK_ZIP}" -d "${CACHE_ROOT}/.dart-sdk" || die "Dart SDK 解压失败"
    DART_BIN="${CACHE_ROOT}/.dart-sdk/dart-sdk/bin/dart"
    [ -x "${DART_BIN}" ] || die "安装后仍找不到可执行的 ${DART_BIN}"
fi
echo "Dart SDK: ${DART_BIN}"
"${DART_BIN}" --version 2>&1 | head -1

# ---- 拉依赖（幂等）----
( cd "${PARSER_DIR}" && "${DART_BIN}" pub get )

# ---- 目标架构映射（dart compile exe 用 --target-arch 交叉出包）----
case "${ARCH}" in
    x86) DART_TARGET_ARCH="x64" ;;
    arm) DART_TARGET_ARCH="arm64" ;;
esac

( cd "${PARSER_DIR}" && "${DART_BIN}" compile exe \
      --target-os linux --target-arch "${DART_TARGET_ARCH}" \
      "${PARSER_SRC}" -o "${PARSER_BIN_OUT}" )

[ -f "${PARSER_BIN_OUT}" ] || die "Dart 编译未产出 ${PARSER_BIN_OUT}"
chmod 0755 "${PARSER_BIN_OUT}"
PARSER_BIN_SIZE="$(stat -c%s "${PARSER_BIN_OUT}")"
echo "产物: ${PARSER_BIN_OUT} (${PARSER_BIN_SIZE} bytes)"
file "${PARSER_BIN_OUT}"

# 校验编进去的是真实 parser 入口（用 grep -c 防 SIGPIPE 假失败，见 fnpack-reference）
PARSER_HITS="$(strings "${PARSER_BIN_OUT}" | grep -c 'ASTERLINK_PARSER_PORT' || true)"
if [ "${PARSER_HITS:-0}" -lt 1 ]; then
    die "二进制里找不到 ASTERLINK_PARSER_PORT —— 不是预期的 parser 入口，拒绝打包"
fi
echo "校验通过: 含 ASTERLINK_PARSER_PORT（命中 ${PARSER_HITS} 次）"

# 部署面风险提示（08 文档 §3）：Dart 二进制动态链接 glibc，需目标机 glibc ≥ 符号版本。
# 仅提示不拦截——实际判定要跑 08 §3.2 的实机验证命令。
if command -v objdump >/dev/null 2>&1; then
    PARSER_GLIBC="$(objdump -T "${PARSER_BIN_OUT}" 2>/dev/null | grep -oE 'GLIBC_[0-9]+\.[0-9]+' | sed 's/GLIBC_//' | sort -V | tail -1 || true)"
    echo "⚠️  parser 二进制动态链接，要求 glibc ≥ ${PARSER_GLIBC:-未知}；实机 glibc 需 ≥ 此值（08 文档 §3.2）"
fi

# 只带二进制：parser 源码在 ${PARSER_DIR}（fnos/ 之外），不进 fpk；此处只把产物落到 app/bin/
echo "已产出 parser 二进制（源码不进包）: ${PARSER_BIN_OUT}"

# 恢复 HOME（Go 用 GOCACHE/GOMODCACHE、fnpack 不依赖 HOME，但恢复以保持与 M1 一致的环境）
export HOME="${OLD_HOME}"

# ---------------------------------------------------------------- 4. 编译 Go 静态二进制
log "4/6 编译 wenxi-server（静态链接）"

( cd "${GOPEED_DIR}" && GOFLAGS=-mod=vendor go build -trimpath -ldflags="-s -w" -o "${BIN_OUT}" ./cmd/wenxi-server )

[ -f "${BIN_OUT}" ] || die "编译未产出 ${BIN_OUT}"
chmod 0755 "${BIN_OUT}"
BIN_SIZE="$(stat -c%s "${BIN_OUT}")"
echo "产物: ${BIN_OUT} (${BIN_SIZE} bytes)"
file "${BIN_OUT}"

# 证明编进去的是 T3 的真实入口，而不是空壳/占位
#
# 注意：这里不能用 `strings ... | grep -q ...`。在 `set -o pipefail` 下，
# grep -q 命中后立即退出会关闭管道，strings 收到 SIGPIPE（退出码 141），
# 于是整条管道返回 141 —— 明明找到了却判成失败（本脚本第一版就踩了这个坑）。
# 用 grep -c 让它读完整个输入，就不会有 SIGPIPE。
EMBEDDED_HITS="$(strings "${BIN_OUT}" | grep -c 'ASTERLINK_DOWNLOAD_DIR' || true)"
if [ "${EMBEDDED_HITS:-0}" -lt 1 ]; then
    die "二进制里找不到 ASTERLINK_DOWNLOAD_DIR —— 说明编进去的不是 T3 的 wenxi-server 入口（可能是空壳），拒绝打包"
fi
echo "校验通过: 二进制内含 ASTERLINK_DOWNLOAD_DIR（命中 ${EMBEDDED_HITS} 次，T3 真实入口）"

# M2 反代标记：证明 /api/parse/* 反代真编进去了，防旧二进制混入（lead 集成要求）。
# parser_unavailable 是 parse_proxy.go 的结构化 503 错误码，仅在含反代的二进制里出现。
PROXY_HITS="$(strings "${BIN_OUT}" | grep -c 'parser_unavailable' || true)"
if [ "${PROXY_HITS:-0}" -lt 1 ]; then
    die "二进制里找不到 parser_unavailable —— 说明 /api/parse 反代没编进去（旧 wenxi-server 二进制），拒绝打包"
fi
echo "校验通过: 二进制内含 parser_unavailable（命中 ${PROXY_HITS} 次，/api/parse 反代已就位）"

# 静态链接校验：飞牛 NAS 上不能依赖宿主机 glibc 版本
BIN_FILE_INFO="$(file "${BIN_OUT}")"
case "${BIN_FILE_INFO}" in
    *statically\ linked*)
        echo "校验通过: statically linked"
        ;;
    *)
        echo "⚠️  警告: 二进制不是静态链接，可能在目标机上因 glibc 版本失败" >&2
        ;;
esac

# ---------------------------------------------------------------- 5. fnpack build
log "5/6 fnpack build"

FNOS_BUILD_LOG="$(mktemp -t fnpack-build-XXXXXX.log)"
set +e
( cd "${FNOS_DIR}" && fnpack build ) 2>&1 | tee "${FNOS_BUILD_LOG}"
FNOS_WORKDIR_STATUS="${PIPESTATUS[0]}"
set -e

# 坑 1：fnpack 打包失败时退出码是 0，只能靠输出文本判定
# 同样避免 grep -q：用 grep -c 让它读完整个文件（SIGPIPE 见上）
if ! grep -c 'Packing successfully' "${FNOS_BUILD_LOG}" >/dev/null 2>&1; then
    rm -f "${FNOS_BUILD_LOG}"
    die "fnpack build 失败（fnpack 自身退出码可能是 0，以它上面的输出为准）"
fi

[ -f "${FNOS_DIR}/asterlink.fpk" ] || die "fnpack 报告成功但没有产出 ${FNOS_DIR}/asterlink.fpk"

echo "fnpack 报告: Packing successfully（fnpack 进程退出码=${FNOS_WORKDIR_STATUS}）"
rm -f "${FNOS_BUILD_LOG}"

# ---------------------------------------------------------------- 6. 归档产物
log "6/6 归档产物到 dist/"

mkdir -p "${DIST_DIR}"
mv -f "${FNOS_DIR}/asterlink.fpk" "${DIST_DIR}/${FPK_NAME}"

[ -f "${DIST_DIR}/${FPK_NAME}" ] || die "产物未出现在 ${DIST_DIR}/${FPK_NAME}"

FPK_SIZE="$(stat -c%s "${DIST_DIR}/${FPK_NAME}")"
echo "交付物: ${DIST_DIR}/${FPK_NAME} (${FPK_SIZE} bytes)"

# 产物结构自检：manifest / config / cmd / app 四类必须在
echo "--- 产物结构校验 ---"
PKG_LIST="$(tar -tzf "${DIST_DIR}/${FPK_NAME}")"
for must in '^manifest$' '^config/' '^cmd/' '^app\.tgz$'; do
    if printf '%s\n' "${PKG_LIST}" | grep -cE "${must}" >/dev/null 2>&1; then
        echo "  有 ${must}"
    else
        die "产物缺少 ${must}"
    fi
done

# fpk 是 gzip+tar（不是 zip），app.tgz 内层须含双进程二进制（M2）
echo "--- app.tgz 内层二进制校验（M2 双进程）---"
APP_TGZ_LIST="$(tar -xzf "${DIST_DIR}/${FPK_NAME}" app.tgz -O 2>/dev/null | tar -tzf - 2>/dev/null)"
for must in 'bin/wenxi-server$' 'bin/wenxi-parser$'; do
    if printf '%s\n' "${APP_TGZ_LIST}" | grep -cE "${must}" >/dev/null 2>&1; then
        echo "  有 ${must}"
    else
        die "app.tgz 缺少 ${must}"
    fi
done

echo
echo "=================================================="
echo "构建成功"
echo "  架构:   ${ARCH} (${GOARCH_VALUE})"
echo "  产物:   ${DIST_DIR}/${FPK_NAME}"
echo "  大小:   ${FPK_SIZE} bytes"
echo "  安装:   appcenter-cli install-fpk ${DIST_DIR}/${FPK_NAME}"
echo "=================================================="
