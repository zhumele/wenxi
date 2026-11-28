/**
 * parser-service（/api/parse/*）客户端。
 *
 * 与 lib/api.ts 的 Gopeed 内核接口分开，因为响应形状不同：
 *  - Gopeed 是 {code, msg, data} 信封；
 *  - parser-service 是 {ok, ...} 平铺 JSON（契约见
 *    wenxi-fnos-plan/11-M2任务板与API契约.md §0），错误是
 *    {ok:false, error:"<code>", message?}。
 *
 * 错误码全景（前端做分类展示，不猜协议语义）：
 *  - parser-service：bad_request / parse_failed / internal / not_found
 *    （M2 起可能新增 need_passcode / need_login / manual_verify）；
 *  - Go 反代层：parser_unavailable(503) / parser_timeout(504) / parser_error(502)。
 * 除精确匹配 code 外，还会按 message 关键词兜底分类（提取码/登录/验证/超时），
 * 因为 parser 各 provider 的用户可见错误目前统一走 parse_failed + message。
 */

/** 解析出的分享文件（字段与 parser 的 _file() 一致）。 */
export interface ParseShareFile {
  id: string
  name: string
  isDirectory: boolean
  size: number
  /** 所在目录 id；根目录行与 PoC 返回里可能缺失。 */
  parentId?: string
  /** 修改时间，provider 不给则缺省。 */
  modifiedAt?: string
}

/** POST /api/parse/parse 的成功响应。 */
export interface ParseShareResult {
  ok: boolean
  /** CloudPlatform.key，例如 'Feijipan'。 */
  platform: string
  shareId: string
  /** 分享标题，PoC 起就有；老版本可能没有。 */
  title?: string
  rootId?: string
  count?: number
  files: ParseShareFile[]
}

/** POST /api/parse/link 的成功响应。 */
export interface ParseLinkResult {
  ok: boolean
  platform?: string
  shareId?: string
  file?: ParseShareFile
  /** 直链，交给内核建任务。 */
  url: string
  /**
   * 直链必须连 headers 一起用（网盘常校验 Referer/UA，见
   * wenxi-fnos-plan/08-M2-解析接入方案.md §2.4），放进 req.extra.header。
   */
  headers: Record<string, string>
  /** 下载 profile，M2 前端暂不消费，原样忽略。 */
  profile?: string
}

/** 账号列表项。接口绝不返回密文本体，只有“有没有凭据”。 */
export interface ParseAccount {
  /** CloudPlatform.key。 */
  platform: string
  label?: string
  hasCredential: boolean
  /**
   * 更新时间。parser2 的实现回 epoch 毫秒数，mock/旧口径是 ISO 串，
   * 两种都收（listAccounts 里统一归一成 ISO 串）。
   */
  updatedAt?: string | number
}

export type CredentialType = 'cookie' | 'token'

export interface PutAccountRequest {
  label?: string
  credential: { type: CredentialType; value: string }
  note?: string
}

/** 导入的逐平台结果。parser2 的字段名以 §0 契约为准，前端兼容几种形状。 */
export interface ImportPlatformResult {
  platform: string
  status: 'imported' | 'skipped' | 'error'
  message?: string
}

/** 错误分类：决定 UI 上的徽标与引导文案。 */
export type ParseErrorKind =
  | 'passcode'
  | 'login'
  | 'manual'
  | 'timeout'
  | 'unavailable'
  | 'server'
  | 'invalid'
  | 'parse'
  | 'unknown'

export const PARSE_ERROR_LABEL: Record<ParseErrorKind, string> = {
  passcode: '需提取码',
  login: '需登录',
  manual: '需人工验证',
  timeout: '上游超时',
  unavailable: '解析服务不可用',
  server: '服务内部错误',
  invalid: '请求无效',
  parse: '解析失败',
  unknown: '未知错误',
}

/**
 * 已知错误码的默认文案。Go 反代错误只带 error 不带 message
 * （{"ok":false,"error":"parser_unavailable"}），此时用这里的文案，
 * 而不是把 JSON 原文糊给用户。口径来自 lead 对齐消息。
 */
const DEFAULT_ERROR_MESSAGE: Record<string, string> = {
  parser_unavailable: '解析服务未运行，请在应用中心启动应用',
  parser_timeout: '解析超时，请重试',
  parser_error: '解析服务异常，请稍后重试',
  need_passcode: '分享需要提取码，请填写后重试',
  need_login: '该网盘需要登录凭据，请到「账号管理」添加后重试',
  manual_verify: '需要人工验证，请用浏览器打开链接完成验证后重试',
  bad_request: '请求无效',
  not_found: '接口不存在',
  internal: '解析服务内部错误',
  parse_failed: '解析失败',
}

