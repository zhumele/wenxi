# 文析助手 Web 前端（AsterLink WebUI / M1）

飞牛 fnOS 应用「文析助手」的 Web 界面。原 App 是 5.8 万行 Flutter 代码，
在飞牛桌面（iframe）里无法复用，所以这一层是**新写**的，直接对着 Gopeed
下载内核现成的 REST API 说话。

产物会被 `//go:embed` 进 Go 二进制，由 `wenxi-server` 从根路径提供，
所以**不需要单独的 Web 服务进程**。

## 技术选型

| 项 | 选择 | 理由 |
|---|---|---|
| 构建 | Vite 5 + TypeScript 5 | 产物小、构建快、零运行时依赖 |
| UI | 原生 DOM（`src/lib/dom.ts`） | 两个页面 + 一个设置面板，引 React/Vue 不划算 |
| 路由 | hash（`#/tasks`、`#/new`、`#/settings`） | iframe 里用 history 路由刷新会 404 |
| 进度 | **2 秒轮询** | 飞牛桌面 iframe 的 WebSocket 升级与同源判定都不稳 |
| 资源路径 | 相对路径（`base: './'`） | embed 进二进制后可从任意前缀访问 |

构建产物实测（`npm run build`）：

```
dist/index.html         0.43 kB │ gzip:  0.29 kB
dist/assets/style.css  10.62 kB │ gzip:  2.77 kB
dist/assets/app.js     26.10 kB │ gzip: 11.56 kB
```

合计约 37 KB（gzip 后约 15 KB），单个 JS + 单个 CSS。

## 开发与构建

```bash
# 依赖安装（注意 npm cache 需指向可写目录，默认 ~/.npm-cache 在本机不可写）
export NPM_CONFIG_CACHE="${NPM_CONFIG_CACHE:-$HOME/.npm-cache}"
npm install

# 类型检查 + 构建 → dist/
npm run build

# 本地联调：静态站 + /api 反代到真实后端
node tools/serve.mjs --port 5273 --api http://127.0.0.1:8787 --dir dist
```

`npm run dev` 也可以用（Vite dev server，`/api` 已配好代理到 8787）。
dev server 端口是 5273，避开后端 8787/8788 与飞牛网关 4555。

## 目录结构

```
webui/
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
├── src/
│   ├── main.ts              # 顶栏 + hash 路由 + 轮询调度
│   ├── style.css            # 全部样式（含深色模式、窄屏降级）
│   ├── lib/
│   │   ├── api.ts           # REST 客户端 + 与 Go struct 对齐的 TS 类型
│   │   ├── store.ts         # 状态 + 2 秒轮询 + 并发保护
│   │   ├── format.ts        # 字节/速度/时长/百分比格式化
│   │   └── dom.ts           # 极简建元素工具
│   └── views/
│       ├── tasks.ts         # 任务列表（3 组 + 暂停/恢复/删除）
│       ├── new-download.ts  # 新建下载（多行批量 + 目录 + 限速）
│       └── settings.ts      # 设置（目录/并发数/BT 端口/做种）
└── tools/
    ├── serve.mjs            # 联调用静态站 + API 反代
    └── rangeserver.py       # 带 Range 支持的测试源（见下文「踩坑」）
```

## 后端接口：按真实代码写，与方案文档不一致的地方

接口定义来源：`wenxi/native/gopeed/pkg/rest/api.go`、
`pkg/rest/model/*.go`、`pkg/base/model.go`、`pkg/download/model.go`、
`pkg/download/downloader.go`、`internal/protocol/*/config.go`。

### ⚠️ 方案文档 §5 与代码不一致的 5 处

1. **暂停/恢复不是 `PATCH /api/v1/tasks/{id}`**
   文档写的是 PATCH，代码里**没有 PATCH 路由**。实际是：
   - `PUT /api/v1/tasks/{id}/pause`
   - `PUT /api/v1/tasks/{id}/continue`

