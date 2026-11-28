/**
 * 设置视图。
 *
 * 字段受限于内核真实暴露的结构（pkg/base DownloaderStoreConfig）：
 *  - downloadDir           → 顶层 downloadDir
 *  - maxRunning            → 顶层 maxRunning（同时运行任务数）
 *  - 限速                  → **顶层没有**，http/ed2k 的限速在任务级 OptsExtra；
 *                            bt 是进程级 corebt.SetAsterLinkLimit，REST 未暴露。
 *                            这里如实说明，不做假的「全局限速」输入框。
 *  - BT 监听端口           → protocolConfig.bt.listenPort
 *  - HTTP 连接数           → protocolConfig.http.connections
 *
 * PUT /api/v1/config 是整体替换，所以保存时必须基于完整对象改字段。
 */

import { putConfig } from '../lib/api'
import type { BtProtocolConfig, DownloaderStoreConfig, HttpProtocolConfig } from '../lib/api'
import { el, setText } from '../lib/dom'
import { refreshConfig, runOp } from '../lib/store'
import type { AppState } from '../lib/store'
import { createAboutCard } from './about'
import type { View } from './tasks'

/** 取 bt 协议配置；后端可能是 undefined（协议未注册），给一份安全默认。 */
function readBt(config: DownloaderStoreConfig | null): BtProtocolConfig {
  const raw = config?.protocolConfig?.bt
  if (raw !== undefined && raw !== null && typeof raw === 'object') {
    const v = raw as Partial<BtProtocolConfig>
    return {
      listenPort: typeof v.listenPort === 'number' ? v.listenPort : 0,
      trackers: Array.isArray(v.trackers) ? v.trackers : [],
      seedKeep: v.seedKeep === true,
      seedRatio: typeof v.seedRatio === 'number' ? v.seedRatio : 1,
      seedTime: typeof v.seedTime === 'number' ? v.seedTime : 7200,
    }
  }
  return { listenPort: 0, trackers: [], seedKeep: false, seedRatio: 1, seedTime: 7200 }
}

function readHttp(config: DownloaderStoreConfig | null): HttpProtocolConfig {
  const raw = config?.protocolConfig?.http
  if (raw !== undefined && raw !== null && typeof raw === 'object') {
    const v = raw as Partial<HttpProtocolConfig>
    return {
      userAgent: typeof v.userAgent === 'string' ? v.userAgent : '',
      connections: typeof v.connections === 'number' ? v.connections : 16,
      useServerCtime: v.useServerCtime === true,
    }
  }
  return { userAgent: '', connections: 16, useServerCtime: false }
}

interface NumberField {
  field: HTMLElement
  input: HTMLInputElement
  hint: HTMLElement
}

function numberField(opts: {
  id: string
  label: string
  hint: string
  placeholder: string
  min?: number
  max?: number
  suffix?: string
}): NumberField {
  const input = el('input', {
    class: 'input',
    type: 'number',
    id: opts.id,
    placeholder: opts.placeholder,
    spellcheck: 'false',
    ...(opts.min !== undefined ? { min: String(opts.min) } : {}),
    ...(opts.max !== undefined ? { max: String(opts.max) } : {}),
  })
  const hint = el('div', { class: 'field__hint' }, [opts.hint])
  const row = opts.suffix !== undefined
    ? el('div', { class: 'field__row' }, [input, el('span', { class: 'field__suffix' }, [opts.suffix])])
    : input
  const field = el('div', { class: 'field' }, [
    el('label', { class: 'field__label', for: opts.id }, [opts.label]),
    row,
    hint,
  ])
  return { field, input, hint }
}

function textField(opts: { id: string; label: string; hint: string; placeholder: string }): { field: HTMLElement; input: HTMLInputElement } {
  const input = el('input', {
    class: 'input',
    type: 'text',
    id: opts.id,
    placeholder: opts.placeholder,
    spellcheck: 'false',
    autocomplete: 'off',
  })
  const field = el('div', { class: 'field' }, [
    el('label', { class: 'field__label', for: opts.id }, [opts.label]),
    input,
    el('div', { class: 'field__hint' }, [opts.hint]),
  ])
  return { field, input }
}

