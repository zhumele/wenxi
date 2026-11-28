/**
 * 应用入口：顶栏 + hash 路由 + 2 秒轮询调度。
 *
 * 路由用 hash（#/tasks、#/new、#/settings）而不是 history API：
 * 页面会被 //go:embed 进 Go 二进制并由 http.FileServer 从根路径提供，
 * 而飞牛桌面把应用放在 iframe 里——用 history 路由时刷新 #/tasks 这种
 * 路径会向后端请求 /tasks，返回 404。hash 永远不发给服务端，天然安全。
 */

import './style.css'
import { ApiError, getInfo, getApiBase } from './lib/api'
import type { ServerInfo } from './lib/api'
import { el, setText } from './lib/dom'
import {
  clearError,
  getState,
  isPollingSuspended,
  refreshConfig,
  resumePolling,
  startPolling,
  stopPolling,
  subscribe,
  suspendPolling,
} from './lib/store'
import type { AppState } from './lib/store'
import { createNewDownloadView } from './views/new-download'
import { createAccountsView } from './views/accounts'
import { createParseView } from './views/parse'
import { createSettingsView } from './views/settings'
import { createTasksView } from './views/tasks'
import type { View } from './views/tasks'

type Route = 'tasks' | 'parse' | 'new' | 'accounts' | 'settings'

const ROUTES: { key: Route; label: string; hash: string }[] = [
  { key: 'tasks', label: '任务列表', hash: '#/tasks' },
  { key: 'parse', label: '网盘解析', hash: '#/parse' },
  { key: 'new', label: '新建下载', hash: '#/new' },
  { key: 'accounts', label: '账号管理', hash: '#/accounts' },
  { key: 'settings', label: '设置', hash: '#/settings' },
]

const DEFAULT_ROUTE: Route = 'tasks'