2. **没有「全局限速」字段**
   `DownloaderStoreConfig` 只有 `downloadDir` / `maxRunning` /
   `protocolConfig` / `extra` / `proxy`。限速实际是：
   - HTTP：任务级 `OptsExtra.speedLimit`（字节/秒）
   - ED2K：任务级 `Options.speedLimit`
   - BT：进程级 `corebt.SetAsterLinkLimit`，**REST 完全未暴露**

   所以「设置 → 限速」做不成全局输入框，做成了「新建下载」里的单任务限速，
   设置页放一段如实说明。这是设计约束，不是没做完。

3. **`PATCH` 之外，配置的写入是整体替换**
   `PutConfig` 直接 `d.cfg.DownloaderStoreConfig = v`，不做 merge。
   前端因此必须先 GET 完整对象、只改要改的字段、再 PUT 回去，
   否则 `protocolConfig` / `userAgent` / `proxy` 会被写成零值。
   （已实测：保存后 `userAgent` 与 `proxy` 完好。）

4. **业务错误也是 HTTP 200**
   响应包是 `{code, msg, data}`，`code !== 0` 才算失败。HTTP 401 只在
   启用 `ApiToken` 时出现。前端 `api.ts` 同时判 `res.ok` 与 `code`。

5. **没有目录浏览接口**
   只有 `/fs/tasks/{id}/...`（读已下载文件）。所以下载目录只能用文本输入，
   配「默认目录 + 本机历史（localStorage）」做建议。**没有**伪造文件选择器。

### 其它按代码确认的事实

- 默认只注册了 `http` 与 `bt` 两个 FetcherManager
  （`pkg/download/model.go` 的 `DownloaderConfig.Init`）。**`ed2k` 没注册**，
  粘贴 `ed2k://` 会被判 `ErrUnSupportedProtocol`。前端保留了 ed2k 的识别与
  提示，但不会假装它能用。
- 任务名不是 `meta.res.name`，而是 `Task.MarshalJSON` 注入的 `name` 字段
  （优先 `opts.name` → resolve 后的资源名 → URL 解析名）。
- `res.size` 是 resolve 之后才有值；`res == null` 时进度百分比无法计算，
  界面显示 `—` 而不是 `0%`。
- `DELETE /api/v1/tasks/{id}?force=true` 连文件一起删；默认 `force=false`
  只删记录。界面上做成两段式确认，避免误删文件。

## 鉴权：M1 按「无鉴权」写

`pkg/rest` 的鉴权中间件对**所有路径**生效，不只是 `/api/*`
（`server.go` 里 `r.Use(...)` 覆盖整个 router）。设了 `ASTERLINK_API_TOKEN`
之后，浏览器直接 `GET /` 就是 401，连首屏 HTML 都拿不到。
浏览器导航和飞牛桌面 iframe **都无法附加自定义请求头**，所以：

- 不做 token 输入页，不往 localStorage 存 token
- 前端正常 `fetch('/api/v1/*')`，假定后端以空 Token 启动
- 若后端确实启用了 Token，界面会显示一条明确的橙色/红色说明（`main.ts`
  的 `describeError`），而不是白屏

鉴权方案由 T5 出结论文档，不在本任务内。

## 自测记录（真实后端，非 mock）

后端：`wenxi/native/gopeed/cmd/wenxi-server`（T3 产物）编译后以
`ASTERLINK_PORT=8787 ASTERLINK_DATA_DIR=/tmp/t4data
ASTERLINK_DOWNLOAD_DIR=/tmp/t4dl` 运行，鉴权关闭。

