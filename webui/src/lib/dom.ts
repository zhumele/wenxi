/**
 * 极简的 DOM 构造工具。
 *
 * 不引框架，也不需要虚拟 DOM：M1 只有两个页面 + 一个设置面板，2 秒轮询时
 * 直接按 diff 更新文本节点比整树重建更省。这里只提供建元素与写文本两件事，
 * 保持产物小。
 */

type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>

/** 创建元素。on* 开头的键当事件监听，其余当 attribute。 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  children: (Node | string | null | undefined)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue
    if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value as EventListener)
      continue
    }
    if (key === 'class') {
      node.className = String(value)
      continue
    }
    if (key === 'text') {
      node.textContent = String(value)
      continue
    }
    if (value === true) {
      node.setAttribute(key, '')
      continue
    }
    node.setAttribute(key, String(value))
  }
  for (const child of children) {
    if (child === null || child === undefined) continue
    node.append(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

/** 只在内容真的变了时才写，避免轮询时无谓触发重排。 */
export function setText(target: Element, text: string): void {
  if (target.textContent !== text) target.textContent = text
}

/** 设置宽度百分比（进度条）。 */
export function setWidth(target: HTMLElement, percent: number): void {
  const clamped = Math.max(0, Math.min(100, percent))
  const value = `${clamped}%`
  if (target.style.width !== value) target.style.width = value
}

/** 切换 class，返回是否发生了变化。 */
export function toggleClass(target: Element, name: string, on: boolean): void {
  if (target.classList.contains(name) === on) return
  target.classList.toggle(name, on)
}
