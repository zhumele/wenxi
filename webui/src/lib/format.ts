/** 展示层格式化工具。纯函数，无副作用，方便直接在 console 里验证。 */

/** 字节数 → 人类可读，例如 1536 → "1.5 KB"。 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const value = bytes / Math.pow(1024, exp)
  // 小于 10 时留一位小数，其余取整，避免 "1023.4 KB" 这种噪声。
  const digits = value < 10 && exp > 0 ? 1 : 0
  return `${value.toFixed(digits)} ${units[exp]}`
}

/** 字节/秒 → "1.2 MB/s"；0 显示为 "—"（内核在暂停/完成时会把 speed 置 0）。 */
export function formatSpeed(bytesPerSec: number | null | undefined): string {
  if (bytesPerSec === null || bytesPerSec === undefined || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return '—'
  }
  return `${formatBytes(bytesPerSec)}/s`
}

/** 剩余秒数 → "1小时23分" / "5分12秒" / "8秒"。未知返回 "—"。 */
export function formatDuration(totalSeconds: number | null | undefined): string {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds)) return '—'
  if (totalSeconds < 0) return '—'
  if (totalSeconds < 1) return '不到 1 秒'
  const s = Math.floor(totalSeconds)
  const days = Math.floor(s / 86400)
  const hours = Math.floor((s % 86400) / 3600)
  const minutes = Math.floor((s % 3600) / 60)
  const seconds = s % 60
  if (days > 0) return `${days}天${hours}小时`
  if (hours > 0) return `${hours}小时${minutes}分`
  if (minutes > 0) return `${minutes}分${seconds}秒`
  return `${seconds}秒`
}

/** 百分比数值（0–100），保留一位小数但在整数时不显示 ".0"。 */
export function formatPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—'
  const clamped = Math.max(0, Math.min(100, ratio))
  if (clamped === 0 || clamped === 100) return `${clamped.toFixed(0)}%`
  const rounded = clamped.toFixed(1)
  return `${rounded.endsWith('.0') ? rounded.slice(0, -2) : rounded}%`
}

/**
 * 计算任务进度百分比。
 * 总大小取 meta.res.size（后端在 resolve 后写入，且是「已选文件」的大小）；
 * res 为 null 表示任务还没 resolve 出元信息，此时无法计算。
 */
export function computePercent(totalBytes: number | null, downloaded: number | null): number | null {
  if (totalBytes === null || downloaded === null) return null
  if (!Number.isFinite(totalBytes) || !Number.isFinite(downloaded)) return null
  if (totalBytes <= 0) return null
  return (downloaded / totalBytes) * 100
}

/** 剩余时间（秒）。速度未知或已下完时返回 null。 */
export function computeEtaSeconds(
  totalBytes: number | null,
  downloaded: number | null,
  speed: number | null,
): number | null {
  if (totalBytes === null || downloaded === null || speed === null) return null
  if (speed <= 0 || totalBytes <= 0) return null
  const remaining = totalBytes - downloaded
  if (remaining <= 0) return 0
  return remaining / speed
}

/** 相对时间，例如 "3 分钟前"。用于展示任务的更新时间。 */
export function formatRelativeTime(iso: string | null | undefined): string {
  if (iso === null || iso === undefined || iso === '') return '—'
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return '—'
  const diffMs = Date.now() - ts
  if (diffMs < 0) return '刚刚'
  const sec = Math.floor(diffMs / 1000)
  if (sec < 60) return '刚刚'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  const date = new Date(ts)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** 从任务里取「总字节数」，取不到返回 null。 */
export function totalBytesOf(res: { size: number } | null | undefined): number | null {
  if (!res) return null
  return Number.isFinite(res.size) && res.size > 0 ? res.size : null
}