/** /api/parse 的错误对象。 */
export class ParseApiError extends Error {
  readonly code: string
  readonly status: number
  readonly kind: ParseErrorKind
  /** parser 在 need_passcode/need_login/manual_verify 三类场景给的结构化原因。 */
  readonly reason?: string

  constructor(message: string, code: string, status: number, reason?: string) {
    super(message)
    this.name = 'ParseApiError'
    this.code = code
    this.status = status
    this.reason = reason
    this.kind = classifyError(reason ?? '', code, message)
  }
}

/**
 * 错误分类：优先 reason（parser2 约定的结构化字段），再看 code，
 * 最后按 message 关键词兜底。
 * 关键词兜底是必要的——parser 的 AppException（如「提取码不对」「登录过期」）
 * 目前统一映射成 parse_failed，语义只在 message 里。
 */
function classifyError(reason: string, code: string, message: string): ParseErrorKind {
  // 1) 结构化 reason（parser 仅在三类场景给出）
  if (reason !== '') {
    if (reason.includes('passcode')) return 'passcode'
    if (reason.includes('login')) return 'login'
    if (reason.includes('manual')) return 'manual'
  }
  // 2) code 匹配（Go 反代层 + 历史/未来错误码）
  const c = code.toLowerCase()
  if (c === 'need_passcode' || c.includes('passcode') || c.includes('extract')) return 'passcode'
  if (c === 'need_login' || c.includes('login') || c.includes('auth')) return 'login'
  if (c === 'manual_verify' || c.includes('manual') || c.includes('captcha')) return 'manual'
  if (c.includes('timeout')) return 'timeout'
  if (c === 'parser_unavailable') return 'unavailable'
  if (c === 'parser_error' || c === 'internal') return 'server'
  if (c === 'bad_request' || c === 'not_found') return 'invalid'

  // 3) message 关键词兜底
  const m = message
  if (/提取码|密码|passcode/i.test(m)) return 'passcode'
  if (/登录|凭据|credential|cookie|token/i.test(m)) return 'login'
  if (/人工|验证码|风控|拦截|验证未通过|访问验证/.test(m)) return 'manual'
  if (/超时|timeout/i.test(m)) return 'timeout'
  if (c === 'parse_failed') return 'parse'
  return 'unknown'
}

/** 把任意异常收敛成 ParseApiError，保留已有的 code/reason/kind 不丢。 */
export function toParseError(err: unknown): ParseApiError {
  if (err instanceof ParseApiError) return err
  const message = err instanceof Error ? err.message : String(err)
  return new ParseApiError(message, 'client_error', 0)
}

/** 接口基址：与页面同源相对路径（反代前缀下安全），和 lib/api.ts 同一口径。 */
const PARSE_BASE = './api/parse'

/** /parse 可达 45s（Go 侧 ResponseHeaderTimeout 口径），给足余量。 */
const PARSE_TIMEOUT_MS = 60_000
const LINK_TIMEOUT_MS = 45_000
const DEFAULT_TIMEOUT_MS = 15_000

interface ParseFetchOptions {
  method: string
  body?: unknown
  /** 原始文本请求体（导入用），与 body 二选一。 */
  rawBody?: string
  timeoutMs?: number
  /** 返回原始 Response（导出下载用）。 */
  raw?: boolean
}

async function parseFetch(path: string, opts: ParseFetchOptions): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  let res: Response
  try {
    const init: RequestInit = {
      method: opts.method,
      signal: controller.signal,
    }
    if (opts.rawBody !== undefined) {
      init.headers = { 'Content-Type': 'application/json' }
      init.body = opts.rawBody
    } else if (opts.body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' }
      init.body = JSON.stringify(opts.body)
    }
    res = await fetch(`${PARSE_BASE}${path}`, init)
  } catch (err) {
    clearTimeout(timer)
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ParseApiError('请求超时：解析服务长时间没有响应', 'parser_timeout', 0)
    }
    throw new ParseApiError('无法连接解析服务，请确认文析助手服务已启动', 'parser_unavailable', 0)
  } finally {
    clearTimeout(timer)
  }
  if (opts.raw === true) return res
  return res
}

