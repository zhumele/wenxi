/**
 * Gopeed REST 客户端的类型与调用层。
 *
 * 所有类型都对照 wenxi/native/gopeed/pkg/rest/api.go、pkg/rest/model/*.go、
 * pkg/base/model.go、pkg/download/model.go、pkg/download/downloader.go 的实际
 * Go 结构写，字段名与可空性与 json tag 一致——不是猜的。
 *
 * 关键事实（与方案文档 §5 不一致的地方，详见 webui/README.md）：
 *  - 暂停/恢复不是 PATCH /api/v1/tasks/{id}，而是
 *    PUT /api/v1/tasks/{id}/pause 与 PUT /api/v1/tasks/{id}/continue。
 *  - 业务错误也返回 HTTP 200，靠 Result.code 区分（CodeOk = 0）。
 */

/** 任务状态，对应 pkg/base/constants.go 的 base.Status。 */
export type TaskStatus = 'ready' | 'running' | 'pause' | 'wait' | 'error' | 'done'

/** 下载协议，对应各 FetcherManager.Name()。 */
export type TaskProtocol = 'http' | 'bt' | 'ed2k'

export interface FileInfo {
  name: string
  path: string
  size: number
  ctime: string | null
  req: unknown
}

export interface Resource {
  /** 非空表示这是一个目录型资源（BT 多文件）。 */
  name: string
  size: number
  range: boolean
  files: FileInfo[]
  hash: string
}

export interface RequestProxy {
  mode: 'follow' | 'none' | 'custom'
  scheme: string
  host: string
  usr: string
  pwd: string
}

export interface DownloadRequest {
  url: string
  extra: unknown
  labels: Record<string, string> | null
  proxy: RequestProxy | null
  skipVerifyCert: boolean
}

export interface DownloadOptions {
  name: string
  path: string
  selectFiles: number[] | null
  extra: unknown
}

export interface FetcherMeta {
  req: DownloadRequest | null
  res: Resource | null
  opts: DownloadOptions | null
}

/** 进度，对应 pkg/download/downloader.go 的 Progress。 */
export interface TaskProgress {
  /** 已用下载时长（纳秒）。 */
  used: number
  /** 字节/秒。暂停或完成时为 0。 */
  speed: number
  downloaded: number
  /** 字节/秒。 */
  uploadSpeed: number
  uploaded: number
}

/**
 * 任务，对应 pkg/download/model.go 的 Task。
 * name 由 Task.MarshalJSON 额外注入，是内核算好的展示名。
 */
export interface DownloadTask {
  id: string
  protocol: TaskProtocol
  meta: FetcherMeta | null
  status: TaskStatus
  uploading: boolean
  progress: TaskProgress | null
  createdAt: string
  updatedAt: string
  name: string
}

export interface DownloaderProxyConfig {
  enable: boolean
  system: boolean
  scheme: string
  host: string
  usr: string
  pwd: string
}

/** BT 协议配置，对应 internal/protocol/bt/config.go。 */
export interface BtProtocolConfig {
  listenPort: number
  trackers: string[]
  seedKeep: boolean
  seedRatio: number
  seedTime: number
}

/** HTTP 协议配置，对应 internal/protocol/http/config.go。 */
export interface HttpProtocolConfig {
  userAgent: string
  connections: number
  useServerCtime: boolean
}

/**
 * 内核持久化配置，对应 pkg/base/model.go 的 DownloaderStoreConfig。
 * protocolConfig 里 http/bt/ed2k 各一份，ed2k 目前是空结构体。
 */
export interface DownloaderStoreConfig {
  downloadDir: string
  /** 同时运行的任务数上限。 */
  maxRunning: number
  protocolConfig: {
    http?: HttpProtocolConfig
    bt?: BtProtocolConfig
    ed2k?: Record<string, unknown>
    [k: string]: unknown
  }
  /** 自由 map，内核不解释内容，原样存取——本前端用它存 UI 侧默认值。 */
  extra: Record<string, unknown> | null
  proxy: DownloaderProxyConfig | null
}

/** 后端统一响应包，对应 pkg/rest/model/result.go。 */
interface ApiEnvelope<T> {
  code: number
  msg: string
  data: T
}