function parseRoute(hash: string): Route {
  const cleaned = hash.replace(/^#\/?/, '').replace(/\/+$/, '')
  const found = ROUTES.find((r) => r.key === cleaned)
  return found?.key ?? DEFAULT_ROUTE
}

function render(): void {
  const app = document.getElementById('app')
  if (app === null) {
    // index.html 结构被改坏时的兜底，至少让人看到原因而不是白屏。
    document.body.textContent = '页面初始化失败：找不到 #app 挂载点。'
    return
  }

  // ---- 顶栏 ----
  const navButtons = new Map<Route, HTMLButtonElement>()
  for (const route of ROUTES) {
    const btn = el(
      'button',
      {
        class: 'navbtn',
        type: 'button',
        onclick: () => {
          // 用 hash 跳转，浏览器会自己写 history；监听 hashchange 统一切视图。
          window.location.hash = route.hash
        },
      },
      [route.label],
    )
    navButtons.set(route.key, btn)
  }

  const statusDot = el('span', { class: 'task__badge', style: 'font-size:11px' }, ['连接中'])
  const statusText = el('span', {}, [''])
  const statusWrap = el('div', { class: 'topbar__status' }, [statusDot, statusText])

  const topbar = el('header', { class: 'topbar' }, [
    el('div', { class: 'topbar__brand' }, [
      '文析助手',
      el('span', { class: 'topbar__brand-sub' }, ['AsterLink']),
    ]),
    el('nav', { class: 'topbar__nav' }, [...navButtons.values()]),
    el('div', { class: 'topbar__spacer' }),
    statusWrap,
  ])

  // ---- 错误条 ----
  const errorNotice = el('div', { class: 'notice notice--error', hidden: true })
  const errorText = el('span', { class: 'notice__text' })
  const errorClose = el('button', { class: 'notice__close', type: 'button', title: '关闭' }, ['×'])
  errorNotice.append(errorText, errorClose)
  errorClose.addEventListener('click', () => {
    clearError()
  })

  // ---- 视图容器 ----
  const content = el('main', { class: 'content' })
  const errorHost = el('div', { class: 'panel' }, [errorNotice])

  app.replaceChildren(el('div', { class: 'shell' }, [topbar, content]))

  const tasksView = createTasksView()
  const newView = createNewDownloadView(() => {
    // 创建成功后跳到任务列表，用户能立刻看到新任务在跑。
    window.location.hash = '#/tasks'
  })
  const parseView = createParseView(() => {
    // 「加入下载」成功后跳任务列表看进度，和新建下载同口径。
    window.location.hash = '#/tasks'
  })
  const accountsView = createAccountsView()
  const settingsView = createSettingsView()

  const views: Record<Route, View> = {
    tasks: tasksView,
    parse: parseView,
    new: newView,
    accounts: accountsView,
    settings: settingsView,
  }

  let current: Route = parseRoute(window.location.hash)
  let serverInfo: ServerInfo | null = null

  function mount(route: Route): void {
    const view = views[route]
    const parts: HTMLElement[] = [errorHost]
    parts.push(view.root)
    content.replaceChildren(...parts)
    // 顶栏按钮态
    for (const [key, btn] of navButtons) {
      if (key === route) {
        btn.setAttribute('aria-current', 'page')
      } else {
        btn.removeAttribute('aria-current')
      }
    }
    // 立刻用当前状态渲染一次，避免切换页面时出现空白帧。
    view.update(getState())
    if (route === 'settings') {
      // 设置页进来时拉一次最新配置，避免沿用轮询期间可能过期的副本。
      void refreshConfig()
    }
  }

  function setStatus(state: AppState): void {
    if (state.error !== null) {
      const err = state.error
      if (err.isUnauthorized) {
        setText(statusDot, '需要鉴权')
        statusDot.className = 'task__badge task__badge--error'
        setText(statusText, '后端启用了 ApiToken，浏览器无法自动附带')
      } else {
        setText(statusDot, '连接异常')
        statusDot.className = 'task__badge task__badge--error'
        setText(statusText, state.lastUpdatedAt === null ? '尚未连接' : '重试中')
      }
      errorNotice.hidden = false
      setText(errorText, describeError(err))
      return
    }

    errorNotice.hidden = true
    if (!state.loaded) {
      setText(statusDot, '连接中')
      statusDot.className = 'task__badge task__badge--wait'
      setText(statusText, '')
      return
    }
    const running = state.tasks.filter((t) => t.status === 'running').length
    const active = state.tasks.filter((t) => t.status === 'running' || t.status === 'wait').length
    setText(statusDot, '已连接')
    statusDot.className = 'task__badge task__badge--done'
    const parts: string[] = []
    if (active > 0) parts.push(`${running} 个下载中`)
    if (state.pendingOps > 0) parts.push('处理中…')
    if (isPollingSuspended()) parts.push('已暂停刷新')
    if (serverInfo !== null) parts.push(`内核 ${serverInfo.version}`)
    setText(statusText, parts.join(' · '))
  }

  subscribe((state) => {
    setStatus(state)
    // 只在当前视图上重绘
    views[current].update(state)
  })

  // ---- hash 路由 ----
  window.addEventListener('hashchange', () => {
    const next = parseRoute(window.location.hash)
    if (next === current) return
    current = next
    mount(next)
  })

  // 首次进入没有 hash 时补一个，保证地址栏可复制、刷新后仍是同一页。
  if (window.location.hash === '' || window.location.hash === '#') {
    // 用 replaceState 不产生额外的历史记录。
    window.history.replaceState(null, '', `#/${DEFAULT_ROUTE}`)
  }
  current = parseRoute(window.location.hash)

  // ---- 页面可见性：切到后台时停轮询，回来补一次 ----
  const VISIBILITY_REASON = 'hidden'
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      suspendPolling(VISIBILITY_REASON)
    } else {
      resumePolling(VISIBILITY_REASON)
    }
  })

  mount(current)
  startPolling()

  // 内核版本只在首屏取一次，用于顶栏展示；失败不影响主流程。
  void getInfo()
    .then((info) => {
      serverInfo = info
      setStatus(getState())
    })
    .catch(() => {
      /* 版本取不到就不显示，不算错误 */
    })

  // 页面卸载时停掉定时器，避免 iframe 被销毁后仍在打请求。
  window.addEventListener('pagehide', () => {
    stopPolling()
  })
}

function describeError(err: ApiError): string {
  if (err.isUnauthorized) {
    return (
      '后端启用了 API Token（ASTERLINK_API_TOKEN），但浏览器导航无法附加 X-Api-Token 请求头，' +
      '所以连页面数据都取不到。M1 请让服务以空 Token 启动；鉴权方案见 wenxi-fnos-plan/05-鉴权与安全.md。'
    )
  }
  if (err.status === 0) {
    return `${err.message}。接口地址：${getApiBase()}`
  }
  return `${err.message}（code=${err.code}, HTTP ${err.status}）`
}

render()
