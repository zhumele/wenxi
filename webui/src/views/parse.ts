/**
 * 网盘解析下载视图（M2 核心页）。
 *
 * 流程：粘贴分享链接（多行批量、支持行内提取码）→ POST /api/parse/parse 拿文件
 * 列表 → 勾选文件 →「加入下载」：逐文件 POST /api/parse/link 拿直链 + headers，
 * 再 POST /api/v1/tasks 建下载任务（headers 放 req.extra.header，见
 * 08-M2-解析接入方案.md §2.4——网盘直链常校验 Referer/UA）→ 跳任务列表看进度。
 *
 * 批量按行串行解析/取链，和 new-download 同一口径：N 次请求换取逐条的成功/
 * 失败报告，网盘上游也不喜欢并发风暴。
 *
 * 错误态按 ParseApiError.kind 分类展示：需提取码（行内给重试+输入框）、
 * 需登录（引导去账号管理页）、需人工验证（标注出来让用户去网页过验证）、
 * 上游超时/服务不可用等。见 lib/parse-api.ts。
 */

import { createTask } from '../lib/api'
import { el, setText, toggleClass } from '../lib/dom'
import { formatBytes, formatRelativeTime } from '../lib/format'
import {
  PARSE_ERROR_LABEL,
  ParseApiError,
  getDirectLink,
  parseShare,
  toParseError,
} from '../lib/parse-api'
import type { ParseShareFile, ParseShareResult } from '../lib/parse-api'
import { getState, refresh } from '../lib/store'
import type { AppState } from '../lib/store'
import type { View } from './tasks'

/** 行内提取码：「提取码: abcd」「密码 ab12」「pwd:1234」都认。 */
const PASSCODE_RE = /(?:提取码|密码|pwd|passcode|password)[：:\s]*([A-Za-z0-9]{2,8})/i
/** URL 自带 ?pwd=xxxx 时 parser 的 LinkParser 会自己取，这里只用于展示与 /link 重试。 */
const PWD_PARAM_RE = /[?&](?:pwd|passcode|password)=([A-Za-z0-9]{2,8})/i
const URL_RE = /https?:\/\/[^\s，,；;]+/i

/** parser 没回 User-Agent 时的兜底（08 §2.4：UA/Referer 必须带）。 */
const FALLBACK_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

interface ShareLine {
  index: number
  /** 原始行，原样发给 /parse（LinkParser 能从整行文本里找链接）。 */
  raw: string
  displayUrl: string
  passcode: string
}

interface FileRow {
  file: ParseShareFile
  checkbox: HTMLInputElement
  statusCell: HTMLElement
  status: 'idle' | 'linking' | 'creating' | 'done' | 'error'
}

interface ShareBlock {
  line: ShareLine
  root: HTMLElement
  badge: HTMLElement
  metaText: HTMLElement
  errorArea: HTMLElement
  listArea: HTMLElement
  rows: FileRow[]
  result: ParseShareResult | null
  /**
   * 子目录浏览栈（parser2 的 /parse 可选 parentId）：栈底是根，
   * currentParentId 为 null 表示根目录。/link 对子目录文件必须回传所在目录 id。
   */
  parentStack: string[]
  currentParentId: string | null
}

/** 解析输入：一行一个分享，提取 URL 与行内提取码。 */
function parseLines(text: string): { lines: ShareLine[]; skipped: number } {
  const lines: ShareLine[] = []
  let skipped = 0
  let index = 0
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#') || line.startsWith('//')) continue
    const urlMatch = URL_RE.exec(line)
    if (urlMatch === null) {
      skipped += 1
      continue
    }
    index += 1
    const displayUrl = urlMatch[0].replace(/[.,;，。；]+$/, '')
    let passcode = ''
    const pm = PASSCODE_RE.exec(line) ?? PWD_PARAM_RE.exec(displayUrl)
    if (pm !== null && pm[1] !== undefined) passcode = pm[1]
    lines.push({ index, raw: line, displayUrl, passcode })
  }
  return { lines, skipped }
}

