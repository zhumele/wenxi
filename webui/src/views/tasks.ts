/**
 * 任务列表视图。
 *
 * 三组：进行中（含 running / wait / ready / pause）、已完成、失败。
 * 暂停的任务留在「进行中」组里、靠徽标区分——它既不是完成也不是失败，
 * 单独开第四组反而让「恢复」这个动作离开用户预期的位置。
 *
 * 更新策略：按 task.id 复用行节点，轮询时只改变化的文本与进度条宽度，
 * 避免每 2 秒整表重建导致的滚动位置丢失与 hover 状态闪烁。
 */

import { deleteTask, continueTask, pauseTask } from '../lib/api'
import type { DownloadTask, TaskProtocol, TaskStatus } from '../lib/api'
import { el, setText, setWidth, toggleClass } from '../lib/dom'
import {
  computeEtaSeconds,
  computePercent,
  formatBytes,
  formatDuration,
  formatPercent,
  formatRelativeTime,
  formatSpeed,
  totalBytesOf,
} from '../lib/format'
import { refresh, runOp } from '../lib/store'
import type { AppState } from '../lib/store'

export interface View {
  root: HTMLElement
  update(state: AppState): void
  destroy?(): void
}

type GroupKey = 'active' | 'done' | 'error'

const GROUP_ORDER: GroupKey[] = ['active', 'done', 'error']

const GROUP_TITLE: Record<GroupKey, string> = {
  active: '进行中',
  done: '已完成',
  error: '失败',
}

const STATUS_LABEL: Record<TaskStatus, string> = {
  ready: '准备中',
  running: '下载中',
  pause: '已暂停',
  wait: '排队中',
  error: '失败',
  done: '已完成',
}

const PROTOCOL_LABEL: Record<TaskProtocol, string> = {
  http: 'HTTP',
  bt: 'BT',
  ed2k: 'ED2K',
}

function groupOf(status: TaskStatus): GroupKey {
  if (status === 'done') return 'done'
  if (status === 'error') return 'error'
  return 'active'
}

/** 组内排序：进行中按「越活跃越靠前」，完成/失败按更新时间倒序。 */
function sortWithinGroup(group: GroupKey, list: DownloadTask[]): DownloadTask[] {
  const rank: Record<TaskStatus, number> = { running: 0, wait: 1, ready: 2, pause: 3, error: 0, done: 0 }
  const copy = [...list]
  copy.sort((a, b) => {
    if (group === 'active') {
      const d = rank[a.status] - rank[b.status]
      if (d !== 0) return d
    }
    const ta = Date.parse(group === 'active' ? a.createdAt : a.updatedAt) || 0
    const tb = Date.parse(group === 'active' ? b.createdAt : b.updatedAt) || 0
    return tb - ta
  })
  return copy
}

interface TaskRow {
  root: HTMLElement
  name: HTMLElement
  protoBadge: HTMLElement
  statusBadge: HTMLElement
  metaSize: HTMLElement
  metaPercent: HTMLElement
  metaSpeed: HTMLElement
  metaEta: HTMLElement
  fill: HTMLElement
  actions: HTMLElement
  btnPause: HTMLButtonElement
  btnResume: HTMLButtonElement
  btnDelete: HTMLButtonElement
  confirmBar: HTMLElement
  /** 是否处于「确认删除」状态。 */
  confirming: boolean
}

