/**
 * ECharts 画布字号跟随全站字号缩放。
 *
 * DOM 侧用 <html> 根字号（rem）缩放；但 ECharts 的坐标轴 / 图例 / tooltip 字号
 * 是写死在 option 里的 px 数值，不跟着变。这里提供两个东西：
 * - `scaleFonts(option)`：把 option 里所有 `fontSize` 按当前倍率放大/缩小；
 * - `useChartScale()`：订阅倍率变化，让绘制图表的 effect 重新构建 option。
 */
import { useEffect, useState } from 'react'

const KEY = 'tf-font-scale'
const EVENT = 'tf-font-scale-change'
const MIN_FONT = 8

function readScale(): number {
  try {
    const raw = Number(localStorage.getItem(KEY))
    if (Number.isFinite(raw) && raw > 0 && raw <= 3) return raw
  } catch {
    /* ignore */
  }
  return 1
}

let scale = readScale()

export function getChartScale() {
  return scale
}

export function setChartScale(next: number) {
  if (!Number.isFinite(next) || next <= 0) return
  scale = next
  window.dispatchEvent(new CustomEvent(EVENT, { detail: next }))
}

export function useChartScale() {
  const [value, setValue] = useState(scale)
  useEffect(() => {
    const onChange = (e: Event) => setValue((e as CustomEvent<number>).detail ?? readScale())
    window.addEventListener(EVENT, onChange)
    return () => window.removeEventListener(EVENT, onChange)
  }, [])
  return value
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype
}

/** 深度复制 option，并把 fontSize 数值按倍率缩放（不改变任何布局尺寸） */
export function scaleFonts<T>(option: T): T {
  if (scale === 1) return option
  const walk = (node: unknown, key?: string): unknown => {
    if (Array.isArray(node)) return node.map(item => walk(item))
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(node)) out[k] = walk(node[k], k)
      return out
    }
    if (typeof node === 'number' && key === 'fontSize') {
      return Math.max(MIN_FONT, Math.round(node * scale * 100) / 100)
    }
    return node
  }
  return walk(option) as T
}

/**
 * 信息条这类「HTML 字符串塞进图表容器」的场景，字号写在 style 里（px），
 * rem 缩不到。这里把 font / font-size 的 px 值按倍率放大，并给一个上限，
 * 避免 300% 时把固定高度的信息行撑爆。
 */
export function scalePxHtml(html: string, maxScale = 1.6) {
  if (!html) return html
  const s = Math.min(scale, maxScale)
  if (s === 1) return html
  const fix = (n: string) => `${Math.round(Number(n) * s * 10) / 10}px`
  return html
    .replace(/font-size:\s*(\d+(?:\.\d+)?)px/g, (_m, n) => `font-size:${fix(n)}`)
    .replace(/font:\s*(\d+(?:\.\d+)?)px/g, (_m, n) => `font:${fix(n)}`)
}