/**
 * 解析 JSON 响应并统一抛错。
 * 容错点：HTTP 非 2xx 但 body 是 {ok:false,...} 时以 body 的 code/message 为准
 * （Go 反代对 parser 的 4xx/5xx 是原样透传的）。
 */
async function parseJson<T>(res: Response): Promise<T> {
  const text = await res.text()
  let body: unknown = null
  if (text !== '') {
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
  }
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null

  if (!res.ok || record?.['ok'] === false) {
    const code = typeof record?.['error'] === 'string' && record['error'] !== ''
      ? record['error']
      : `http_${res.status}`
    const explicit = typeof record?.['message'] === 'string' && record['message'] !== ''
      ? record['message']
      : typeof record?.['msg'] === 'string' && record['msg'] !== ''
        ? record['msg']
        : ''
    const msg = explicit !== ''
      ? explicit
      : DEFAULT_ERROR_MESSAGE[code] ?? (record === null && text.trim() !== '' ? text.trim() : `HTTP ${res.status}`)
    const reason = typeof record?.['reason'] === 'string' ? record['reason'] : undefined
    throw new ParseApiError(msg, code, res.status, reason)
  }
  if (record === null) {
    throw new ParseApiError('解析服务返回了非 JSON 响应', 'internal', res.status)
  }
  return body as T
}

async function parseJsonCall<T>(path: string, opts: ParseFetchOptions): Promise<T> {
  return parseJson<T>(await parseFetch(path, opts))
}

// ---------- 解析 ----------

/**
 * POST /api/parse/parse —— url 可以是整行分享文本，parser 的 LinkParser 会找链接。
 * parentId 可选：传文件夹 id 就列该子目录（parser2 的 /parse 扩展），
 * 不传列根目录（响应里回显 rootId）。
 */
export function parseShare(url: string, passcode?: string, parentId?: string): Promise<ParseShareResult> {
  const body: Record<string, unknown> = { url }
  if (passcode !== undefined && passcode !== '') body['passcode'] = passcode
  if (parentId !== undefined && parentId !== '') body['parentId'] = parentId
  return parseJsonCall<ParseShareResult>('/parse', {
    method: 'POST',
    body,
    timeoutMs: PARSE_TIMEOUT_MS,
  })
}

/**
 * POST /api/parse/link —— 拿直链 + headers（必须一起交给下载器）。
 * parentId 可选：子目录里的文件必须回传所在目录 id，否则成员校验会判
 * 「不在此分享中」（parser2 约定）；根目录文件可以不传。
 */
export function getDirectLink(url: string, fileId: string, passcode?: string, parentId?: string): Promise<ParseLinkResult> {
  const body: Record<string, unknown> = { url, fileId }
  if (passcode !== undefined && passcode !== '') body['passcode'] = passcode
  if (parentId !== undefined && parentId !== '') body['parentId'] = parentId
  return parseJsonCall<ParseLinkResult>('/link', {
    method: 'POST',
    body,
    timeoutMs: LINK_TIMEOUT_MS,
  })
}

// ---------- 账号 ----------

/** GET /api/parse/accounts */
export function listAccounts(): Promise<ParseAccount[]> {
  return parseJsonCall<{ ok: boolean; accounts?: ParseAccount[] }>('/accounts', { method: 'GET' }).then(
    (body) =>
      (body.accounts ?? []).map((a) => {
        // updatedAt 统一归一成 ISO 串：parser2 回 epoch 毫秒数，格式化层只认 ISO。
        let updatedAt = a.updatedAt
        if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0) {
          updatedAt = new Date(updatedAt).toISOString()
        }
        return updatedAt === undefined ? a : { ...a, updatedAt }
      }),
  )
}

/** PUT /api/parse/accounts/{platform} —— upsert。 */
export function putAccount(platform: string, req: PutAccountRequest): Promise<unknown> {
  return parseJsonCall(`/accounts/${encodeURIComponent(platform)}`, { method: 'PUT', body: req })
}

/** DELETE /api/parse/accounts/{platform}?label= —— label 为空时不带参数。 */
export function deleteAccount(platform: string, label?: string): Promise<unknown> {
  const query = label !== undefined && label !== '' ? `?label=${encodeURIComponent(label)}` : ''
  return parseJsonCall(`/accounts/${encodeURIComponent(platform)}${query}`, { method: 'DELETE' })
}

