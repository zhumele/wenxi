/**
 * 应用状态仓库 + 轮询调度。
 *
 * 为什么是轮询而不是 WebSocket：飞牛桌面把应用挂在 iframe 里，页面与外层
 * 之间隔着网关和可能的反代前缀，WebSocket 的升级请求与同源判定都不稳。
 * 2 秒轮询 GET /api/v1/tasks 在这些环境里表现一致，且后端 Progress 本身
 * 按 RefreshInterval（默认 350ms）聚合，2 秒的粒度对进度展示够用。
 */

import { ApiError, getConfig, listTasks } from './api'
import type { DownloaderStoreConfig, DownloadTask } from './api'

/** 轮询间隔。任务要求固定 2 秒。 */
export const POLL_INTERVAL_MS = 2000

export interface AppState {
  tasks: DownloadTask[]
  config: DownloaderStoreConfig | null
  /** 首屏是否已经拿到过一次数据（用于区分「加载中」与「空列表」）。 */
  loaded: boolean
  /** 上一次刷新的错误；成功后清空。 */
  error: ApiError | null
  /** 上一次成功刷新的时间戳（ms）。 */
  lastUpdatedAt: number | null
  /** 正在进行的手动操作数，>0 时界面上的按钮要禁用防重复提交。 */
  pendingOps: number
}

type Listener = (state: AppState) => void

const state: AppState = {
  tasks: [],
  config: null,
  loaded: false,
  error: null,
  lastUpdatedAt: null,
  pendingOps: 0,
}

const listeners = new Set<Listener>()
let timer: number | null = null
let inFlight: Promise<void> | null = null
/** 轮询被暂停的原因计数（页面隐藏、或某个视图要求独占）。 */
let suspendReasons = new Set<string>()

function emit(): void {
  for (const listener of listeners) listener(state)
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener)
  listener(state)
  return () => listeners.delete(listener)
}

export function getState(): Readonly<AppState> {
  return state
}

/**
 * 刷新一次任务列表与配置。
 *
 * 并发保护：轮询与用户操作（新建/暂停/删除后立即刷新）可能撞在一起，
 * 这里复用同一个 in-flight promise，避免同一时刻打两次请求。
 */
export function refresh(): Promise<void> {
  if (inFlight) return inFlight
  inFlight = (async () => {
    try {
      // 配置只在首次与设置保存后需要，任务列表每次都要。
      const [tasks, config] = await Promise.all([
        listTasks(),
        state.config === null ? getConfig() : Promise.resolve(state.config),
      ])
      state.tasks = tasks
      state.config = config
      state.loaded = true
      state.error = null
      state.lastUpdatedAt = Date.now()
    } catch (err) {
      state.error = err instanceof ApiError ? err : new ApiError(String(err), -1, 0)
    } finally {
      inFlight = null
      emit()
    }
  })()
  return inFlight
}

/** 只刷配置（设置页保存后调用）。 */
export async function refreshConfig(): Promise<void> {
  try {
    state.config = await getConfig()
    state.error = null
  } catch (err) {
    state.error = err instanceof ApiError ? err : new ApiError(String(err), -1, 0)
  }
  emit()
}

/** 包一层待执行操作：统一管理 pending 计数与错误上报。 */
export async function runOp<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: ApiError }> {
  state.pendingOps += 1
  emit()
  try {
    const value = await fn()
    return { ok: true, value }
  } catch (err) {
    const error = err instanceof ApiError ? err : new ApiError(String(err), -1, 0)
    state.error = error
    return { ok: false, error }
  } finally {
    state.pendingOps -= 1
    emit()
  }
}

export function clearError(): void {
  if (state.error === null) return
  state.error = null
  emit()
}

function tick(): void {
  if (suspendReasons.size > 0) return
  void refresh()
}

export function startPolling(): void {
  if (timer !== null) return
  void refresh()
  timer = window.setInterval(tick, POLL_INTERVAL_MS)
}

export function stopPolling(): void {
  if (timer === null) return
  window.clearInterval(timer)
  timer = null
}

/**
 * 暂停轮询。页面在后台时没必要每 2 秒打一次后端——飞牛桌面里用户很可能
 * 把窗口切走但 iframe 还活着。恢复时立刻补一次，避免看到过期数据。
 */
export function suspendPolling(reason: string): void {
  suspendReasons.add(reason)
}

export function resumePolling(reason: string): void {
  if (!suspendReasons.delete(reason)) return
  if (suspendReasons.size === 0) void refresh()
}

export function isPollingSuspended(): boolean {
  return suspendReasons.size > 0
}