const CODE_OK = 0
/** 后端 auth 中间件在 401 时返回的错误码。 */
const CODE_UNAUTHORIZED = 1001

export class ApiError extends Error {
  readonly code: number
  readonly status: number
  constructor(message: string, code: number, status: number) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }

  /** 401 / 1001：后端启用了 ApiToken，浏览器拿不到自定义头的场景。 */
  get isUnauthorized(): boolean {
    return this.status === 401 || this.code === CODE_UNAUTHORIZED
  }
}

/**
 * 接口基址。
 *
 * 飞牛桌面用 iframe 加载本页，页面与 /api 同源（都由 wenxi-server 提供），
 * 所以用当前文档所在目录拼相对路径即可，写死绝对路径会在反代前缀下失效。
 * 导出成可写变量，是为了让构建期/调试期能覆盖。
 */
let apiBase = './api/v1'

export function setApiBase(base: string): void {
  apiBase = base.replace(/\/+$/, '')
}

export function getApiBase(): string {
  return apiBase
}

const REQUEST_TIMEOUT_MS = 10_000

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(`${apiBase}${path}`, {
      method,
      // 不要带 credentials：M1 无鉴权，带上反而会触发 CORS 凭证检查。
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (err) {
    clearTimeout(timer)
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError('请求超时：后端 10 秒内没有响应', -1, 0)
    }
    throw new ApiError('无法连接后端服务，请确认文析助手服务已启动', -1, 0)
  } finally {
    clearTimeout(timer)
  }

  // 鉴权失败与 panic 走的是 WriteStatusJson / writeError，body 可能不是 JSON。
  const text = await res.text()
  let envelope: ApiEnvelope<T> | null = null
  if (text !== '') {
    try {
      envelope = JSON.parse(text) as ApiEnvelope<T>
    } catch {
      envelope = null
    }
  }

  if (!res.ok) {
    const msg = envelope?.msg !== undefined && envelope.msg !== ''
      ? envelope.msg
      : text.trim() !== '' ? text.trim() : `HTTP ${res.status}`
    throw new ApiError(msg, envelope?.code ?? -1, res.status)
  }
  if (envelope === null) {
    throw new ApiError('后端返回了非 JSON 响应', -1, res.status)
  }
  if (envelope.code !== CODE_OK) {
    throw new ApiError(envelope.msg !== '' ? envelope.msg : `接口错误码 ${envelope.code}`, envelope.code, res.status)
  }
  return envelope.data
}

/** GET /api/v1/info —— 用来做连通性探测与版本展示。 */
export interface ServerInfo {
  version: string
  runtime: string
  os: string
  arch: string
  inDocker: boolean
}

export function getInfo(): Promise<ServerInfo> {
  return request<ServerInfo>('GET', '/info')
}

/**
 * GET /api/v1/tasks
 *
 * 后端支持 ?status= 与 ?notStatus= 过滤（可重复），但分组要在前端做，
 * 所以这里一次取全部。注意 finished 任务也在同一个数组里。
 */
export function listTasks(): Promise<DownloadTask[]> {
  return request<DownloadTask[]>('GET', '/tasks').then((tasks) => tasks ?? [])
}

export interface CreateTaskOptions {
  /** 目标目录；留空则后端用配置里的 downloadDir。 */
  downloadDir?: string
  /** 单任务限速，字节/秒；0 或留空表示不限速。 */
  speedLimit?: number
  /** HTTP 并发连接数（仅 http 协议生效）。 */
  connections?: number
  /**
   * 自定义请求头（网盘直链常校验 Referer/UA）。
   * 必须走 req.extra.header（pkg/protocol/http/model.go 的 RequestExtra，
   * json tag 就是 header）——base.Request 没有 Headers 字段，直接传 headers
   * 会被静默忽略（见 wenxi-fnos-plan/08-M2-解析接入方案.md §2.4）。
   */
  headers?: Record<string, string>
}

