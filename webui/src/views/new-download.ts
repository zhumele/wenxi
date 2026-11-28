/**
 * 新建下载视图。
 *
 * 支持多行批量：一行一个链接，后端没有批量接口的「多协议混合」能力
 * （POST /api/v1/tasks/batch 的 base.CreateTaskBatchItem 每个 req 可以不同，
 * 但它的 opts 是共享的，且错误处理是「一个失败全批失败」），所以这里按行
 * 逐个 POST /api/v1/tasks。好处是能逐条报告成功/失败，坏处是 N 次请求——
 * M1 的批量规模是「粘贴十几条链接」，可以接受。
 *
 * 目录选择：Gopeed REST **没有** 目录浏览接口（只有 /fs/tasks/{id}/... 读已下
 * 载文件）。所以这里用「文本输入 + 配置里的 downloadDir + 浏览器本地记住的
 * 历史目录」三合一，不做假的文件选择器。
 */

import { createTask, detectProtocol } from '../lib/api'
import type { CreateTaskOptions, TaskProtocol } from '../lib/api'
import { el, setText } from '../lib/dom'
import { refresh, runOp } from '../lib/store'
import type { AppState } from '../lib/store'
import type { View } from './tasks'

/** 本地记住的历史目录上限。 */
const MAX_DIR_HISTORY = 6
const DIR_HISTORY_KEY = 'asterlink.webui.dirHistory'

interface ParsedLine {
  index: number
  raw: string
  url: string
  protocol: TaskProtocol | null
  /** 行内解析出的备注（磁力链的 dn 参数），没有则为空。 */
  note: string
}

const PROTOCOL_LABEL: Record<TaskProtocol, string> = {
  http: 'HTTP',
  bt: 'BT',
  ed2k: 'ED2K',
}

function loadDirHistory(): string[] {
  try {
    const raw = window.localStorage.getItem(DIR_HISTORY_KEY)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, MAX_DIR_HISTORY)
  } catch {
    // localStorage 在隐私模式/配额满时会抛，静默降级为无历史。
    return []
  }
}

function saveDirHistory(dirs: string[]): void {
  try {
    window.localStorage.setItem(DIR_HISTORY_KEY, JSON.stringify(dirs.slice(0, MAX_DIR_HISTORY)))
  } catch {
    /* 存不下就算了，不影响功能 */
  }
}

function rememberDir(dir: string): void {
  const trimmed = dir.trim()
  if (trimmed === '') return
  const next = [trimmed, ...loadDirHistory().filter((d) => d !== trimmed)].slice(0, MAX_DIR_HISTORY)
  saveDirHistory(next)
}

/** 磁力链接里取 dn（显示名），仅用于预览时给人看。 */
function magnetDisplayName(url: string): string {
  const idx = url.indexOf('?')
  if (idx < 0) return ''
  try {
    const params = new URLSearchParams(url.slice(idx + 1))
    return params.get('dn') ?? ''
  } catch {
    return ''
  }
}

/**
 * 解析输入框：按行切分，去掉空行与常见前缀噪声。
 * 支持一行内粘贴多条（用空白分隔）——用户从别处复制经常是这个形态。
 */
function parseInput(text: string): ParsedLine[] {
  const lines: ParsedLine[] = []
  let index = 0
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    // 行内可能有多条（空格/Tab 分隔），逐个拆出来。
    for (const token of line.split(/\s+/)) {
      const url = token.trim()
      if (url === '') continue
      // 跳过注释行（# 开头但不是磁力链的情况）
      if (url.startsWith('#') || url.startsWith('//')) continue
      index += 1
      const protocol = detectProtocol(url)
      lines.push({
        index,
        raw: url,
        url,
        protocol,
        note: protocol === 'bt' && url.toUpperCase().startsWith('MAGNET:') ? magnetDisplayName(url) : '',
      })
    }
  }
  return lines
}

function displayUrl(url: string): string {
  // 磁力链很长，预览里截断中段，避免一行撑爆布局。
  if (url.length <= 96) return url
  return `${url.slice(0, 60)}…${url.slice(-28)}`
}

