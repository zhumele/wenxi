/**
 * 网盘账号管理视图（M2）。
 *
 * 四件事：列表、添加、删除、导出/导入。
 *  - 列表：平台/标签/有无凭据/更新时间。接口绝不返回密文本体（契约 §0），
 *    所以 UI 只展示「有凭据」徽标，没有查看入口——这是设计而非缺失。
 *  - 添加：选平台（17 家常见网盘 + 其他自定义）、粘贴 Cookie 或 Token、
 *    可填标签备注（同一平台多账号靠标签区分，删除也带 label）。
 *  - 导出：GET /api/parse/accounts/export?password=（密码可空），浏览器落盘，
 *    文件名带日期（项目硬约束）。
 *  - 导入：上传导出文件 → POST /api/parse/accounts/import → 逐平台结果。
 *
 * 账号数据变更频率低，这里不做 2 秒轮询（那是任务列表的口径）：进页面拉一次、
 * 距上次 30 秒以上时静默补一次、每次操作后拉一次、手动刷新按钮。
 */

import { el, setText } from '../lib/dom'
import { formatRelativeTime } from '../lib/format'
import {
  PARSE_ERROR_LABEL,
  ParseApiError,
  deleteAccount,
  exportAccounts,
  importAccounts,
  listAccounts,
  putAccount,
  toParseError,
} from '../lib/parse-api'
import type { CredentialType, ImportPlatformResult, ParseAccount } from '../lib/parse-api'
import type { AppState } from '../lib/store'
import type { View } from './tasks'

/**
 * 平台下拉：与 parser 的 CloudPlatform.key 对齐（17 家网盘），
 * 另给「其他」走自定义 key。GitHub/WebDAV 不走 Cookie/Token 账号体系，不在列。
 */
const PLATFORMS: { key: string; label: string }[] = [
  { key: 'Pan115', label: '115网盘' },
  { key: 'Baidu', label: '百度网盘' },
  { key: 'Quark', label: '夸克网盘' },
  { key: 'Uc', label: 'UC网盘' },
  { key: 'Xunlei', label: '迅雷网盘' },
  { key: 'Pan123', label: '123网盘' },
  { key: 'Guangya', label: '光鸭云盘' },
  { key: 'Aliyun', label: '阿里云盘' },
  { key: 'C139', label: '中国移动云盘' },
  { key: 'Tianyi', label: '天翼云盘' },
  { key: 'ILanzou', label: '蓝奏云优享版' },
  { key: 'Weiyun', label: '腾讯微云' },
  { key: 'Wopan', label: '中国联通云盘' },
  { key: 'Lanzou', label: '蓝奏云' },
  { key: 'Ctfile', label: '城通网盘' },
  { key: 'Feijipan', label: '小飞机网盘' },
  { key: 'PikPak', label: 'PikPak网盘' },
]

const PLATFORM_LABEL = new Map<string, string>(PLATFORMS.map((p) => [p.key, p.label]))

function platformLabel(key: string): string {
  return PLATFORM_LABEL.get(key) ?? key
}