function buildRow(task: DownloadTask): TaskRow {
  const name = el('div', { class: 'task__name', title: '' })
  const protoBadge = el('span', { class: 'task__badge task__badge--proto' })
  const statusBadge = el('span', { class: 'task__badge' })

  const metaSize = el('span', { class: 'task__meta-item' })
  const metaPercent = el('span', { class: 'task__meta-item' })
  const metaSpeed = el('span', { class: 'task__meta-item' })
  const metaEta = el('span', { class: 'task__meta-item' })
  const meta = el('div', { class: 'task__meta' }, [metaPercent, metaSize, metaSpeed, metaEta])

  const fill = el('div', { class: 'progress__fill' })
  const progress = el('div', { class: 'progress' }, [fill])

  const btnPause = el('button', { class: 'btn btn--sm', type: 'button' }, ['暂停'])
  const btnResume = el('button', { class: 'btn btn--sm', type: 'button' }, ['恢复'])
  const btnDelete = el('button', { class: 'btn btn--sm btn--danger', type: 'button' }, ['删除'])
  const actions = el('div', { class: 'task__actions' }, [btnPause, btnResume, btnDelete])

  // 删除确认条：force 语义要显式让用户选，默认只删记录不删文件。
  const btnDeleteRecord = el('button', { class: 'btn btn--sm', type: 'button' }, ['仅删记录'])
  const btnDeleteFiles = el('button', { class: 'btn btn--sm btn--danger', type: 'button' }, ['连文件一起删'])
  const btnCancel = el('button', { class: 'btn btn--sm', type: 'button' }, ['取消'])
  const confirmBar = el('div', { class: 'task__confirm', hidden: true }, [
    el('span', { class: 'task__meta-label' }, ['删除该任务？']),
    btnDeleteRecord,
    btnDeleteFiles,
    btnCancel,
  ])

  const root = el('div', { class: 'task', 'data-task-id': task.id }, [
    el('div', { class: 'task__main' }, [
      el('div', { class: 'task__name-row' }, [name, protoBadge, statusBadge]),
      meta,
    ]),
    actions,
    confirmBar,
    progress,
  ])

  const row: TaskRow = {
    root,
    name,
    protoBadge,
    statusBadge,
    metaSize,
    metaPercent,
    metaSpeed,
    metaEta,
    fill,
    actions,
    btnPause,
    btnResume,
    btnDelete,
    confirmBar,
    confirming: false,
  }

  btnPause.addEventListener('click', () => {
    void doPause(task.id, row)
  })
  btnResume.addEventListener('click', () => {
    void doResume(task.id, row)
  })
  btnDelete.addEventListener('click', () => {
    setConfirming(row, true)
  })
  btnCancel.addEventListener('click', () => {
    setConfirming(row, false)
  })
  btnDeleteRecord.addEventListener('click', () => {
    setConfirming(row, false)
    void doDelete(task.id, row, false)
  })
  btnDeleteFiles.addEventListener('click', () => {
    setConfirming(row, false)
    void doDelete(task.id, row, true)
  })

  return row
}

function setConfirming(row: TaskRow, on: boolean): void {
  row.confirming = on
  row.confirmBar.hidden = !on
  row.actions.hidden = on
}

/** 操作期间禁用按钮，防止连点。操作失败时 store 会把错误交给顶栏展示。 */
function setBusy(row: TaskRow, busy: boolean): void {
  row.btnPause.disabled = busy
  row.btnResume.disabled = busy
  row.btnDelete.disabled = busy
}

async function doPause(id: string, row: TaskRow): Promise<void> {
  setBusy(row, true)
  const result = await runOp(() => pauseTask(id))
  setBusy(row, false)
  if (result.ok) await refresh()
}

async function doResume(id: string, row: TaskRow): Promise<void> {
  setBusy(row, true)
  const result = await runOp(() => continueTask(id))
  setBusy(row, false)
  if (result.ok) await refresh()
}

async function doDelete(id: string, row: TaskRow, force: boolean): Promise<void> {
  setBusy(row, true)
  const result = await runOp(() => deleteTask(id, force))
  setBusy(row, false)
  if (result.ok) await refresh()
}