function shortUrl(url: string): string {
  return url.length <= 80 ? url : `${url.slice(0, 52)}…${url.slice(-24)}`
}

/** 错误 → 徽标 class。需人工验证用 --warn（新增样式），其余复用任务徽标配色。 */
function errorBadgeClass(kind: ParseApiError['kind']): string {
  if (kind === 'manual') return 'task__badge task__badge--warn'
  if (kind === 'passcode' || kind === 'login' || kind === 'timeout') return 'task__badge task__badge--wait'
  return 'task__badge task__badge--error'
}

/**
 * 直链 headers 兜底：Referer/UA 缺失时补上（网盘直链常校验，见 08 §2.4）。
 * parser 返回的 headers 优先，兜底只补缺的键。
 */
function ensureHeaders(headers: Record<string, string>, linkUrl: string): Record<string, string> {
  const out: Record<string, string> = { ...headers }
  const keys = Object.keys(out).map((k) => k.toLowerCase())
  if (!keys.includes('user-agent')) {
    const configured = getState().config?.protocolConfig.http?.userAgent ?? ''
    out['User-Agent'] = configured !== '' ? configured : FALLBACK_UA
  }
  if (!keys.includes('referer')) {
    try {
      out['Referer'] = `${new URL(linkUrl).origin}/`
    } catch {
      /* 直链 URL 异常时就不补 Referer，交给内核默认行为 */
    }
  }
  return out
}