export function createAccountsView(): View {
  // ---------- 账号列表 ----------

  const listNotice = el('div', { class: 'notice', hidden: true })
  const listNoticeText = el('span', { class: 'notice__text' })
  listNotice.append(listNoticeText)
  const listBody = el('tbody', {}, [])
  const refreshBtn = el('button', { class: 'btn btn--sm', type: 'button' }, ['刷新'])

  const listCard = el('div', { class: 'card' }, [
    el('div', { class: 'card__head-row' }, [
      el('h2', { class: 'card__title' }, ['网盘账号']),
      refreshBtn,
    ]),
    el('p', { class: 'card__desc' }, [
      '凭据只保存在本机解析服务的数据目录（0600 权限），接口不会返回密文内容。' +
        '解析需要登录的网盘分享时，解析服务会自动使用这里的凭据。',
    ]),
    listNotice,
    el('table', { class: 'ftable' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', {}, ['平台']),
          el('th', {}, ['标签']),
          el('th', {}, ['凭据']),
          el('th', {}, ['更新时间']),
          el('th', { class: 'acc-table__ops' }, ['操作']),
        ]),
      ]),
      listBody,
    ]),
    el('div', { class: 'empty-group', hidden: true, id: 'acc-empty' }, [
      '还没有任何网盘账号。在下方「添加账号」里粘贴 Cookie 或 Token。',
    ]),
  ])
  const emptyRow = listCard.querySelector('#acc-empty') as HTMLElement

  let accountsLoading = false
  /** 行内确认框打开期间挂起自动刷新，避免 30 秒补拉把「确认删除」盖掉。 */
  let confirmOpen = false

  async function reloadAccounts(): Promise<void> {
    if (accountsLoading) return
    accountsLoading = true
    listNotice.hidden = false
    listNotice.className = 'notice notice--warn'
    setText(listNoticeText, '加载中…')
    // 错误就地展示（保留 ParseApiError 分类信息），不走 runOp 的全局包装。
    try {
      const accounts = await listAccounts()
      listNotice.hidden = true
      renderAccounts(accounts)
    } catch (err) {
      listNotice.className = 'notice notice--error'
      setText(listNoticeText, describeError(toParseError(err)))
      renderAccounts([])
    } finally {
      accountsLoading = false
    }
  }

  function renderAccounts(accounts: ParseAccount[]): void {
    emptyRow.hidden = accounts.length > 0
    const rows = accounts.map((account) => {
      // parser2 对没填标签的账号回 label='default'，展示成「（默认）」免得像脏数据。
      const label = account.label ?? ''
      const labelDisplay = label === '' ? '—' : label === 'default' ? '（默认）' : label
      const labelCell = el('td', {}, [labelDisplay])
      const credCell = el('td', {}, [
        account.hasCredential
          ? el('span', { class: 'task__badge task__badge--done' }, ['有凭据'])
          : el('span', { class: 'task__badge task__badge--error' }, ['无凭据']),
      ])
      const opsCell = el('td', { class: 'acc-table__ops' })
      const delBtn = el('button', { class: 'btn btn--sm btn--danger', type: 'button' }, ['删除'])
      delBtn.addEventListener('click', () => {
        // 二次确认：行内展开，避免 window.confirm 在 iframe 里被吞。
        const confirmWrap = el('span', { class: 'task__confirm' }, [
          el('span', {}, [
            `确认删除 ${platformLabel(account.platform)}${labelDisplay !== '—' ? `（${labelDisplay}）` : ''}？`,
          ]),
        ])
        const yesBtn = el('button', { class: 'btn btn--sm btn--danger', type: 'button' }, ['确认删除'])
        const noBtn = el('button', { class: 'btn btn--sm', type: 'button' }, ['取消'])
        confirmWrap.append(yesBtn, noBtn)
        confirmOpen = true
        opsCell.replaceChildren(confirmWrap)
        noBtn.addEventListener('click', () => {
          confirmOpen = false
          opsCell.replaceChildren(delBtn)
        })
        yesBtn.addEventListener('click', () => {
          yesBtn.disabled = true
          void (async () => {
            try {
              await deleteAccount(account.platform, account.label)
              await reloadAccounts()
            } catch (err) {
              listNotice.hidden = false
              listNotice.className = 'notice notice--error'
              setText(listNoticeText, `删除失败：${describeError(toParseError(err))}`)
              opsCell.replaceChildren(delBtn)
            } finally {
              confirmOpen = false
            }
          })()
        })
      })
      opsCell.append(delBtn)

      return el('tr', {}, [
        el('td', {}, [platformLabel(account.platform)]),
        labelCell,
        credCell,
        // updatedAt 已在 listAccounts 归一成 ISO 串，这里兜底再转一次防直传。
        el('td', {}, [
          formatRelativeTime(
            typeof account.updatedAt === 'number'
              ? new Date(account.updatedAt).toISOString()
              : account.updatedAt,
          ),
        ]),
        opsCell,
      ])
    })
    listBody.replaceChildren(...rows)
  }

  refreshBtn.addEventListener('click', () => {
    void reloadAccounts()
  })

  // ---------- 添加账号 ----------

  const platformSelect = el(
    'select',
    { class: 'select', id: 'acc-platform' },
    [
      ...PLATFORMS.map((p) => el('option', { value: p.key }, [p.label])),
      el('option', { value: '__other__' }, ['其他（自定义）']),
    ],
  )
  const otherKeyInput = el('input', {
    class: 'input',
    type: 'text',
    placeholder: '自定义平台 key（与解析服务约定一致）',
    spellcheck: 'false',
    hidden: true,
  })
  platformSelect.addEventListener('change', () => {
    otherKeyInput.hidden = platformSelect.value !== '__other__'
  })

  const labelInput = el('input', {
    class: 'input',
    type: 'text',
    placeholder: '可选，例如「主力号」「小号」——同一平台多账号靠它区分',
    spellcheck: 'false',
    autocomplete: 'off',
  })
  const credTypeSelect = el('select', { class: 'select', id: 'acc-credtype' }, [
    el('option', { value: 'cookie' }, ['Cookie']),
    el('option', { value: 'token' }, ['Token']),
  ])
  const credValueInput = el('textarea', {
    class: 'textarea',
    rows: '4',
    placeholder: '粘贴完整的 Cookie 字符串或 Token。内容只保存在本机，接口不会回显。',
    spellcheck: 'false',
  })
  const noteInput = el('input', {
    class: 'input',
    type: 'text',
    placeholder: '可选备注',
    spellcheck: 'false',
    autocomplete: 'off',
  })
  const addBtn = el('button', { class: 'btn btn--primary', type: 'submit' }, ['保存账号'])
  const addNotice = el('div', { class: 'notice', hidden: true })
  const addNoticeText = el('span', { class: 'notice__text' })
  addNotice.append(addNoticeText)

  const addForm = el('form', { class: 'card' }, [
    el('h2', { class: 'card__title' }, ['添加账号']),
    el('div', { class: 'settings-grid' }, [
      el('div', { class: 'field' }, [
        el('label', { class: 'field__label', for: 'acc-platform' }, ['平台']),
        platformSelect,
        otherKeyInput,
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'field__label', for: 'acc-credtype' }, ['凭据类型']),
        credTypeSelect,
      ]),
    ]),
    el('div', { class: 'field' }, [
      el('label', { class: 'field__label' }, ['标签（可选）']),
      labelInput,
    ]),
    el('div', { class: 'field' }, [
      el('label', { class: 'field__label' }, ['凭据内容']),
      credValueInput,
    ]),
    el('div', { class: 'field' }, [
      el('label', { class: 'field__label' }, ['备注（可选）']),
      noteInput,
    ]),
    addNotice,
    el('div', { class: 'card__actions' }, [addBtn]),
  ])

  addForm.addEventListener('submit', (event) => {
    event.preventDefault()
    void (async () => {
      let platform = platformSelect.value
      if (platform === '__other__') platform = otherKeyInput.value.trim()
      if (platform === '') {
        showAddNotice('warn', '请填写自定义平台 key。')
        return
      }
      const value = credValueInput.value.trim()
      if (value === '') {
        showAddNotice('warn', '请粘贴 Cookie 或 Token 内容。')
        return
      }
      addBtn.disabled = true
      addBtn.textContent = '保存中…'
      const label = labelInput.value.trim()
      const note = noteInput.value.trim()
      const credential = { type: credTypeSelect.value as CredentialType, value }
      const req =
        label !== ''
          ? note !== '' ? { label, credential, note } : { label, credential }
          : note !== '' ? { credential, note } : { credential }
      try {
        await putAccount(platform, req)
        showAddNotice('ok', `已保存 ${platformLabel(platform)} 的账号凭据。`)
        credValueInput.value = ''
        await reloadAccounts()
      } catch (err) {
        showAddNotice('error', `保存失败：${describeError(toParseError(err))}`)
      } finally {
        addBtn.disabled = false
        addBtn.textContent = '保存账号'
      }
    })()
  })

  function showAddNotice(kind: 'ok' | 'warn' | 'error', message: string): void {
    addNotice.hidden = false
    addNotice.className = `notice notice--${kind}`
    setText(addNoticeText, message)
  }

  // ---------- 导出 / 导入 ----------

  const exportPassword = el('input', {
    class: 'input',
    type: 'password',
    placeholder: '可选：留空导出为明文 JSON',
    autocomplete: 'off',
    style: 'max-width:260px',
  })
  const exportBtn = el('button', { class: 'btn btn--primary', type: 'button' }, ['导出账号备份'])
  const ioNotice = el('div', { class: 'notice', hidden: true })
  const ioNoticeText = el('span', { class: 'notice__text' })
  ioNotice.append(ioNoticeText)

  exportBtn.addEventListener('click', () => {
    void (async () => {
      exportBtn.disabled = true
      exportBtn.textContent = '导出中…'
      try {
        // 浏览器落盘：文件名在 parse-api 里优先取服务端 Content-Disposition。
        const { blob, filename } = await exportAccounts(exportPassword.value)
        const url = URL.createObjectURL(blob)
        const a = el('a', { href: url, download: filename })
        document.body.append(a)
        a.click()
        a.remove()
        URL.revokeObjectURL(url)
        showIoNotice(
          'ok',
          `已导出 ${filename}（${blob.size} 字节），请妥善保管${exportPassword.value !== '' ? '，恢复时需要同一个密码' : ''}。`,
        )
      } catch (err) {
        showIoNotice('error', `导出失败：${describeError(toParseError(err))}`)
      } finally {
        exportBtn.disabled = false
        exportBtn.textContent = '导出账号备份'
      }
    })()
  })

  const importFile = el('input', { class: 'input', type: 'file', accept: '.json,.bin,.txt,application/json' })
  const importPassword = el('input', {
    class: 'input',
    type: 'password',
    placeholder: '导出时设了密码则必填',
    autocomplete: 'off',
    style: 'max-width:260px',
  })
  const importBtn = el('button', { class: 'btn btn--primary', type: 'button' }, ['导入'])
  const importResults = el('div', { class: 'import-results', hidden: true })

  importBtn.addEventListener('click', () => {
    void (async () => {
      const file = importFile.files?.[0]
      if (file === undefined) {
        showIoNotice('warn', '请先选择导出的备份文件。')
        return
      }
      importBtn.disabled = true
      importBtn.textContent = '导入中…'
      let text: string
      try {
        text = await file.text()
      } catch {
        importBtn.disabled = false
        importBtn.textContent = '导入'
        showIoNotice('error', '读取文件失败，请重新选择。')
        return
      }
      try {
        const results = await importAccounts(text, importPassword.value)
        showIoNotice('ok', '导入完成，逐平台结果如下。')
        renderImportResults(results)
        await reloadAccounts()
      } catch (err) {
        showIoNotice('error', `导入失败：${describeError(toParseError(err))}`)
        importResults.hidden = true
      } finally {
        importBtn.disabled = false
        importBtn.textContent = '导入'
      }
    })()
  })

  function renderImportResults(results: ImportPlatformResult[]): void {
    const rows = results.map((r) => {
      const badge =
        r.status === 'imported'
          ? el('span', { class: 'task__badge task__badge--done' }, ['已导入'])
          : r.status === 'skipped'
            ? el('span', { class: 'task__badge task__badge--wait' }, ['已跳过'])
            : el('span', { class: 'task__badge task__badge--error' }, ['失败'])
      return el('div', { class: 'import-results__row' }, [
        el('span', { class: 'import-results__platform' }, [platformLabel(r.platform)]),
        badge,
        el('span', { class: 'import-results__msg' }, [r.message ?? '']),
      ])
    })
    importResults.replaceChildren(...rows)
    importResults.hidden = rows.length === 0
  }

  function showIoNotice(kind: 'ok' | 'warn' | 'error', message: string): void {
    ioNotice.hidden = false
    ioNotice.className = `notice notice--${kind}`
    setText(ioNoticeText, message)
  }

  const ioCard = el('div', { class: 'card' }, [
    el('h2', { class: 'card__title' }, ['导出 / 导入']),
    el('p', { class: 'card__desc' }, [
      '导出文件包含全部账号凭据，请妥善保管。设置密码后导出内容加密（以解析服务实现为准）。',
    ]),
    el('div', { class: 'field' }, [
      el('label', { class: 'field__label' }, ['导出密码（可选）']),
      el('div', { class: 'field__row' }, [exportPassword, exportBtn]),
    ]),
    el('div', { class: 'field' }, [
      el('label', { class: 'field__label' }, ['导入备份文件']),
      el('div', { class: 'field__row' }, [importFile, importPassword, importBtn]),
      el('div', { class: 'field__hint' }, [
        '选择之前导出的备份文件；导出时设了密码则输入同一个密码。导入按平台逐个报告结果。',
      ]),
    ]),
    ioNotice,
    importResults,
  ])

  const root = el('div', { class: 'panel' }, [listCard, addForm, ioCard])

  /**
   * 拉取时机：首次挂载、距上次超过 30 秒（覆盖「切走再回来」的重挂载场景，
   * 顺带静默补一次外部变更）、每次操作后、手动刷新。不做 2 秒轮询——那是任务
   * 列表的口径，账号数据低频变更，没必要。
   */
  const RELOAD_FRESHNESS_MS = 30_000
  let lastLoadedAt = 0

  function update(_state: AppState): void {
    // 确认框打开时挂起自动刷新（用户正要确认，不能被盖掉）。
    if (confirmOpen) return
    if (Date.now() - lastLoadedAt < RELOAD_FRESHNESS_MS) return
    lastLoadedAt = Date.now()
    void reloadAccounts()
  }

  return { root, update }
}

function describeError(err: Error): string {
  if (err instanceof ParseApiError) {
    return `${PARSE_ERROR_LABEL[err.kind]}（${err.code}）：${err.message}`
  }
  return err.message
}