function updateRow(row: TaskRow, task: DownloadTask): void {
  setText(row.name, task.name !== '' ? task.name : '(未命名任务)')
  row.name.setAttribute('title', task.name)

  setText(row.protoBadge, PROTOCOL_LABEL[task.protocol] ?? task.protocol.toUpperCase())
  setText(row.statusBadge, STATUS_LABEL[task.status] ?? task.status)
  // 徽标配色按状态切换（class 名与 style.css 对应）。
  for (const cls of ['running', 'pause', 'wait', 'done', 'error']) {
    toggleClass(row.statusBadge, `task__badge--${cls}`, cls === task.status)
  }

  const total = totalBytesOf(task.meta?.res ?? null)
  const downloaded = task.progress?.downloaded ?? null
  const speed = task.progress?.speed ?? null
  const percent = task.status === 'done' ? 100 : computePercent(total, downloaded)

  setWidth(row.fill, percent ?? 0)
  toggleClass(row.fill, 'progress__fill--done', task.status === 'done')
  toggleClass(row.fill, 'progress__fill--error', task.status === 'error')
  toggleClass(row.fill, 'progress__fill--pause', task.status === 'pause')

  // 百分比
  if (percent === null) {
    setText(row.metaPercent, task.status === 'done' ? '100%' : '—')
  } else {
    setText(row.metaPercent, formatPercent(percent))
  }

  // 大小
  if (total !== null && downloaded !== null) {
    setText(row.metaSize, `${formatBytes(downloaded)} / ${formatBytes(total)}`)
  } else if (downloaded !== null) {
    setText(row.metaSize, formatBytes(downloaded))
  } else {
    setText(row.metaSize, '—')
  }

  // 速度：只有 running 有意义
  if (task.status === 'running') {
    setText(row.metaSpeed, formatSpeed(speed))
    const eta = computeEtaSeconds(total, downloaded, speed)
    setText(row.metaEta, eta === null ? '剩余 —' : eta === 0 ? '即将完成' : `剩余 ${formatDuration(eta)}`)
  } else if (task.status === 'pause') {
    setText(row.metaSpeed, '已暂停')
    setText(row.metaEta, `更新于 ${formatRelativeTime(task.updatedAt)}`)
  } else if (task.status === 'wait') {
    setText(row.metaSpeed, '排队等待')
    setText(row.metaEta, '')
  } else if (task.status === 'ready') {
    setText(row.metaSpeed, '准备中')
    setText(row.metaEta, '')
  } else if (task.status === 'error') {
    setText(row.metaSpeed, '下载失败')
    setText(row.metaEta, `更新于 ${formatRelativeTime(task.updatedAt)}`)
  } else {
    setText(row.metaSpeed, `用时 ${formatDuration(Math.round((task.progress?.used ?? 0) / 1e9))}`)
    setText(row.metaEta, `完成于 ${formatRelativeTime(task.updatedAt)}`)
  }

  // 按钮可见性：pause 显示「恢复」，running/wait 显示「暂停」，其余都不可用。
  const canPause = task.status === 'running' || task.status === 'wait'
  const canResume = task.status === 'pause' || task.status === 'error'
  row.btnPause.hidden = !canPause
  row.btnResume.hidden = !canResume
  row.btnResume.textContent = task.status === 'error' ? '重试' : '恢复'
  if (row.confirming) {
    row.confirmBar.hidden = false
    row.actions.hidden = true
  }
}

export function createTasksView(): View {
  const rows = new Map<string, TaskRow>()
  const groupSections = new Map<GroupKey, { section: HTMLElement; count: HTMLElement; list: HTMLElement; empty: HTMLElement }>()

  const root = el('div', { class: 'panel' })

  for (const key of GROUP_ORDER) {
    const count = el('span', { class: 'group__count' }, ['0'])
    const list = el('div', { class: 'tasklist' })
    const empty = el('div', { class: 'empty-group' }, ['暂无任务'])
    const section = el('section', { class: 'group', 'data-group': key }, [
      el('div', { class: 'group__head' }, [
        el('h2', { class: 'group__title' }, [GROUP_TITLE[key]]),
        count,
        el('div', { class: 'group__rule' }),
      ]),
      list,
      empty,
    ])
    root.append(section)
    groupSections.set(key, { section, count, list, empty })
  }

  const emptyState = el('div', { class: 'empty', hidden: true }, [
    el('div', { class: 'empty__title' }, ['还没有下载任务']),
    el('div', {}, ['切换到「新建下载」粘贴一个 HTTP 链接、磁力链接或种子地址即可开始。']),
  ])
  root.append(emptyState)

  function update(state: AppState): void {
    const tasks = state.tasks
    const seen = new Set<string>()

    // 首次拿到数据前显示骨架式空态会有闪烁，这里只在「确实空」时展示空状态。
    const showEmptyState = state.loaded && tasks.length === 0
    emptyState.hidden = !showEmptyState

    for (const key of GROUP_ORDER) {
      const sec = groupSections.get(key)
      if (!sec) continue
      const list = sortWithinGroup(
        key,
        tasks.filter((t) => groupOf(t.status) === key),
      )
      sec.count.textContent = String(list.length)
      sec.section.hidden = showEmptyState
      sec.empty.hidden = list.length > 0

      // 按新顺序摆放节点：已有节点移动，新节点创建，离开的节点移除。
      let cursor: ChildNode | null = sec.list.firstChild
      for (const task of list) {
        seen.add(task.id)
        let row = rows.get(task.id)
        if (row === undefined) {
          row = buildRow(task)
          rows.set(task.id, row)
        }
        updateRow(row, task)
        if (row.root === cursor) {
          cursor = cursor.nextSibling
        } else {
          sec.list.insertBefore(row.root, cursor)
        }
      }
    }

    // 清掉已被删除的任务节点（后端列表里不再出现）。
    for (const [id, row] of rows) {
      if (seen.has(id)) continue
      row.root.remove()
      rows.delete(id)
    }
  }

  return { root, update }
}