/**
 * POST /api/v1/tasks
 *
 * 请求体是 pkg/rest/model.CreateTask：{rid, req, opt}。
 * 这里一律走 req 直链方式（rid 需要先 POST /resolve 拿缓存 id，多一次往返）。
 *
 * opt.extra 的实际结构按协议不同：
 *  - http：pkg/protocol/http OptsExtra {connections, speedLimit, retryLimit, autoTorrent, ...}
 *  - ed2k：internal/protocol/ed2k Options {speedLimit}
 *  - bt：无 extra 字段，限速是进程级 corebt.SetAsterLinkLimit，REST 未暴露
 */
export function createTask(url: string, opts: CreateTaskOptions = {}): Promise<string> {
  const protocol = detectProtocol(url)
  const opt: DownloadOptions = {
    name: '',
    path: opts.downloadDir ?? '',
    selectFiles: null,
    extra: buildOptsExtra(protocol, opts),
  }
  return request<string>('POST', '/tasks', {
    rid: '',
    // req.extra 走 {header} 形状（见 CreateTaskOptions.headers 注释）。
    req: {
      url,
      extra:
        opts.headers !== undefined && Object.keys(opts.headers).length > 0
          ? { header: opts.headers }
          : null,
      labels: null,
      proxy: null,
      skipVerifyCert: false,
    },
    opt,
  })
}

function buildOptsExtra(protocol: TaskProtocol | null, opts: CreateTaskOptions): unknown {
  const extra: Record<string, unknown> = {}
  if (opts.speedLimit !== undefined && opts.speedLimit > 0) {
    // http 与 ed2k 的 OptsExtra 都有 speedLimit 字段。
    extra['speedLimit'] = opts.speedLimit
  }
  if (protocol === 'bt') {
    // bt 的 OptsExtra 只有 trackers，没有 speedLimit；带上会被忽略，
    // 但保留空对象比 undefined 更稳（内核 ParseOptsExtra 对 nil 是安全的）。
    return Object.keys(extra).length > 0 ? { trackers: null } : null
  }
  if (protocol === 'http' && opts.connections !== undefined && opts.connections > 0) {
    extra['connections'] = opts.connections
  }
  return Object.keys(extra).length > 0 ? extra : null
}

/**
 * 按后端 FetcherManager.Filters() 的实际匹配规则判断协议：
 * http/https 前缀 → http；magnet: 前缀 → bt；以 .torrent 结尾 → bt；
 * ed2k: 前缀 → ed2k。判断不出来的交给后端报 ErrUnSupportedProtocol。
 */
export function detectProtocol(url: string): TaskProtocol | null {
  const u = url.trim().toUpperCase()
  if (u.startsWith('HTTP:') || u.startsWith('HTTPS:')) return 'http'
  if (u.startsWith('MAGNET:')) return 'bt'
  if (u.endsWith('.TORRENT')) return 'bt'
  if (u.startsWith('ED2K:')) return 'ed2k'
  return null
}

/** PUT /api/v1/tasks/{id}/pause —— 注意不是 PATCH。 */
export function pauseTask(id: string): Promise<null> {
  return request<null>('PUT', `/tasks/${encodeURIComponent(id)}/pause`)
}

/** PUT /api/v1/tasks/{id}/continue —— 注意不是 PATCH。 */
export function continueTask(id: string): Promise<null> {
  return request<null>('PUT', `/tasks/${encodeURIComponent(id)}/continue`)
}

/**
 * DELETE /api/v1/tasks/{id}?force=...
 * force=false（默认）只删任务记录，保留已下载文件。
 * force=true 连文件一起删。
 */
export function deleteTask(id: string, force: boolean): Promise<null> {
  return request<null>('DELETE', `/tasks/${encodeURIComponent(id)}?force=${force ? 'true' : 'false'}`)
}

/** GET /api/v1/config */
export function getConfig(): Promise<DownloaderStoreConfig> {
  return request<DownloaderStoreConfig>('GET', '/config')
}

/**
 * PUT /api/v1/config
 *
 * 后端 PutConfig 是整体替换（d.cfg.DownloaderStoreConfig = v），不是合并。
 * 所以调用方必须先 GET 出完整对象再改字段，否则 maxRunning / protocolConfig
 * 会被写成零值。
 */
export function putConfig(cfg: DownloaderStoreConfig): Promise<null> {
  return request<null>('PUT', '/config', cfg)
}