export function createNewDownloadView(onCreated: () => void): View {
  const textarea = el('textarea', {
    class: 'textarea',
    rows: '6',
    placeholder:
      '每行一个链接，支持批量粘贴：\n' +
      'https://example.com/file.zip\n' +
      'magnet:?xt=urn:btih:xxxxxxxx&dn=示例合集\n' +
      'https://example.com/another.torrent\n' +
      'ed2k://|file|name.mkv|1234567890|HASH|/',
    spellcheck: 'false',
  })

  const preview = el('div', { class: 'dl-preview', hidden: true })
  const summary = el('div', { class: 'dl-summary', hidden: true })

  const dirInput = el('input', {
    class: 'input',
    type: 'text',
    placeholder: '留空则使用设置里的默认下载目录',
    spellcheck: 'false',
    autocomplete: 'off',
  })

  const dirSuggest = el('div', { class: 'dirsuggest' })

  const speedInput = el('input', {
    class: 'input',
    type: 'number',
    min: '0',
    step: '1',
    placeholder: '不限速',
  })
  const speedUnit = el('select', { class: 'select', style: 'width:auto;flex:0 0 auto' }, [
    el('option', { value: '1048576' }, ['MB/s']),
    el('option', { value: '1024' }, ['KB/s']),
  ])

  const connectionsInput = el('input', {
    class: 'input',
    type: 'number',
    min: '1',
    max: '64',
    step: '1',
    placeholder: '使用设置里的默认值',
  })

  const submitBtn = el('button', { class: 'btn btn--primary', type: 'submit' }, ['开始下载'])
  const clearBtn = el('button', { class: 'btn', type: 'button' }, ['清空'])
  const resultNotice = el('div', { class: 'notice', hidden: true })
  const resultText = el('span', { class: 'notice__text' })
  resultNotice.append(resultText)

  const form = el('form', { class: 'panel' }, [
    el('div', { class: 'card' }, [
      el('h2', { class: 'card__title' }, ['新建下载']),
      el('p', { class: 'card__desc' }, [
        '粘贴 HTTP/HTTPS 直链、磁力链接（magnet:）或 .torrent 地址；支持一次粘贴多行批量创建。',
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'field__label', for: 'dl-links' }, ['下载链接']),
        textarea,
        preview,
        summary,
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'field__label', for: 'dl-dir' }, ['下载目录']),
        dirInput,
        dirSuggest,
        el('div', { class: 'field__hint' }, [
          '留空按「设置 → 下载目录」执行。Gopeed 内核没有提供目录浏览接口，所以这里只能手填绝对路径；',
          '填写的目录必须已存在且服务进程可写，否则任务会立刻失败。',
        ]),
      ]),
      el('div', { class: 'settings-grid' }, [
        el('div', { class: 'field' }, [
          el('label', { class: 'field__label', for: 'dl-speed' }, ['单任务限速（可选）']),
          el('div', { class: 'field__row' }, [speedInput, speedUnit]),
          el('div', { class: 'field__hint' }, ['仅对 HTTP 与 ED2K 任务生效；BT 限速是进程级设置，REST 未暴露。']),
        ]),
        el('div', { class: 'field' }, [
          el('label', { class: 'field__label', for: 'dl-conn' }, ['HTTP 并发连接数（可选）']),
          connectionsInput,
          el('div', { class: 'field__hint' }, ['留空使用协议配置里的 connections（默认 16）。']),
        ]),
      ]),
      resultNotice,
      el('div', { class: 'card__actions' }, [submitBtn, clearBtn]),
    ]),
  ])
  textarea.id = 'dl-links'
  dirInput.id = 'dl-dir'
  speedInput.id = 'dl-speed'
  connectionsInput.id = 'dl-conn'

  // ---------- 预览逻辑 ----------

  function renderPreview(): void {
    const lines = parseInput(textarea.value)
    if (lines.length === 0) {
      preview.hidden = true
      summary.hidden = true
      preview.replaceChildren()
      return
    }

    const bad = lines.filter((l) => l.protocol === null)
    const rows = lines.slice(0, 50).map((line) =>
      el('div', { class: 'dl-preview__row' }, [
        el('span', { class: 'dl-preview__idx' }, [String(line.index)]),
        el('span', { class: 'dl-preview__proto' + (line.protocol === null ? ' dl-preview__proto--bad' : '') }, [
          line.protocol === null ? '未知' : PROTOCOL_LABEL[line.protocol],
        ]),
        el('span', { class: 'dl-preview__text', title: line.url }, [
          line.note !== '' ? `${displayUrl(line.url)}　(${line.note})` : displayUrl(line.url),
        ]),
      ]),
    )
    if (lines.length > 50) {
      rows.push(el('div', { class: 'dl-preview__row' }, [el('span', { class: 'dl-preview__idx' }, ['…']), el('span', { class: 'dl-preview__text' }, [`还有 ${lines.length - 50} 条未展示`])]))
    }
    preview.replaceChildren(...rows)
    preview.hidden = false

    summary.replaceChildren(
      el('span', {}, [`共 ${lines.length} 条链接`]),
      bad.length > 0
        ? el('span', { class: 'dl-summary__bad' }, [`，其中 ${bad.length} 条协议无法识别（会被跳过）`])
        : el('span', {}, ['，全部可识别']),
    )
    summary.hidden = false
  }

  textarea.addEventListener('input', renderPreview)

  // ---------- 目录历史 ----------

  function renderDirSuggest(config: AppState['config']): void {
    const dirs: string[] = []
    const def = config?.downloadDir ?? ''
    if (def !== '') dirs.push(def)
    for (const d of loadDirHistory()) {
      if (!dirs.includes(d)) dirs.push(d)
    }
    if (dirs.length === 0) {
      dirSuggest.hidden = true
      dirSuggest.replaceChildren()
      return
    }
    dirSuggest.replaceChildren(
      ...dirs.slice(0, MAX_DIR_HISTORY + 1).map((d) =>
        el(
          'button',
          {
            class: 'dirsuggest__chip',
            type: 'button',
            title: d,
            onclick: () => {
              dirInput.value = d
            },
          },
          [d === def ? `${d}（默认）` : d],
        ),
      ),
    )
    dirSuggest.hidden = false
  }

  // ---------- 提交 ----------

  function showResult(kind: 'ok' | 'error' | 'warn', message: string): void {
    resultNotice.hidden = false
    resultNotice.className = `notice notice--${kind}`
    setText(resultText, message)
  }

  function hideResult(): void {
    resultNotice.hidden = true
    setText(resultText, '')
  }

  let submitting = false

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (submitting) return
    void submit()
  })

  clearBtn.addEventListener('click', () => {
    textarea.value = ''
    dirInput.value = ''
    speedInput.value = ''
    connectionsInput.value = ''
    renderPreview()
    hideResult()
    textarea.focus()
  })

  async function submit(): Promise<void> {
    const lines = parseInput(textarea.value)
    if (lines.length === 0) {
      showResult('warn', '请先粘贴至少一个下载链接。')
      return
    }
    const usable = lines.filter((l) => l.protocol !== null)
    if (usable.length === 0) {
      showResult('error', '这些链接的协议都无法识别：支持 http:// https:// magnet: ed2k: 与 .torrent 地址。')
      return
    }

    // 限速单位换算：输入值 × 下拉选择器的字节倍数。
    const speedRaw = speedInput.value.trim()
    const speedMultiplier = Number(speedUnit.value)
    let speedLimit: number | undefined
    if (speedRaw !== '') {
      const n = Number(speedRaw)
      if (!Number.isFinite(n) || n < 0) {
        showResult('error', '限速值必须是不小于 0 的数字。')
        return
      }
      speedLimit = n === 0 ? undefined : Math.round(n * speedMultiplier)
    } else {
      // 没有值时也要把单位选择器清掉，避免下次误解。
      speedLimit = undefined
    }

    const connRaw = connectionsInput.value.trim()
    let connections: number | undefined
    if (connRaw !== '') {
      const n = Number(connRaw)
      if (!Number.isInteger(n) || n < 1 || n > 64) {
        showResult('error', '并发连接数需为 1–64 的整数。')
        return
      }
      connections = n
    }

    const dir = dirInput.value.trim()
    const opts: CreateTaskOptions = {}
    if (dir !== '') opts.downloadDir = dir
    if (speedLimit !== undefined) opts.speedLimit = speedLimit
    if (connections !== undefined) opts.connections = connections

    submitting = true
    submitBtn.disabled = true
    submitBtn.textContent = usable.length > 1 ? `正在创建 ${usable.length} 个任务…` : '正在创建…'
    hideResult()

    const created: string[] = []
    const failed: { url: string; msg: string }[] = []
    const skipped = lines.length - usable.length

    for (const line of usable) {
      const result = await runOp(() => createTask(line.url, opts))
      if (result.ok) {
        created.push(line.url)
      } else {
        failed.push({ url: line.url, msg: result.error.message })
      }
    }

    submitting = false
    submitBtn.disabled = false
    submitBtn.textContent = '开始下载'

    if (dir !== '') rememberDir(dir)
    renderDirSuggest(lastConfig)

    if (failed.length === 0) {
      const parts = [`已创建 ${created.length} 个任务`]
      if (skipped > 0) parts.push(`跳过 ${skipped} 条无法识别的链接`)
      showResult('ok', `${parts.join('，')}。进度会在下方任务列表里出现。`)
      textarea.value = ''
      renderPreview()
      // 创建成功后让出焦点与视口，方便直接看列表。
      await refresh()
      onCreated()
    } else if (created.length === 0) {
      const first = failed[0]
      const more = failed.length > 1 ? `（另有 ${failed.length - 1} 条失败）` : ''
      showResult('error', `全部失败：${first?.msg ?? '未知错误'}${more}`)
    } else {
      const first = failed[0]
      showResult(
        'warn',
        `部分成功：${created.length} 个已创建，${failed.length} 个失败。首个失败原因：${first?.msg ?? '未知错误'}`,
      )
      await refresh()
    }
  }

  // 目录建议需要当前配置；由 update 注入，submit 里也要用同一份。
  let lastConfig: AppState['config'] = null

  function update(state: AppState): void {
    lastConfig = state.config
    renderDirSuggest(state.config)
    // 提交中时不需要跟着轮询重绘表单，保持用户输入不被打断。
  }

  return { root: form, update }
}