/**
 * GET /api/parse/accounts/export?password=
 * 返回文件本体，前端负责落盘；文件名带日期（项目硬约束）。
 * parser2 约定：服务端带 Content-Disposition: attachment;
 * filename="wenxi-accounts-YYYYmmdd-HHMMSS.json"（明文与加密信封都是 JSON 文本，
 * Content-Type 都是 application/json）——优先用服务端文件名，兜底本地拼日期名。
 * 密码留空 = 明文 JSON。
 */
export async function exportAccounts(password: string): Promise<{ blob: Blob; filename: string }> {
  const query = password !== '' ? `?password=${encodeURIComponent(password)}` : ''
  const res = await parseFetch(`/accounts/export${query}`, { method: 'GET', raw: true, timeoutMs: DEFAULT_TIMEOUT_MS })
  if (!res.ok) {
    // 导出失败时 body 大概率是 {ok:false,...}，走统一抛错路径。
    await parseJson(res)
  }
  const blob = await res.blob()
  const serverName = contentDispositionFilename(res.headers.get('Content-Disposition'))
  if (serverName !== null) return { blob, filename: serverName }
  // 扩展名按 Content-Type：JSON 明文/加密信封用 .json，其余用 .bin。
  const isJson = (res.headers.get('Content-Type') ?? '').includes('json')
  return { blob, filename: `wenxi-accounts-${dateTimeStamp()}.${isJson ? 'json' : 'bin'}` }
}

/** 从 Content-Disposition 提取 filename（兼容 filename= 与 filename*=UTF-8''）。 */
function contentDispositionFilename(header: string | null): string | null {
  if (header === null) return null
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (star !== null && star[1] !== undefined) {
    try {
      return decodeURIComponent(star[1].trim())
    } catch {
      /* 解码失败就继续看普通 filename */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header)
  if (plain !== null && plain[1] !== undefined && plain[1].trim() !== '') return plain[1].trim()
  return null
}

/** 导出文件名用的时间戳：20261129-1430。 */
function dateTimeStamp(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

/**
 * POST /api/parse/accounts/import
 * 请求体 {password?, data}：data 是导出文件全文（能 parse 成 JSON 就发对象，否则发原文）。
 * 响应逐平台结果做了形状兼容：results 数组或 map 都认。
 */
export async function importAccounts(fileText: string, password: string): Promise<ImportPlatformResult[]> {
  let data: unknown = fileText
  try {
    data = JSON.parse(fileText)
  } catch {
    /* 不是 JSON 就当原文（加密导出）传 */
  }
  const body: Record<string, unknown> = { data }
  if (password !== '') body['password'] = password
  const res = await parseJsonCall<Record<string, unknown>>('/accounts/import', {
    method: 'POST',
    body,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  })
  return normalizeImportResults(res)
}

/** 把 parser2 可能的几种返回形状收敛成 ImportPlatformResult[]。 */
function normalizeImportResults(body: Record<string, unknown>): ImportPlatformResult[] {
  const raw = body['results'] ?? body['accounts'] ?? body['imported']
  if (Array.isArray(raw)) {
    const out: ImportPlatformResult[] = []
    for (const item of raw) {
      if (typeof item !== 'object' || item === null) continue
      const r = item as Record<string, unknown>
      const platform = String(r['platform'] ?? r['name'] ?? '')
      if (platform === '') continue
      const okFlag = r['ok'] === true || r['status'] === 'imported' || r['imported'] === true
      const skipped = r['status'] === 'skipped' || r['skipped'] === true
      const status: ImportPlatformResult['status'] = okFlag ? 'imported' : skipped ? 'skipped' : 'error'
      const message = typeof r['message'] === 'string' ? r['message'] : typeof r['error'] === 'string' ? r['error'] : undefined
      out.push(message === undefined ? { platform, status } : { platform, status, message })
    }
    return out
  }
  if (typeof raw === 'object' && raw !== null) {
    // { platform: "ok"/"error 说明" } 形状。
    return Object.entries(raw).map(([platform, value]) => {
      const message = typeof value === 'string' ? value : undefined
      const status: ImportPlatformResult['status'] =
        value === true || value === 'ok' || value === 'imported' ? 'imported' : value === 'skipped' ? 'skipped' : 'error'
      return message === undefined ? { platform, status } : { platform, status, message }
    })
  }
  // 没有逐平台明细但整体成功：给一条汇总行，别让结果区空白。
  return [{ platform: '（全部）', status: 'imported', message: '导入完成，未返回逐平台明细' }]
}
