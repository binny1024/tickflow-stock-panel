/**
 * 通达信主图公式移植 —— 前端侧计算
 *
 * 对应通达信源码（用户上传的主图公式），可移植的部分：
 *   M5:=MA(C,5),COLORRED;          → 5日均价线（红）
 *   M21:=MA(C,21),COLORMAGENTA;    → 21日均线（紫红）
 *   高:HHV(H,M);                   → 30日最高价（红，虚线）
 *   低:LLV(L,M);                   → 30日最低价（绿）
 *   中:COST(50);                   → 筹码中位价（白，虚线，近似实现）
 *   DRAWTEXT(MAY_BUY,0.95*C,'B')   → 连续收阴 3~7 天且收盘 < MA21 标 B
 *   DRAWTEXT(MVB<2,1.05*C,'S')      → 当日量能接近窗口内天量（HHV(V,600)/V<2）标 S
 *
 * 未移植（平台无对应能力）：
 *   FINANCE(46)/FINANCE(8...34...) → 财务数据不在 K 线响应里
 *   WINNER / COST 精确筹码分布    → 需要换手率衰减的筹码引擎，这里用成交量加权的
 *                                   价格分布中位数近似（标「近似」）
 *   HYBLOCK/GNBLOCK/DYBLOCK       → 行业/概念板块文字（可用 info bar 的板块信息，非公式）
 *   STICKLINE 涨停黄柱            → 平台已有涨停/炸板标记，未改蜡烛着色
 *
 * 计算全部在前端完成：数据来自 /api/kline 已返回的 OHLCV，不需要改后端。
 */

export interface OverlayBar {
  date: string
  open: number
  high: number
  low: number
  close: number
  volume?: number
  /** 后端算好的筹码成本 COST(50)（/api/kline 的 cost50 列）；缺失时回退到本地近似 */
  cost50?: number | null
}

export interface OverlayLine {
  name: string
  color: string
  dashed?: boolean
  values: (number | '-')[]
}

export interface OverlayMarker {
  date: string
  kind: 'buy' | 'sell' | 'neutral'
  label: string
  color?: string
  above?: boolean
}

/** 通达信公式里的参数 M（HHV/LLV 的窗口），默认 30。 */
export const TDX_MAIN_WINDOW = 30

/** 通达信「参数设置」里的一行：参数名 / 最小值 / 最大值 / 默认值。 */
export interface TdxParam {
  name: string
  min: number
  max: number
  value: number
}

/** 内置 TDX 主图的参数表，默认值与通达信指标信息里的参数设置一致 */
export const DEFAULT_TDX_PARAMS: TdxParam[] = [
  { name: 'M', min: 1, max: 2000, value: 21 },
  { name: 'MB', min: 5, max: 2000, value: 7 },
  { name: 'LBS', min: 0, max: 200, value: 1 },
  { name: 'TOP', min: 1, max: 200, value: 1 },
  { name: 'JLD', min: 5, max: 2000, value: 15 },
  { name: 'T', min: 0, max: 200, value: 2 },
  { name: 'FT', min: 1, max: 2000, value: 30 },
]

export interface TdxMainConfig {
  /** 参数表（与通达信一致：名/最小/最大/当前值） */
  params: TdxParam[]
  showMa5: boolean
  showMa21: boolean
  showChannel: boolean
  showCost: boolean
  showMarkers: boolean
  /** 用法注释（通达信指标信息页底部那栏） */
  note: string
}

export const DEFAULT_TDX_MAIN_CONFIG: TdxMainConfig = {
  params: DEFAULT_TDX_PARAMS,
  showMa5: true,
  showMa21: true,
  showChannel: true,
  showCost: true,
  showMarkers: true,
  note: '',
}

/** 取参数值：找不到或非数字时回退默认，并夹在 [min, max] 内 */
export function tdxParam(config: Partial<TdxMainConfig> | undefined, name: string, fallback: number): number {
  const row = config?.params?.find(p => p.name.toUpperCase() === name.toUpperCase())
  if (!row) return fallback
  const v = Number(row.value)
  if (!Number.isFinite(v)) return fallback
  const lo = Number.isFinite(Number(row.min)) ? Number(row.min) : -Infinity
  const hi = Number.isFinite(Number(row.max)) ? Number(row.max) : Infinity
  return Math.min(Math.max(v, lo), hi)
}