export function createParseView(onGoTasks: () => void): View {
  // ---------- 输入区 ----------

  const textarea = el('textarea', {
    class: 'textarea',
    rows: '6',
    placeholder:
      '每行一个网盘分享链接，支持批量粘贴；可直接粘贴分享文案整行（自动提取链接与提取码）：\n' +
      'https://www.feijipan.com/xxxx.html\n' +
      '链接: https://pan.baidu.com/s/xxxx 提取码: ab12',
    spellcheck: 'false',
  })

  const parseBtn = el('button', { class: 'btn btn--primary', type: 'button' }, ['解析'])
  const clearBtn = el('button', { class: 'btn', type: 'button' }, ['清空'])
  const inputNotice = el('div', { class: 'notice', hidden: true })
  const inputNoticeText = el('span', { class: 'notice__text' })
  inputNotice.append(inputNoticeText)

  const inputCard = el('div', { class: 'card' }, [
    el('h2', { class: 'card__title' }, ['网盘解析下载']),
    el('p', { class: 'card__desc' }, [
      '粘贴网盘分享链接（支持 17 家常见网盘），解析出文件列表后勾选文件加入下载。' +
        '解析与取直链由本地解析服务完成，直链连同 Referer/UA 一起交给下载内核。',
    ]),
    el('div', { class: 'field' }, [
      el('label', { class: 'field__label', for: 'parse-links' }, ['分享链接']),
      textarea,
    ]),
    inputNotice,
    el('div', { class: 'card__actions' }, [parseBtn, clearBtn]),
  ])
  textarea.id = 'parse-links'

  // ---------- 结果区 ----------

  const sharesWrap = el('div', { class: 'parse-shares' })

  const dirInput = el('input', {
    class: 'input',
    type: 'text',
    placeholder: '留空则使用设置里的默认下载目录',
    spellcheck: 'false',
    autocomplete: 'off',
  })
  dirInput.id = 'parse-dir'

  const addBtn = el('button', { class: 'btn btn--primary', type: 'button' }, ['加入下载'])
  const addNotice = el('div', { class: 'notice', hidden: true })
  const addNoticeText = el('span', { class: 'notice__text' })
  addNotice.append(addNoticeText)
  const jumpBtn = el('button', { class: 'btn', type: 'button', hidden: true }, ['查看任务列表'])
  jumpBtn.addEventListener('click', () => onGoTasks())

  const addBar = el('div', { class: 'card parse-addbar', hidden: true }, [
    el('h2', { class: 'card__title' }, ['加入下载']),
    el('div', { class: 'field' }, [
      el('label', { class: 'field__label', for: 'parse-dir' }, ['下载目录']),
      dirInput,
      el('div', { class: 'field__hint' }, [
        '留空按「设置 → 下载目录」执行；目录必须已存在且服务进程可写。',
      ]),
    ]),
    addNotice,
    el('div', { class: 'card__actions' }, [addBtn, jumpBtn]),
  ])

  const root = el('div', { class: 'panel' }, [inputCard, sharesWrap, addBar])

  // ---------- 解析 ----------

  const blocks: ShareBlock[] = []
  let parsing = false

  function showInputNotice(kind: 'ok' | 'warn' | 'error', message: string): void {
    inputNotice.hidden = false
    inputNotice.className = `notice notice--${kind}`
    setText(inputNoticeText, message)
  }

  function buildBlock(line: ShareLine): ShareBlock {
    const badge = el('span', { class: 'task__badge task__badge--wait' }, ['解析中…'])
    const metaText = el('span', { class: 'parse-share__meta' })
    const errorArea = el('div', { class: 'parse-share__error', hidden: true })
    const listArea = el('div', { class: 'parse-share__list' })

    const head = el('div', { class: 'parse-share__head' }, [
      el('span', { class: 'parse-share__idx' }, [`#${line.index}`]),
      el('span', { class: 'parse-share__url', title: line.raw }, [shortUrl(line.displayUrl)]),
      metaText,
      badge,
    ])
    const rootEl = el('div', { class: 'parse-share card' }, [head, errorArea, listArea])
    return {
      line,
      root: rootEl,
      badge,
      metaText,
      errorArea,
      listArea,
      rows: [],
      result: null,
      parentStack: [],
      currentParentId: null,
    }
  }

  /** 文件表格：目录行不可勾选（/link 只认文件），目录名可点进子目录。 */
  function renderFiles(block: ShareBlock, result: ParseShareResult): void {
    block.result = result
    block.rows = []
    const rows = result.files.map((file) => {
      const checkbox = el('input', { type: 'checkbox', class: 'parse-file__check' })
      checkbox.disabled = file.isDirectory
      const statusCell = el('td', { class: 'parse-file__status' }, ['—'])
      const row: FileRow = { file, checkbox, statusCell, status: 'idle' }
      checkbox.addEventListener('change', () => updateSelectedSummary())
      block.rows.push(row)
      const nameChildren: (Node | string)[] = [file.isDirectory ? '📁 ' : '📄 ', file.name]
      if (file.isDirectory) {
        const enterBtn = el('button', { class: 'btn btn--sm parse-file__enter', type: 'button' }, ['进入'])
        enterBtn.addEventListener('click', () => {
          void browseInto(block, file)
        })
        nameChildren.push(enterBtn)
      }
      return el('tr', { class: 'parse-file' + (file.isDirectory ? ' parse-file--dir' : '') }, [
        el('td', { class: 'parse-file__sel' }, [checkbox]),
        el('td', { class: 'parse-file__name', title: file.name }, nameChildren),
        el('td', { class: 'parse-file__size' }, [file.isDirectory ? '—' : formatBytes(file.size)]),
        el('td', { class: 'parse-file__time' }, [formatRelativeTime(file.modifiedAt)]),
        el('td', {}, [file.isDirectory ? '目录' : '文件']),
        statusCell,
      ])
    })

    const selectAll = el('button', { class: 'btn btn--sm', type: 'button' }, ['全选文件'])
    const unselectAll = el('button', { class: 'btn btn--sm', type: 'button' }, ['取消全选'])
    selectAll.addEventListener('click', () => {
      for (const r of block.rows) {
        if (!r.file.isDirectory) r.checkbox.checked = true
      }
      updateSelectedSummary()
    })
    unselectAll.addEventListener('click', () => {
      for (const r of block.rows) r.checkbox.checked = false
      updateSelectedSummary()
    })

    const toolbarChildren: HTMLElement[] = []
    if (block.parentStack.length > 0) {
      const upBtn = el('button', { class: 'btn btn--sm', type: 'button' }, ['← 返回上级'])
      upBtn.addEventListener('click', () => {
        void browseUp(block)
      })
      toolbarChildren.push(
        upBtn,
        el('span', { class: 'parse-share__depth' }, [`第 ${block.parentStack.length + 1} 层`]),
      )
    }
    toolbarChildren.push(selectAll, unselectAll)

    const table = el('table', { class: 'ftable' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { class: 'parse-file__sel' }, ['选']),
          el('th', {}, ['名称']),
          el('th', { class: 'parse-file__size' }, ['大小']),
          el('th', { class: 'parse-file__time' }, ['修改时间']),
          el('th', {}, ['类型']),
          el('th', { class: 'parse-file__status' }, ['加入状态']),
        ]),
      ]),
      el('tbody', {}, rows),
    ])
    block.listArea.replaceChildren(el('div', { class: 'parse-share__toolbar' }, toolbarChildren), table)

    const title = result.title !== undefined && result.title !== '' ? result.title : '（无标题）'
    setText(block.metaText, `${title} · ${result.platform} · ${result.files.length} 个文件`)
    updateSelectedSummary()
  }

  /** 拉某个目录的列表（parentId 为空=根）。失败时复用 renderError。 */
  async function loadListing(block: ShareBlock, parentId: string | null): Promise<void> {
    block.errorArea.hidden = true
    block.listArea.replaceChildren(el('div', { class: 'empty-group' }, ['加载文件列表…']))
    block.rows = []
    block.result = null
    updateSelectedSummary()
    try {
      const value = await parseShare(block.line.raw, block.line.passcode, parentId ?? undefined)
      block.currentParentId = parentId
      renderFiles(block, value)
    } catch (err) {
      renderError(block, toParseError(err))
    }
    updateSelectedSummary()
  }

  function browseInto(block: ShareBlock, dir: ParseShareFile): void {
    block.parentStack.push(block.currentParentId ?? '')
    void loadListing(block, dir.id)
  }

  function browseUp(block: ShareBlock): void {
    const prev = block.parentStack.pop()
    void loadListing(block, prev === undefined || prev === '' ? null : prev)
  }

  function renderError(block: ShareBlock, err: ParseApiError): void {
    block.errorArea.hidden = false
    toggleClass(block.badge, 'task__badge--wait', false)
    block.badge.className = errorBadgeClass(err.kind)
    setText(block.badge, PARSE_ERROR_LABEL[err.kind])

    const parts: (Node | string)[] = [
      el('div', { class: 'parse-share__errmsg' }, [`${PARSE_ERROR_LABEL[err.kind]}：${err.message}`]),
    ]
    if (err.kind === 'passcode') {
      const passInput = el('input', {
        class: 'input',
        type: 'text',
        placeholder: '输入提取码后重试',
        maxlength: '8',
        style: 'max-width:180px',
      })
      passInput.value = block.line.passcode
      const retryBtn = el('button', { class: 'btn btn--sm btn--primary', type: 'button' }, ['带提取码重试'])
      retryBtn.addEventListener('click', () => {
        void retryBlock(block, passInput.value.trim())
      })
      passInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void retryBlock(block, passInput.value.trim())
      })
      parts.push(el('div', { class: 'field__row', style: 'margin-top:8px' }, [passInput, retryBtn]))
    } else if (err.kind === 'login') {
      parts.push(
        el('div', { class: 'field__hint', style: 'margin-top:6px' }, [
          '该网盘需要登录凭据，请到「账号管理」页添加 Cookie/Token 后重试。',
        ]),
      )
      const goBtn = el('button', { class: 'btn btn--sm', type: 'button' }, ['去账号管理'])
      goBtn.addEventListener('click', () => {
        window.location.hash = '#/accounts'
      })
      parts.push(goBtn)
    } else if (err.kind === 'manual') {
      parts.push(
        el('div', { class: 'field__hint', style: 'margin-top:6px' }, [
          '上游要求人工验证（验证码/风控）。请用浏览器打开该分享链接完成验证后，回到这里重试。',
        ]),
      )
    }
    if (err.kind !== 'passcode') {
      const retryBtn = el('button', { class: 'btn btn--sm', type: 'button' }, ['重试'])
      retryBtn.addEventListener('click', () => {
        void retryBlock(block, block.line.passcode)
      })
      parts.push(retryBtn)
    }
    block.errorArea.replaceChildren(...parts)
  }

  async function retryBlock(block: ShareBlock, passcode: string): Promise<void> {
    block.errorArea.hidden = true
    block.listArea.replaceChildren()
    block.rows = []
    block.result = null
    block.line.passcode = passcode
    block.badge.className = 'task__badge task__badge--wait'
    setText(block.badge, '解析中…')
    updateSelectedSummary()
    // 解析错误在块内就地展示（保留 ParseApiError 的 code/reason/kind），
    // 不走 runOp 的全局错误包装——它会把错误类型抹平，分类信息就丢了。
    try {
      const value = await parseShare(block.line.raw, passcode)
      setText(block.badge, '解析成功')
      block.badge.className = 'task__badge task__badge--done'
      renderFiles(block, value)
    } catch (err) {
      renderError(block, toParseError(err))
    }
    updateSelectedSummary()
  }

  async function submit(): Promise<void> {
    if (parsing) return
    const { lines, skipped } = parseLines(textarea.value)
    if (lines.length === 0) {
      showInputNotice('warn', '请先粘贴至少一个网盘分享链接（每行一个）。')
      return
    }
    parsing = true
    parseBtn.disabled = true
    parseBtn.textContent = `正在解析 ${lines.length} 条…`
    inputNotice.hidden = true
    addNotice.hidden = true
    jumpBtn.hidden = true

    // 重建结果区：旧结果作废（勾选状态无从对应新解析）。
    blocks.length = 0
    const built = lines.map((line) => buildBlock(line))
    blocks.push(...built)
    sharesWrap.replaceChildren(...built.map((b) => b.root))
    addBar.hidden = false
    updateSelectedSummary()

    let okCount = 0
    const errors: string[] = []
    for (const block of built) {
      try {
        const value = await parseShare(block.line.raw, block.line.passcode)
        okCount += 1
        setText(block.badge, '解析成功')
        block.badge.className = 'task__badge task__badge--done'
        renderFiles(block, value)
      } catch (err) {
        renderError(block, toParseError(err))
        const parseErr = toParseError(err)
        errors.push(`#${block.line.index} ${PARSE_ERROR_LABEL[parseErr.kind]}`)
      }
      updateSelectedSummary()
    }

    parsing = false
    parseBtn.disabled = false
    parseBtn.textContent = '解析'

    const parts: string[] = [`解析完成：${okCount}/${lines.length} 条成功`]
    if (skipped > 0) parts.push(`${skipped} 行没找到链接已跳过`)
    if (errors.length > 0) parts.push(`失败：${errors.join('、')}`)
    showInputNotice(okCount > 0 && errors.length === 0 ? 'ok' : errors.length === lines.length ? 'error' : 'warn', parts.join('；'))
  }

  parseBtn.addEventListener('click', () => {
    void submit()
  })
  clearBtn.addEventListener('click', () => {
    textarea.value = ''
    blocks.length = 0
    sharesWrap.replaceChildren()
    addBar.hidden = true
    inputNotice.hidden = true
    textarea.focus()
  })

  // ---------- 加入下载 ----------

  function selectedRows(): { block: ShareBlock; row: FileRow }[] {
    const out: { block: ShareBlock; row: FileRow }[] = []
    for (const block of blocks) {
      for (const row of block.rows) {
        if (row.checkbox.checked && !row.file.isDirectory) out.push({ block, row })
      }
    }
    return out
  }

  function updateSelectedSummary(): void {
    const selected = selectedRows()
    const totalSize = selected.reduce((sum, s) => sum + (Number.isFinite(s.row.file.size) ? s.row.file.size : 0), 0)
    if (selected.length > 0) {
      addBtn.disabled = false
      addBtn.textContent = `加入下载（已选 ${selected.length} 个文件 · ${formatBytes(totalSize)}）`
    } else {
      addBtn.disabled = blocks.length === 0
      addBtn.textContent = '加入下载'
    }
  }

  let adding = false

  addBtn.addEventListener('click', () => {
    if (adding) return
    void submitAdd()
  })

  async function submitAdd(): Promise<void> {
    const selected = selectedRows()
    if (selected.length === 0) {
      addNotice.hidden = false
      addNotice.className = 'notice notice--warn'
      setText(addNoticeText, '请先在文件列表里勾选要下载的文件（目录不能直接下载）。')
      return
    }
    adding = true
    addBtn.disabled = true
    jumpBtn.hidden = true
    addNotice.hidden = true

    const dir = dirInput.value.trim()
    let done = 0
    const failures: string[] = []

    for (const { block, row } of selected) {
      row.status = 'linking'
      setText(row.statusCell, '取直链…')
      addBtn.textContent = `正在处理 ${done + 1}/${selected.length}…`

      // 1) 取直链 + headers（子目录文件必须回传所在目录 id，见 parse-api 注释）
      const parentId = row.file.parentId ?? block.currentParentId ?? undefined
      let link: Awaited<ReturnType<typeof getDirectLink>>
      try {
        link = await getDirectLink(block.line.raw, row.file.id, block.line.passcode, parentId)
      } catch (err) {
        row.status = 'error'
        setText(row.statusCell, `取直链失败：${toParseError(err).message}`)
        failures.push(row.file.name)
        continue
      }

      // 2) 建下载任务：headers 放 req.extra.header（内核支持的真实字段）
      row.status = 'creating'
      setText(row.statusCell, '创建任务…')
      const headers = ensureHeaders(link.headers ?? {}, link.url)
      try {
        await createTask(link.url, dir !== '' ? { headers, downloadDir: dir } : { headers })
        row.status = 'done'
        setText(row.statusCell, '已加入')
        done += 1
      } catch (err) {
        row.status = 'error'
        setText(row.statusCell, `建任务失败：${toParseError(err).message}`)
        failures.push(row.file.name)
      }
    }

    adding = false
    addBtn.disabled = false
    updateSelectedSummary()

    if (failures.length === 0) {
      addNotice.hidden = false
      addNotice.className = 'notice notice--ok'
      setText(addNoticeText, `已创建 ${done} 个下载任务，跳转任务列表查看进度。`)
      await refresh()
      onGoTasks()
      return
    }
    addNotice.hidden = false
    if (done === 0) {
      addNotice.className = 'notice notice--error'
      setText(addNoticeText, `全部失败（${failures.length} 个）：${failures.slice(0, 3).join('、')}。失败行的「加入状态」列有原因。`)
    } else {
      addNotice.className = 'notice notice--warn'
      setText(
        addNoticeText,
        `部分成功：${done} 个已加入，${failures.length} 个失败（${failures.slice(0, 3).join('、')}）。`,
      )
    }
    jumpBtn.hidden = false
    await refresh()
  }

  function update(_state: AppState): void {
    // 解析页不消费任务轮询数据；目录占位符用默认下载目录提示一下。
    const def = getState().config?.downloadDir ?? ''
    if (def !== '' && dirInput.placeholder.includes('设置')) {
      dirInput.placeholder = `留空则使用 ${def}`
    }
  }

  return { root, update }
}
