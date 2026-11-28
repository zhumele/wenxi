# 源码获取说明 / Source Code Offer

> 本文件随 `.fpk` 安装包一起分发，用于履行 **GNU AGPL-3.0 第 13 条（Remote Network Interaction）**
> 与 **GNU GPL-3.0** 关于「向接收方提供对应源码」的义务。

---

## 1. 本安装包是什么

| 项 | 值 |
|---|---|
| 应用名 | 文析助手（AsterLink） |
| fnOS 包名 | `asterlink` |
| 包内版本 | manifest `version = 2.5.0` |
| 上游项目 | <https://github.com/z7786/wenxi> |
| 本包构建来源（fork） | <https://github.com/zhumele/wenxi> |
| 许可 | **AGPL-3.0**（项目自身）+ **GPL-3.0**（Gopeed 下载内核） |
| 许可全文 | 同目录 `LICENSE.txt`、`Gopeed-LICENSE.txt`；第三方清单见 `THIRD_PARTY_NOTICES.md` |

**本包是第三方构建，不是上游官方发行版。**
上游 `docs/LICENSING.md` 明确要求衍生版本不得冒称官方版本；项目名称、图标与发布签名用于标识官方发行渠道。
本包仅由第三方为适配飞牛 fnOS 而构建，未经上游背书。

---

## 2. 对应源码（Corresponding Source）

### 2.1 上游基线

| 项 | 值 |
|---|---|
| 上游 tag | `v2.4.5+245` |
| 上游 commit | `97d6a057c72d9857156a5cbaa6a837b3f47adfe4` |
| 提交时间 | 2026-11-27 22:35:46 +0800 |
| 提交标题 | `Merge 2.4.5 client release (#97)` |
| 取得方式 | <https://github.com/z7786/wenxi/tree/v2.4.5+245> |

### 2.2 本包相对上游的新增内容（**必需，否则无法重建本包**）

在 `97d6a057…` 基础上，本包额外包含以下 **4 个新增目录**（不修改任何上游已跟踪文件）：

```
fnos/                                fnOS 打包工程（manifest、cmd/、config/、wizard/、app/）
webui/                               Web 前端源码（Vite + TypeScript）
native/gopeed/cmd/wenxi-server/      Go 服务入口（复用 Gopeed REST + embed 前端）
parser/                              （M2 预留，本包未编译进二进制）
```

这 4 个目录同时构成 **Gopeed 内核二进制（GPL-3.0）的修改/构建材料**，以及
`fnos/app/bin/wenxi-server` 这个 ELF 的完整构建输入。

### 2.3 ⚠️ 分发前必须完成的前置动作

> **截至本包构建时，上述新增目录在 fork 仓库中尚未提交**（`git status` 显示为 `??` untracked）。
> 也就是说：**仅访问 `https://github.com/zhumele/wenxi` 的 `main` 分支，取不到本包的对应源码。**

**本包对应源码（已发布）**：

```
本包对应源码 tag:  fnos-2.6.0
可访问地址:        https://github.com/zhumele/wenxi/tree/fnos-2.6.0
                   （或 https://github.com/zhumele/wenxi/releases/tag/fnos-2.6.0 ，含同批构建的 .fpk 产物）
上游基线:          z7786/wenxi  tag v2.4.5+245  commit 97d6a057c72d9857156a5cbaa6a837b3f47adfe4
```

**校验方法**（任何人可独立验证源码与二进制的一致性）：

```bash
git clone https://github.com/zhumele/wenxi && cd wenxi
git checkout fnos-2.6.0
bash fnos/scripts/build.sh x86
# 产物 dist/asterlink-x86.fpk 应可复现本包内容
```

`fnos/scripts/build.sh` 内部会：构建 webui → 拷进 Go embed 目录 →
以 `CGO_ENABLED=0` 静态编译 → `fnpack build`。因此该脚本即完整、可重现的构建材料。

---

## 3. 二进制与第三方的对应关系

`fnos/app/bin/wenxi-server` 是 **静态链接的 x86-64 ELF**（约 33 MB，`CGO_ENABLED=0`），
内含 Gopeed 内核及其全部 vendored 依赖。

| 组件 | 许可 | 对应源码位置 | 许可文件 |
|---|---|---|---|
| AsterLink 项目自身 | AGPL-3.0 | 上述 fork 仓库 | `LICENSE.txt`（AGPL-3.0 全文） |
| Gopeed 下载内核 1.8.1 | **GPL-3.0** | `native/gopeed/`（含 `vendor/`、`go.mod`、`go.sum`）；上游 <https://github.com/GopeedLab/gopeed/tree/v1.8.1> | `Gopeed-LICENSE.txt` |
| ED2K 内核（Kelpie / goed2k） | MIT + BSD（UPnP 部分） | `native/gopeed/internal/ed2kcore/` | `Kelpie-LICENSE.txt`、`Kelpie-NOTICE.txt`、`Kelpie-UPnP-BSD.txt` |
| vendored Go 依赖（135 个许可文件） | MIT / BSD-3 / Apache-2.0 / MPL-2.0 / BSD-2 / ISC | `native/gopeed/vendor/`（随仓库提供） | 各包内 LICENSE；汇总见 `THIRD_PARTY_NOTICES.md` |

> `vendor/` 下的依赖均为宽松许可或弱 copyleft（MPL-2.0），**不含 GPL/AGPL 依赖**；
> 真正触发源码开放义务的是上表前两行（项目自身 AGPL-3.0 与 Gopeed 内核 GPL-3.0）。

---

## 4. 完整许可文件清单（本目录）

```
LICENSE.txt                  AGPL-3.0 全文（项目自身）
Gopeed-LICENSE.txt           GPL-3.0 全文（Gopeed 内核）
Kelpie-LICENSE.txt           MIT（ED2K 内核 Kelpie）
Kelpie-NOTICE.txt            goed2k / Syncthing / Taipei-Torrent 归属声明（MIT）
Kelpie-UPnP-BSD.txt          UPnP 部分 BSD 许可
THIRD_PARTY_NOTICES.md       完整第三方组件清单（来源、固定版本、修改记录）
```

安装后位于：`/var/apps/asterlink/target/ui/licenses/`

---

## 5. 联系与更正

若你是权利人或下游分发者，认为本包在许可归属、源码提供方式或商标使用上有需更正之处，
请通过 <https://github.com/zhumele/wenxi/issues> 提交 issue，我们会尽快处理。

---

*本文件本身以 AGPL-3.0 发布，可与本包一并自由复制。*
