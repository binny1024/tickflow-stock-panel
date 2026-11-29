/**
 * ECharts canvas 内字号跟随全站字号缩放。
 *
 * 原因：DOM 侧用 <html> 根字号（rem）缩放，但 ECharts 的坐标轴 / 图例 / tooltip
 * 字号是写死在 option 里的 px 数值，不会跟着变。这里在 echarts.init 上做一层薄拦截：
 * 1) setOption 时把 option 里所有 `fontSize` 数值乘以当前倍率再交给 ECharts；
 * 2) 记住每张图合并后的原始 option，倍率变化时按新倍率重放（notMerge），立刻重绘。
 *
 * 只改字号，不改布局尺寸，所以图表区域宽高不变，不会触发 resize 抖动。
 */
import * as echarts from 'echarts'

const KEY = 'tf-font-scale'

type AnyOption = Record<string, unknown>

let scale = 1
try {
  const raw = Number(localStorage.getItem(KEY))
  if (Number.isFinite(raw) && raw > 0 && raw <= 3) scale = raw
} catch {
  /* ignore */
}

const instances = new Set<echarts.ECharts>()
const rawOptions = new WeakMap<echarts.ECharts, AnyOption>()
/** 原始 setOption（未经本模块包装），重放时必须用它，避免二次缩放 */
const originalSetOption = new WeakMap<echarts.ECharts, (opt: AnyOption, ...rest: unknown[]) => void>()

/** 最小可读字号，避免 0.85 倍时把 8px 压到 6px */
const MIN_FONT = 8

function isPlainObject(v: unknown): v is AnyOption {
  return !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype
}

function scaleNode(node: unknown, key?: string): unknown {
  if (Array.isArray(node)) return node.map(item => scaleNode(item))
  if (isPlainObject(node)) {
    const out: AnyOption = {}
    for (const k of Object.keys(node)) out[k] = scaleNode(node[k], k)
    return out
  }
  if (typeof node === 'number' && key === 'fontSize') {
    return Math.max(MIN_FONT, Math.round(node * scale * 100) / 100)
  }
  return node
}

function mergeOption(base: AnyOption, next: AnyOption): AnyOption {
  const out: AnyOption = { ...base }
  for (const k of Object.keys(next)) {
    const nv = next[k]
    const bv = out[k]
    if (Array.isArray(nv)) out[k] = nv.slice()
    else if (isPlainObject(nv) && isPlainObject(bv)) out[k] = mergeOption(bv, nv)
    else out[k] = nv
  }
  return out
}

function scaled(option: unknown): unknown {
  if (scale === 1) return option
  return scaleNode(option)
}

const origInit = echarts.init
const echartsMutable = echarts as unknown as { init: typeof echarts.init }
echartsMutable.init = function patchedInit(...args: Parameters<typeof origInit>) {
  const chart = origInit.apply(echarts, args) as echarts.ECharts
  interface Tagged extends echarts.ECharts {
    __tfFontPatched?: boolean
  }
  const tagged = chart as Tagged
  if (!tagged.__tfFontPatched) {
    tagged.__tfFontPatched = true
    instances.add(chart)
    const origSetOption = chart.setOption.bind(chart) as (
      opt: AnyOption,
      ...rest: unknown[]
    ) => void

    originalSetOption.set(chart, origSetOption)
    chart.setOption = ((opt: AnyOption, ...rest: unknown[]) => {
      // 记录「未缩放」的累计 option，供倍率变化时重放
      const prev = rawOptions.get(chart)
      const record = mergeOption(prev ?? {}, opt)
      rawOptions.set(chart, record)
      return origSetOption(scaled(opt) as AnyOption, ...rest)
    }) as typeof chart.setOption
  }
  return chart
}

/** 倍率变化时重放所有存活的图表 */
export function applyChartScale(next: number) {
  if (!Number.isFinite(next) || next <= 0) return
  scale = next
  for (const chart of instances) {
    if (chart.isDisposed()) {
      instances.delete(chart)
      continue
    }
    const raw = rawOptions.get(chart)
    const setOpt = originalSetOption.get(chart)
    if (!raw || !setOpt) continue
    try {
      setOpt(scaled(raw) as AnyOption, true)
    } catch {
      /* 单张图重放失败不影响其它图 */
    }
  }
}