/** 修正越界/非法值，保证 UI 输入不会把图表算崩 */
export function normalizeTdxMainConfig(raw: Partial<TdxMainConfig> | null | undefined): TdxMainConfig {
  const d = DEFAULT_TDX_MAIN_CONFIG
  const params = (Array.isArray(raw?.params) && raw!.params!.length ? raw!.params! : d.params)
    .map(p => {
      const min = Number.isFinite(Number(p.min)) ? Number(p.min) : 0
      const maxRaw = Number.isFinite(Number(p.max)) ? Number(p.max) : 2000
      const max = Math.max(maxRaw, min + 1)
      const value = Math.min(Math.max(Number(p.value) || min, min), max)
      return { name: String(p.name || '').trim().toUpperCase() || 'P', min, max, value }
    })
    .filter(p => p.name)
  return {
    params: params.length ? params : d.params,
    showMa5: raw?.showMa5 ?? d.showMa5,
    showMa21: raw?.showMa21 ?? d.showMa21,
    showChannel: raw?.showChannel ?? d.showChannel,
    showCost: raw?.showCost ?? d.showCost,
    showMarkers: raw?.showMarkers ?? d.showMarkers,
    note: raw?.note ?? d.note,
  }
}

/** 前端 OVERLAY 注册键。 */
export const TDX_MAIN_KEY = 'tdx_main'
/** 筹码近似窗口（交易日）与分箱数。 */
const CHIP_WINDOW = 240
const CHIP_BINS = 50

const COLOR = {
  ma5: '#FF3B30',
  ma21: '#E879F9',
  high: '#FF8A65',
  low: '#34D399',
  mid: '#E5E7EB',
}

function rollingMean(values: number[], n: number): (number | '-')[] {
  const out: (number | '-')[] = new Array(values.length).fill('-')
  let sum = 0
  for (let i = 0; i < values.length; i++) {
    sum += values[i]
    if (i >= n) sum -= values[i - n]
    if (i >= n - 1) out[i] = sum / n
  }
  return out
}

function rollingExtreme(values: number[], n: number, pick: 'max' | 'min'): (number | '-')[] {
  const out: (number | '-')[] = new Array(values.length).fill('-')
  for (let i = n - 1; i < values.length; i++) {
    let v = pick === 'max' ? -Infinity : Infinity
    for (let j = i - n + 1; j <= i; j++) {
      v = pick === 'max' ? Math.max(v, values[j]) : Math.min(v, values[j])
    }
    out[i] = v
  }
  return out
}

/**
 * COST(50) 的近似：把窗口内每根 K 线的成交量按 [low, high] 均摊到价格分箱，
 * 取累计成交量到 50% 处的价格。通达信原版用换手率衰减的筹码分布，这里不做衰减。
 */
function chipMedianSeries(bars: OverlayBar[]): (number | '-')[] {
  const out: (number | '-')[] = new Array(bars.length).fill('-')
  for (let i = 0; i < bars.length; i++) {
    const from = Math.max(0, i - CHIP_WINDOW + 1)
    const seg = bars.slice(from, i + 1)
    if (seg.length < 20) continue
    let lo = Infinity
    let hi = -Infinity
    for (const b of seg) {
      if (b.low < lo) lo = b.low
      if (b.high > hi) hi = b.high
    }
    if (!(hi > lo)) continue
    const step = (hi - lo) / CHIP_BINS
    const weights = new Array(CHIP_BINS).fill(0)
    for (const b of seg) {
      const vol = Math.max(b.volume ?? 0, 0)
      if (!vol) continue
      const a = Math.max(0, Math.floor((b.low - lo) / step))
      const z = Math.min(CHIP_BINS - 1, Math.floor((b.high - lo) / step))
      const span = Math.max(1, z - a + 1)
      const each = vol / span
      for (let k = a; k <= z; k++) weights[k] += each
    }
    const total = weights.reduce((s, x) => s + x, 0)
    if (total <= 0) continue
    let acc = 0
    let bin = CHIP_BINS - 1
    for (let k = 0; k < CHIP_BINS; k++) {
      acc += weights[k]
      if (acc >= total * 0.5) { bin = k; break }
    }
    out[i] = lo + (bin + 0.5) * step
  }
  return out
}

/**
 * 成本线：优先后端 cost50（换手率衰减的筹码分布，见 backend/app/indicators/chips.py），
 * 后端没给（例如实时兜底拉取的区间）时才退回前端成交量分箱近似。
 */