| 场景 | 结果 |
|---|---|
| `npm run build` | 通过，dist/ 产出 index.html + assets/app.js + assets/style.css |
| 资源相对路径 | `src="./assets/app.js"`、`href="./assets/style.css"` |
| 新建 HTTP 任务 → 进度变化 | 通过（限速 100 KB/s 实测 100–102 KB/s，进度 6.7%→13.9%→21.1%） |
| UI 暂停 | 通过（徽标转「已暂停」，按钮转「恢复」，后端 `status=pause`） |
| UI 恢复 | 通过（从 68.3% 续到 88.4%，未重下） |
| UI 删除（两段式确认） | 通过（行消失，分组计数回到 0） |
| 批量粘贴 4 行（含无效行） | 通过：2 个 HTTP 任务（第二个自动改名 `big (1).bin`）、1 个 BT 磁力任务、1 个无效行被跳过并提示 |
| 磁力 `dn` 提取显示名 | 通过（`BatchTest`） |
| 设置读取 | 通过（目录/并发数/连接数/BT 端口/做种值均来自后端） |
| 设置保存 | 通过（`maxRunning=3`、`bt.listenPort=51413`、`http.connections=8` 落库，`userAgent`/`proxy` 未被覆盖） |
| 1280 宽布局 | 通过（截图见验收说明） |
| 720 宽窄屏 | 通过，无横向溢出（`scrollWidth == innerWidth`） |
| 143 字符超长任务名 | 通过，单行省略号截断不溢出不换行 |
| hash 路由深链 | 通过（`/index.html#/settings` 直接打开即设置页，活跃标签正确） |
| hash 路由刷新 | 通过（服务端只见到 `/` 与 `/index.html`，均 200） |
| 2 秒轮询 | 通过（实测 9 个间隔全为 1999–2000 ms） |

### 自测中修掉的 3 个真实 bug

1. **`[hidden]` 被 `display:flex` 覆盖** —— 空的红色提示条一直在顶部占位。
   加全局 `[hidden] { display: none !important; }` 修复。
2. **保存成功的提示被轮询抹掉** —— 保存后 `refreshConfig()` 触发
   `fillFrom()`，把「设置已保存」在同一帧隐藏。改为 `fillFrom` 不清提示，
   由用户重新编辑（`markDirty`）或「放弃修改」来清。
3. **删除确认条与操作栏共用 class** —— 两个 `.task__actions` 同时存在，
   选择器歧义、也不利于后续维护。确认条改用独立 `.task__confirm`。

### 一个「看起来像 bug 但其实不是」的排查

用 `python3 -m http.server` 当下载源时，暂停后恢复的进度计数器会**从 0 重来**。
排查结论：该服务器**忽略 Range 请求头**并总返回 200+全量，Gopeed 因此判定
`res.range=false`，只能从头重下。换成支持 Range 的服务器
（`tools/rangeserver.py`，返回 206）后，`res.range=true`，暂停恢复正常续传，
计数器单调增长。

**这是测试源能力缺失，不是产品缺陷。** 保留 `tools/rangeserver.py`
是为了以后自测不要再被这个假象误导。

## 未验证项

- **飞牛桌面内的真实 iframe 渲染**：本轮只在普通浏览器里以 1280×813
  验证。真机 iframe 的 CSP、高度计算、以及飞牛主题是否覆盖 CSS 变量，
  需要 T7 实机验收确认。
- **BT 磁力任务的实际下载**：创建与状态流转已验证（`BatchTest` 进入
  `running`），但没有公网 tracker/peer，未验证真正下到数据。
- **上传（做种）速度展示**：`progress.uploadSpeed` 字段已读取但界面未展示，
  M1 不需要。
- **移动端/触屏**：只验证到 720px 不溢出，未做触屏可用性验收。

## 给 T6（打包）的说明

`wenxi/fnos/scripts/build.sh` 里应执行：

```bash
(cd "$REPO_ROOT/webui" && npm ci && npm run build)
cp -r "$REPO_ROOT/webui/dist" "$REPO_ROOT/native/gopeed/cmd/wenxi-server/web"
```

注意 `cmd/wenxi-server/main.go` 里是 `//go:embed web`，所以拷过去的内容
必须**直接**是 `web/index.html`、`web/assets/*`（即 `dist/` 的内容，
不是 `dist/` 这层目录本身）。

`npm ci` 需要 `package-lock.json`（本仓库已提交）。若构建机 `~/.npm-cache`
不可写，记得 `export NPM_CONFIG_CACHE=<可写目录>`。