export function createSettingsView(): View {
  // ---- 下载目录 ----
  const dir = textField({
    id: 'set-dir',
    label: '下载目录',
    placeholder: '/vol1/1000/downloads',
    hint: '新任务默认保存到这里。必须是服务进程可写的绝对路径；留空等同于未配置，下载会落到服务的工作目录。',
  })

  // ---- 并发数 ----
  const maxRunning = numberField({
    id: 'set-max-running',
    label: '同时下载的任务数',
    placeholder: '5',
    min: 1,
    max: 50,
    suffix: '个',
    hint: '超过这个数量的新任务会进入「排队中」，某个任务结束/暂停后自动开始下一个。内核默认 5。',
  })

  // ---- HTTP 连接数 ----
  const connections = numberField({
    id: 'set-connections',
    label: 'HTTP 单任务并发连接数',
    placeholder: '16',
    min: 1,
    max: 64,
    suffix: '条',
    hint: 'HTTP 协议配置项 connections，仅影响新建的 HTTP 任务。分段下载在多连接下更快，但部分站点会限流。',
  })

  // ---- BT 监听端口 ----
  const btPort = numberField({
    id: 'set-bt-port',
    label: 'BT 监听端口',
    placeholder: '0',
    min: 0,
    max: 65535,
    hint: '0 表示由系统随机分配。手动指定后需在防火墙/路由器放行 UDP+TCP 才能提高连通率；改动在下一个 BT 任务启动时生效。',
  })

  // ---- BT 做种（顺带暴露，都是真实字段）----
  const seedKeepInput = el('input', { type: 'checkbox', id: 'set-seed-keep' })
  const seedKeepField = el('div', { class: 'field' }, [
    el('label', { class: 'field__label', for: 'set-seed-keep' }, [
      el('span', { style: 'display:inline-flex;align-items:center;gap:8px' }, [seedKeepInput, '下载完成后持续做种']),
    ]),
    el('div', { class: 'field__hint' }, [
      '对应 bt.seedKeep。关闭时仍在 seedTime/seedRatio 达标后停止做种；开启后只有手动暂停才停。',
    ]),
  ])

  const seedTime = numberField({
    id: 'set-seed-time',
    label: '做种时长',
    placeholder: '7200',
    min: 0,
    suffix: '秒',
    hint: 'bt.seedTime，默认 7200 秒（2 小时）。',
  })

  const seedRatio = numberField({
    id: 'set-seed-ratio',
    label: '做种分享率',
    placeholder: '1.0',
    min: 0,
    hint: 'bt.seedRatio，上传量/下载量达到该比值后停止做种，默认 1.0。',
  })

  // ---- 限速说明（不可编辑，如实告知）----
  const speedNote = el('div', { class: 'readonly-note' }, [
    el('strong', {}, ['限速在本版本里是「任务级」而不是「全局」的。']),
    el('br', {}),
    'HTTP / ED2K 的限速字段在任务选项里（OptsExtra.speedLimit），所以入口在「新建下载」页的每个任务上；',
    'BT 的限速是内核进程级开关（corebt.SetAsterLinkLimit），Gopeed REST 没有对应配置项，改了也不会持久化。',
    el('br', {}),
    '内核配置里没有全局限速字段，所以这里不提供假的全局限速输入框——需要的话请到「新建下载」逐任务设置。',
  ])

  // ---- 协议配置原样展示（高级只读）----
  const rawConfig = el('pre', {
    style:
      'margin:0;font-family:var(--mono);font-size:11.5px;line-height:1.6;max-height:240px;overflow:auto;' +
      'background:var(--surface-alt);border:1px solid var(--border);border-radius:6px;padding:10px;white-space:pre-wrap;word-break:break-all',
  })

  const saveBtn = el('button', { class: 'btn btn--primary', type: 'submit' }, ['保存设置'])
  const resetBtn = el('button', { class: 'btn', type: 'button' }, ['放弃修改'])
  const actionHint = el('span', { class: 'settings-actions__hint' }, [''])
  const notice = el('div', { class: 'notice', hidden: true })
  const noticeText = el('span', { class: 'notice__text' })
  notice.append(noticeText)

  const form = el('form', { class: 'panel' }, [
    el('div', { class: 'card' }, [
      el('h2', { class: 'card__title' }, ['下载设置']),
      el('p', { class: 'card__desc' }, [
        '配置保存在内核的 Bolt 库里，随服务重启保留。保存后对新任务生效，已在运行的任务不受影响。',
      ]),
      dir.field,
      el('div', { class: 'settings-grid' }, [maxRunning.field, connections.field, btPort.field]),
      el('div', { class: 'settings-grid' }, [seedTime.field, seedRatio.field]),
      seedKeepField,
      notice,
      el('div', { class: 'settings-actions' }, [actionHint, resetBtn, saveBtn]),
    ]),
    el('div', { class: 'card' }, [
      el('h2', { class: 'card__title' }, ['关于限速']),
      speedNote,
    ]),
    el('div', { class: 'card' }, [
      el('h2', { class: 'card__title' }, ['内核完整配置（只读）']),
      el('p', { class: 'card__desc' }, [
        '下面是把 GET /api/v1/config 的原样结果，便于核对上面几个输入框之外的字段。',
      ]),
      rawConfig,
    ]),
    // 「关于」只读卡片：AGPL-3.0 §13 的源码入口。不参与上面的表单提交与轮询。
    createAboutCard(),
  ])

  /** 当前编辑基线：保存时基于它做浅合并，避免把未展示字段写成零值。 */
  let baseline: DownloaderStoreConfig | null = null
  /** 用户是否动过表单——轮询回来时不要覆盖正在输入的值。 */
  let dirty = false

  function markDirty(): void {
    if (dirty) return
    dirty = true
    setText(actionHint, '有未保存的修改')
    // 上一轮的结果提示已经过期，用户开始新一轮编辑时清掉。
    notice.hidden = true
  }

  for (const input of [dir.input, maxRunning.input, connections.input, btPort.input, seedTime.input, seedRatio.input]) {
    input.addEventListener('input', markDirty)
  }
  seedKeepInput.addEventListener('change', markDirty)

  function fillFrom(config: DownloaderStoreConfig | null): void {
    baseline = config
    const bt = readBt(config)
    const http = readHttp(config)
    dir.input.value = config?.downloadDir ?? ''
    maxRunning.input.value = config !== null ? String(config.maxRunning) : ''
    connections.input.value = String(http.connections)
    btPort.input.value = String(bt.listenPort)
    seedKeepInput.checked = bt.seedKeep
    seedTime.input.value = String(bt.seedTime)
    seedRatio.input.value = String(bt.seedRatio)
    rawConfig.textContent = config === null ? '（读取中…）' : JSON.stringify(config, null, 2)
    dirty = false
    setText(actionHint, '')
    // 注意：这里**不能**隐藏 notice。保存成功后会 refreshConfig 触发 update →
    // fillFrom，若在此清掉提示，「设置已保存」会在同一帧消失（实机复现过）。
    // 提示的隐藏交给 markDirty（用户重新编辑时）与 resetBtn。
  }

  function showNotice(kind: 'ok' | 'error', message: string): void {
    notice.hidden = false
    notice.className = `notice notice--${kind}`
    setText(noticeText, message)
  }

  resetBtn.addEventListener('click', () => {
    fillFrom(baseline)
    showNotice('ok', '已放弃未保存的修改。')
  })

  let saving = false

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (saving) return
    void save()
  })

  async function save(): Promise<void> {
    if (baseline === null) {
      showNotice('error', '还没有读到后端配置，无法保存。请等连接恢复后重试。')
      return
    }

    // 逐项校验，任何一项不合法都整体不提交——避免「一半保存成功」。
    const dirValue = dir.input.value.trim()
    if (dirValue !== '' && !dirValue.startsWith('/')) {
      showNotice('error', '下载目录必须是绝对路径（以 / 开头）。')
      return
    }

    const maxRunningValue = parseInteger(maxRunning.input.value, 1, 50)
    if (maxRunningValue === null) {
      showNotice('error', '同时下载的任务数需为 1–50 的整数。')
      return
    }
    const connValue = parseInteger(connections.input.value, 1, 64)
    if (connValue === null) {
      showNotice('error', 'HTTP 并发连接数需为 1–64 的整数。')
      return
    }
    const portValue = parseInteger(btPort.input.value, 0, 65535)
    if (portValue === null) {
      showNotice('error', 'BT 监听端口需为 0–65535 的整数（0 = 随机分配）。')
      return
    }
    const seedTimeValue = parseInteger(seedTime.input.value, 0, 86400 * 30)
    if (seedTimeValue === null) {
      showNotice('error', '做种时长需为 0–2592000 的整数秒。')
      return
    }
    const ratioRaw = seedRatio.input.value.trim()
    const ratioValue = ratioRaw === '' ? 1 : Number(ratioRaw)
    if (!Number.isFinite(ratioValue) || ratioValue < 0) {
      showNotice('error', '做种分享率需为不小于 0 的数字。')
      return
    }

    // 整体替换语义：以 baseline 为底，只改本次暴露的字段。
    const bt = readBt(baseline)
    const http = readHttp(baseline)
    const next: DownloaderStoreConfig = {
      ...baseline,
      downloadDir: dirValue,
      maxRunning: maxRunningValue,
      protocolConfig: {
        ...baseline.protocolConfig,
        http: { ...http, connections: connValue },
        bt: { ...bt, listenPort: portValue, seedKeep: seedKeepInput.checked, seedTime: seedTimeValue, seedRatio: ratioValue },
      },
    }

    saving = true
    saveBtn.disabled = true
    saveBtn.textContent = '保存中…'
    const result = await runOp(() => putConfig(next))
    saving = false
    saveBtn.disabled = false
    saveBtn.textContent = '保存设置'

    if (!result.ok) {
      showNotice('error', `保存失败：${result.error.message}`)
      return
    }

    // 回读：后端 PutConfig 直接替换指针，回读能确认真的落库了。
    await refreshConfig()
    showNotice('ok', '设置已保存。')
    dirty = false
    setText(actionHint, '')
  }

  function parseInteger(raw: string, min: number, max: number): number | null {
    const trimmed = raw.trim()
    if (trimmed === '') return null
    const n = Number(trimmed)
    if (!Number.isInteger(n) || n < min || n > max) return null
    return n
  }

  function update(state: AppState): void {
    // 用户正在编辑时不要用轮询结果覆盖输入框——那会让打字打到一半被重置。
    if (dirty) {
      // 但只读区可以照常刷新，便于对照。
      rawConfig.textContent = state.config === null ? '（读取中…）' : JSON.stringify(state.config, null, 2)
      return
    }
    if (state.config !== null) {
      fillFrom(state.config)
    } else if (baseline === null) {
      rawConfig.textContent = state.loaded ? '（后端未返回配置）' : '（读取中…）'
    }
  }

  return { root: form, update }
}