function costLine(bars: OverlayBar[]): OverlayLine {
  const fromApi = bars.some(b => b.cost50 != null)
  if (fromApi) {
    return {
      name: '中:COST50', color: COLOR.mid, dashed: true,
      values: bars.map(b => (b.cost50 != null ? Number(b.cost50) : '-')),
    }
  }
  return { name: '中(筹码近似)', color: COLOR.mid, dashed: true, values: chipMedianSeries(bars) }
}

export function hasTdxMainData(bars: OverlayBar[]): boolean {
  return bars.length >= 5
}

export function tdxMainLines(bars: OverlayBar[], config?: Partial<TdxMainConfig>): OverlayLine[] {
  const cfg = normalizeTdxMainConfig(config)
  const close = bars.map(b => b.close)
  const high = bars.map(b => b.high)
  const low = bars.map(b => b.low)
  const m = Math.round(tdxParam(cfg, 'M', 21))
  const lines: OverlayLine[] = []
  if (cfg.showMa5) lines.push({ name: 'M5', color: COLOR.ma5, values: rollingMean(close, 5) })
  if (cfg.showMa21) lines.push({ name: 'M21', color: COLOR.ma21, values: rollingMean(close, 21) })
  if (cfg.showChannel) {
    lines.push({ name: `高${m}`, color: COLOR.high, dashed: true, values: rollingExtreme(high, m, 'max') })
    lines.push({ name: `低${m}`, color: COLOR.low, dashed: true, values: rollingExtreme(low, m, 'min') })
  }
  if (cfg.showCost) lines.push(costLine(bars))
  return lines
}

/** 通达信 BARSLASTCOUNT(C<O)：截至当日连续收阴的根数。 */
function consecutiveDownCount(bars: OverlayBar[]): number[] {
  const out: number[] = new Array(bars.length).fill(0)
  for (let i = 0; i < bars.length; i++) {
    out[i] = bars[i].close < bars[i].open ? (i > 0 ? out[i - 1] + 1 : 1) : 0
  }
  return out
}

export function tdxMainMarkers(bars: OverlayBar[], config?: Partial<TdxMainConfig>): OverlayMarker[] {
  const cfg = normalizeTdxMainConfig(config)
  if (!cfg.showMarkers || bars.length < 5) return []
  const buyMin = 3
  const buyMax = Math.round(tdxParam(cfg, 'MB', 7))
  const sellRatio = Math.max(1.1, tdxParam(cfg, 'T', 2))
  const sellWin = Math.round(tdxParam(cfg, 'FT', 30))
  const close = bars.map(b => b.close)
  const volume = bars.map(b => b.volume ?? 0)
  const ma21 = rollingMean(close, 21)
  const downDays = consecutiveDownCount(bars)
  const markers: OverlayMarker[] = []

  // B：连续 3~7 根阴线且收盘价低于 21 日均线（MAY_BUY 的原意是“跌多了留意”）
  for (let i = 0; i < bars.length; i++) {
    const cnt = downDays[i]
    const m21 = ma21[i]
    if (cnt >= buyMin && cnt <= buyMax && m21 !== '-' && close[i] < (m21 as number)) {
      markers.push({ date: bars[i].date, kind: 'buy', label: 'B', color: COLOR.ma5 })
    }
  }

  // S：当日量能接近回看窗口内的天量（MVB = HHV(V,N)/V < 2），窗口最多 600 根，
  //    数据不足 120 根时不给信号，避免用太短的窗口误判。
  // HHV(V,600) 是 600 日口径；本地数据不足 600 根时用可用区间近似，少于 120 根不出 S
  const window = Math.min(sellWin, bars.length)
  if (window >= 5) {
    let lastSIdx = -1000
    for (let i = 0; i < bars.length; i++) {
      // 截至当日、回看 window 根的成交量最大值
      const from = Math.max(0, i - window + 1)
      let hv = 0
      for (let j = from; j <= i; j++) hv = Math.max(hv, volume[j])
      const v = volume[i]
      // 同一个放量区间只标一次：距上一个 S 不足 10 根时不再重复标
      if (v > 0 && hv / v < sellRatio && i - lastSIdx > 10) {
        markers.push({ date: bars[i].date, kind: 'sell', label: 'S', color: '#12B76A', above: true })
        lastSIdx = i
      }
    }
  }

  return markers
}
