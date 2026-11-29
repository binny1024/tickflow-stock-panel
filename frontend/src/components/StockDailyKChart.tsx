import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { api, type KlineRow } from '@/lib/api'
import { QK } from '@/lib/queryKeys'
import { storage } from '@/lib/storage'
import { parseParams, listFormulas, listRecent, saveFormula, pushRecent } from '@/lib/formulaLib'
import {
  EChartsCandlestick,
  OVERLAY_INDICATORS,
  SUB_CHARTS,
  type ChartMarker,
  type ChartPriceLine,
  type ChartRange,
  type ChipDistribution,
  type ChipPercentKey,
  type FormulaOverlay,
  type OHLC,
  type ProjectionBar,
  type StockInfo,
  type VolumeCompareConfig,
} from '@/components/EChartsCandlestick'
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core'
import { SortableContext, arrayMove, horizontalListSortingStrategy, useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { GripVertical } from 'lucide-react'
import { withKpSeries } from '@/lib/kpIndicator'
import { TDX_MAIN_KEY, tdxMainMarkers, tdxParamsMap, DEFAULT_TDX_MAIN_CONFIG, normalizeTdxMainConfig, type TdxMainConfig } from '@/custom/tdx-main/overlay'

const MAX_SUB_CHARTS = 5
const SUB_INFO_H = 16
const SUB_GAP = 4
const MAX_DAYS = 4000
const DEFAULT_VOLUME_COMPARE: VolumeCompareConfig = { enabled: true, days: 1 }

function normalizeVolumeCompare(config: VolumeCompareConfig): VolumeCompareConfig {
  return {
    enabled: config.enabled !== false,
    days: Math.max(1, Math.min(20, Math.round(Number(config.days) || 1))),
  }
}

/** 按板块推断涨停幅度: 创业板/科创板 20%, 北交所 30%, 其余 10% */
function limitRatioFor(symbol: string): number {
  if (symbol.endsWith('.BJ')) return 0.30
  if (/^(300|301|688|689)/.test(symbol)) return 0.20
  return 0.10
}

function roundPrice(v: number): number {
  return Math.round(v * 100) / 100
}

/** 由最后一根真实K线推出 N 根「涨停板」预测K线(纯示意, 不是真实行情) */
function buildProjection(rows: OHLC[], symbol: string, count: number): ProjectionBar[] {
  if (count <= 0 || rows.length === 0) return []
  const ratio = limitRatioFor(symbol)
  const out: ProjectionBar[] = []
  // 虚拟成交量: 涨停日一般缩量, 取最近 5 日均量的 6 成作为基准, 逐板递减, 不低于 500 手
  const tail = rows.slice(Math.max(0, rows.length - 5))
  const avgVol = tail.reduce((s, r) => s + (r.volume ?? 0), 0) / Math.max(1, tail.length)
  const baseVol = Math.max(500, Math.round(avgVol * 0.6))
  let prev = rows[rows.length - 1].close
  for (let i = 1; i <= count; i += 1) {
    const zt = roundPrice(prev * (1 + ratio))
    const open = roundPrice(prev * (1 + ratio * 0.35))
    const low = roundPrice(prev * (1 + ratio * 0.18))
    out.push({
      label: `预${i}`,
      open,
      high: zt,
      low: Math.min(low, open),
      close: zt,
      limitPct: ratio,
      volume: Math.max(500, Math.round(baseVol * Math.pow(0.85, i - 1))),
      virtual: true,
    })
    prev = zt
  }
  return out
}

export interface StockDailyKChartResult {
  rows: OHLC[]
  rawRows: KlineRow[]
  stockInfo?: StockInfo
  name?: string
}

/** 底部副图栏里已开启的副图 chip: 拖动手柄排序, 点标签关闭副图 */
function SortableSubChip({ id, label, onToggle }: { id: string; label: string; onToggle: () => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id })
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition, zIndex: isDragging ? 20 : undefined }}
      className={`group flex shrink-0 items-stretch overflow-hidden rounded text-[0.625rem] font-mono shadow-sm ring-1 ring-accent/60 ${
        isDragging ? 'opacity-80' : ''
      }`}
    >
      <span
        {...attributes}
        {...listeners}
        title="拖动调整副图顺序"
        className="flex cursor-grab items-center bg-accent/80 px-1 text-white/90 active:cursor-grabbing hover:bg-accent"
      >
        <GripVertical className="h-3 w-3" />
      </span>
      <button
        onClick={onToggle}
        title={`关闭 ${label} 副图`}
        className="cursor-pointer bg-accent px-1.5 py-0.5 text-white transition-colors hover:bg-accent/80"
      >
        {label}
      </button>
    </div>
  )
}

interface Props {
  symbol: string
  height?: number
  className?: string
  dateRange?: { start: string; end: string }
  markers?: ChartMarker[]
  ranges?: ChartRange[]
  priceLines?: ChartPriceLine[]
  showLimitMarkers?: boolean
  showIndicatorControls?: boolean
  showMarkerToggle?: boolean
  showMA?: boolean
  showInfoBar?: boolean
  visibleBars?: number
  linkedPrice?: number | null
  onDateClick?: (date: string) => void
  onPriceDoubleClick?: (price: number, currentPrice: number) => void
  onDataChange?: (result: StockDailyKChartResult) => void
  /** 扩展数据列参数（逗号分隔 config_id.field_name），透传给 klineDaily 接口 */
  extColumns?: string
}

function isValidRow(r: any): boolean {
  return r && r.date != null && r.open != null && r.close != null
}

export function toOHLC(rows: KlineRow[]): OHLC[] {
  return rows
    .filter(isValidRow)
    .map(r => ({
      date: typeof r.date === 'string' ? r.date.slice(0, 10) : String(r.date),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume ?? 0),
      ma5: r.ma5 != null ? Number(r.ma5) : null,
      ma10: r.ma10 != null ? Number(r.ma10) : null,
      ma20: r.ma20 != null ? Number(r.ma20) : null,
      ma60: r.ma60 != null ? Number(r.ma60) : null,
      macd_dif: r.macd_dif != null ? Number(r.macd_dif) : null,
      macd_dea: r.macd_dea != null ? Number(r.macd_dea) : null,
      macd_hist: r.macd_hist != null ? Number(r.macd_hist) : null,
      rsi_6: r.rsi_6 != null ? Number(r.rsi_6) : null,
      rsi_14: r.rsi_14 != null ? Number(r.rsi_14) : null,
      rsi_24: r.rsi_24 != null ? Number(r.rsi_24) : null,
      kdj_k: r.kdj_k != null ? Number(r.kdj_k) : null,
      kdj_d: r.kdj_d != null ? Number(r.kdj_d) : null,
      kdj_j: r.kdj_j != null ? Number(r.kdj_j) : null,
      boll_upper: r.boll_upper != null ? Number(r.boll_upper) : null,
      boll_lower: r.boll_lower != null ? Number(r.boll_lower) : null,
      cost50: r.cost50 != null ? Number(r.cost50) : null,
      // 日K 原始接口不一定返回 signal_limit_up, 但 consecutive_limit_ups 一定在:
      // >0 就是当天涨停 (主板/创业板/科创板阈值后端已按板块算好)
      limitUp: !!r.signal_limit_up || Number(r.consecutive_limit_ups ?? 0) > 0,
    }))
}

function buildLimitUpMarkers(rows: KlineRow[]): ChartMarker[] {
  const markers: ChartMarker[] = []
  for (const r of rows) {
    const date = typeof r.date === 'string' ? r.date.slice(0, 10) : String(r.date)
    if (r.signal_broken_limit_up) {
      markers.push({ date, kind: 'neutral', above: true, color: '#8B5CF6', label: '炸' })
    } else if (r.signal_limit_up || Number(r.consecutive_limit_ups ?? 0) > 0) {
      const boards: number = Number(r.consecutive_limit_ups ?? 0) || 1
      markers.push({ date, kind: 'buy', above: true, color: '#FACC15', label: boards <= 1 ? '板' : String(boards) })
    }
  }
  return markers
}

export function getDefaultRange(): { start: string; end: string } {
  const now = new Date()
  const end = now.toISOString().slice(0, 10)
  const s = new Date(now)
  // 默认近一年: 半年看不出一轮行情, 长周期由预设/日期控件按需拉
  s.setMonth(s.getMonth() - 12)
  const start = s.toISOString().slice(0, 10)
  return { start, end }
}

function rangeDays(range: { start: string; end: string }): number {
  const start = new Date(range.start)
  const end = new Date(range.end)
  return Math.min(Math.ceil((end.getTime() - start.getTime()) / 86400000) + 30, MAX_DAYS)
}

export function StockDailyKChart({
  symbol,
  height = 520,
  className,
  dateRange: externalDateRange,
  markers,
  ranges,
  priceLines,
  showLimitMarkers = true,
  showIndicatorControls = true,
  showMarkerToggle = true,
  showMA = true,
  showInfoBar = true,
  visibleBars = 60,
  linkedPrice,
  onDateClick,
  onPriceDoubleClick,
  onDataChange,
  extColumns,
}: Props) {
  // 默认: 成交量/MACD/RSI/KDJ/BOLL/控盘 六个副图 + 通达信主图叠加
  // 副图顺序读取本地保存的拖拽结果, 用户可在底部副图栏关闭/开启/拖动排序
  const [activeIndicators, setActiveIndicators] = useState<string[]>(() => {
    // 副图最多 5 个: 默认成交量/MACD/RSI/KDJ/控盘 (BOLL 已画在主图布林带上, 不占副图位)
    const defaultSubs = ['vol', 'macd', 'rsi', 'kdj', 'kp']
    const allSubKeys = SUB_CHARTS.map(s => s.key)
    const saved = storage.stockSubChartOrder.get([]).filter(k => allSubKeys.includes(k)).slice(0, MAX_SUB_CHARTS)
    const subs = saved.length > 0 ? saved : defaultSubs
    return [...subs, TDX_MAIN_KEY]
  })
  const [showMarkers, setShowMarkers] = useState(true)
  // 右侧筹码分布: 默认开启, 取最新交易日收盘后的分布
  const [showChips, setShowChips] = useState(true)
  // 筹码区间口径: 90% (默认) / 70%, 由右侧信息卡切换
  const [chipBand, setChipBand] = useState<ChipPercentKey>('90')
  // ===== 公式主图: 用户贴通达信公式, 后端求值后画在主图 =====
  const [formulaText, setFormulaText] = useState<string>(() => storage.stockFormulaMain.get('') ?? '')
  const [formulaOpen, setFormulaOpen] = useState(false)
  const [formulaDraft, setFormulaDraft] = useState<string>(() => storage.stockFormulaMain.get('') ?? '')
  const [formulaWarn, setFormulaWarn] = useState<string[]>([])
  const [formulaParams, setFormulaParams] = useState<string>(() => storage.stockFormulaParams.get('') ?? '')
  const [formulaLibTick, setFormulaLibTick] = useState(0)
  // 内置 TDX 主图参数（M 窗口 / 各线开关 / B·S 阈值）
  const [tdxConfig, setTdxConfig] = useState<TdxMainConfig>(() => {
    const raw = (storage.stockTdxMainConfig.get({}) ?? {}) as Partial<TdxMainConfig>
    const cfg = normalizeTdxMainConfig(raw)
    // 老默认 M=21 迁移到新默认 200（用户手动改过其它值则保留）
    const rawM = Array.isArray(raw?.params) ? raw.params.find(p => String(p?.name).toUpperCase() === 'M') : undefined
    const m = cfg.params.find(p => p.name === 'M')
    if (m && Number(rawM?.value) === 21) {
      m.value = 200
      m.max = Math.max(m.max, 200)
      storage.stockTdxMainConfig.set(cfg as unknown as Record<string, unknown>)
    }
    return cfg
  })
  const [tdxCfgOpen, setTdxCfgOpen] = useState(false)
  const [tdxCfgDraft, setTdxCfgDraft] = useState<TdxMainConfig>(tdxConfig)
  const applyTdxConfig = (next: TdxMainConfig) => {
    const clean = normalizeTdxMainConfig(next)
    setTdxConfig(clean)
    storage.stockTdxMainConfig.set(clean as unknown as Record<string, unknown>)
  }
  const [formulaSaveName, setFormulaSaveName] = useState('')

  // 预测涨停K线根数: 0=关闭, 1~5 (localStorage 持久化)
  const [predictBars, setPredictBars] = useState<number>(() => {
    const saved = Number(storage.stockPredictBars.get(0))
    return Number.isFinite(saved) ? Math.max(0, Math.min(5, saved)) : 0
  })
  const updatePredictBars = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(5, next))
    setPredictBars(clamped)
    storage.stockPredictBars.set(clamped)
  }, [])
  const [volumeCompare, setVolumeCompare] = useState<VolumeCompareConfig>(() =>
    normalizeVolumeCompare(storage.stockVolumeCompare.get(DEFAULT_VOLUME_COMPARE)),
  )
  const dateRange = externalDateRange ?? getDefaultRange()
  const days = useMemo(() => rangeDays(dateRange), [dateRange])

  // extColumns 纳入 query key：勾选/取消扩展字段时需重新请求（带 ext_columns 参数）
  const kline = useQuery({
    queryKey: QK.kline(symbol, dateRange.start, dateRange.end, extColumns),
    queryFn: () => api.klineDaily(symbol, days, dateRange, extColumns),
    enabled: !!symbol,
    placeholderData: (prev) => prev,
  })

  const rows = useMemo(() => withKpSeries(toOHLC(kline.data?.rows ?? [])), [kline.data?.rows])
  const latestDate = rows.length > 0 ? rows[rows.length - 1].date : null
  // 筹码跟着十字光标走: 数据已本地缓存(序列接口), 这里只做节奏控制
  // 前导 + 尾随节流: 立即响应第一次移动, 快速扫动时每 90ms 补一帧, 松手后再对齐最后一根
  const [chipDate, setChipDate] = useState<string | null>(null)
  const chipTimerRef = useRef<number | null>(null)
  const chipLastAtRef = useRef(0)
  const chipPendingRef = useRef<string | null>(null)
  const CHIP_MIN_INTERVAL = 90
  const handleHoverDate = useCallback((date: string) => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const apply = () => {
      setChipDate(prev => (prev === date ? prev : date))
    }
    if (now - chipLastAtRef.current >= CHIP_MIN_INTERVAL) {
      chipLastAtRef.current = now
      chipPendingRef.current = null
      apply()
      return
    }
    chipPendingRef.current = date
    if (chipTimerRef.current == null) {
      const wait = CHIP_MIN_INTERVAL - (now - chipLastAtRef.current)
      chipTimerRef.current = window.setTimeout(() => {
        chipTimerRef.current = null
        chipLastAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now()
        const pending = chipPendingRef.current
        chipPendingRef.current = null
        if (pending) setChipDate(prev => (prev === pending ? prev : pending))
      }, wait)
    }
  }, [])
  useEffect(() => () => {
    if (chipTimerRef.current != null) window.clearTimeout(chipTimerRef.current)
  }, [])
  // 换标的 / 换区间时回到最新交易日
  useEffect(() => { setChipDate(null) }, [symbol, dateRange.start, dateRange.end])

  const chipKeyDate = chipDate ?? latestDate
  // 一次把整段行情的逐日筹码取回来, 悬停时纯本地切换, 不再逐日请求 (避免卡顿)
  const chipSeriesQuery = useQuery({
    queryKey: ['kline-chips-series', symbol],
    queryFn: () => api.klineChipsSeries(symbol),
    enabled: !!symbol && showChips,
    staleTime: 10 * 60_000,
  })
  const chipsByDate = useMemo(() => {
    const map = new Map<string, ChipDistribution>()
    const data = chipSeriesQuery.data
    if (!data?.rows?.length || !data.prices?.length) return map
    for (const row of data.rows) {
      if (!row.date) continue
      const levels: { price: number; pct: number }[] = []
      for (let i = 0; i < row.pct.length; i++) {
        if (row.pct[i] > 0) levels.push({ price: data.prices[i], pct: row.pct[i] })
      }
      map.set(row.date, {
        date: row.date,
        min: data.min,
        max: data.max,
        bins: data.bins,
        close: row.close,
        levels,
        peak_price: row.peak_price,
        peak_pct: row.peak_pct,
        profit_ratio: row.profit_ratio,
        avg_cost: row.avg_cost,
        cost5: row.cost5,
        cost50: row.avg_cost,
        cost95: row.cost95,
        percent90: row.percent90,
        percent70: row.percent70,
        model: 'triangular',
        source: 'local',
      } as ChipDistribution)
    }
    return map
  }, [chipSeriesQuery.data])
  // F10 快照 (主营业务/主营构成/十大流通股东), 与筹码一样进入缓存层
  const f10Query = useQuery({
    queryKey: ['kline-f10', symbol],
    queryFn: () => api.klineF10(symbol),
    enabled: !!symbol,
    staleTime: 30 * 60_000,
  })
  const chipsFromSeries = chipKeyDate ? chipsByDate.get(chipKeyDate) : undefined
  // 兜底: 超出序列覆盖范围的日期才回退到单日接口
  const chipsQuery = useQuery({
    queryKey: ['kline-chips', symbol, chipKeyDate],
    queryFn: () => api.klineChips(symbol, chipKeyDate!),
    enabled: !!symbol && !!chipKeyDate && showChips
      && chipSeriesQuery.isSuccess && !chipsFromSeries,
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
  })
  const chipsData = useMemo<ChipDistribution | undefined>(() => {
    if (!showChips) return undefined
    const d = chipsFromSeries ?? (chipsQuery.data as ChipDistribution | undefined)
    if (!d || !d.levels?.length) return undefined
    return d
  }, [chipsFromSeries, chipsQuery.data, showChips])
  // 公式求值 (后端 /api/formula/eval), 只在粘贴了公式时请求
  const formulaQ = useQuery({
    queryKey: ['formula-eval', symbol, formulaText, formulaParams, dateRange.start, dateRange.end],
    queryFn: () => api.evalFormula({
      symbol,
      formula: formulaText,
      start: dateRange.start,
      end: dateRange.end,
      params: parseParams(formulaParams),
    }),
    enabled: !!symbol && !!formulaText.trim() && rows.length > 0,
    staleTime: 5 * 60_000,
    retry: false,
  })
  // 按日期把公式结果对齐到当前 K 线行 (公式窗口与图表窗口可能不完全一致)
  const formulaOverlay = useMemo<FormulaOverlay | undefined>(() => {
    const d = formulaQ.data
    if (!formulaText.trim() || !d?.lines?.length || rows.length === 0) return undefined
    const rowIdx = new Map(rows.map((r, i) => [r.date, i]))
    const lines = d.lines.map((l) => {
      const values = new Array<number | null>(rows.length).fill(null)
      d.dates.forEach((dt, k) => {
        const i = rowIdx.get(dt)
        if (i != null) values[i] = l.values[k] ?? null
      })
      return { name: l.name, color: l.color, style: l.style, width: l.width, values }
    })
    const markers = (d.markers ?? [])
      .map((m) => ({ index: rowIdx.get(m.date) ?? -1, text: m.text, price: m.price }))
      .filter((m) => m.index >= 0)
    return { lines, markers }
  }, [formulaQ.data, formulaText, rows])

  const stockInfo = kline.data?.stock_info
  // ===== 内置 TDX 主图：源码模式也走同一个公式引擎, 参数表按名字注入 =====
  const tdxFormulaActive = Boolean(
    symbol && rows.length > 0 && activeIndicators.includes(TDX_MAIN_KEY)
    && tdxConfig.useFormula && tdxConfig.formula.trim(),
  )
  const tdxParams = useMemo(() => tdxParamsMap(tdxConfig), [tdxConfig])
  const tdxQ = useQuery({
    queryKey: ['tdx-formula-eval', symbol, tdxConfig.formula, tdxParams, dateRange.start, dateRange.end],
    queryFn: () => api.evalFormula({
      symbol,
      formula: tdxConfig.formula,
      start: dateRange.start,
      end: dateRange.end,
      params: tdxParams,
    }),
    enabled: tdxFormulaActive,
    staleTime: 5 * 60_000,
    retry: false,
  })
  const tdxOverlay = useMemo<FormulaOverlay | undefined>(() => {
    const d = tdxQ.data
    if (!tdxFormulaActive || !d?.lines?.length || rows.length === 0) return undefined
    const rowIdx = new Map(rows.map((r, i) => [r.date, i]))
    const lines = d.lines.map((l) => {
      const values = new Array<number | null>(rows.length).fill(null)
      d.dates.forEach((dt, k) => {
        const i = rowIdx.get(dt)
        if (i != null) values[i] = l.values[k] ?? null
      })
      return { name: l.name, color: l.color, style: l.style, width: l.width, values }
    })
    const markers = tdxConfig.showMarkers
      ? (d.markers ?? [])
        .map((m) => ({ index: rowIdx.get(m.date) ?? -1, text: m.text, price: m.price }))
        .filter((m) => m.index >= 0)
      : []
    return { lines, markers }
  }, [tdxQ.data, tdxFormulaActive, rows, tdxConfig.showMarkers])
  // 手动公式 + TDX 主图 两条叠加管线合并后交给图表
  const mergedOverlay = useMemo<FormulaOverlay | undefined>(() => {
    const parts = [formulaOverlay, tdxOverlay].filter(Boolean) as FormulaOverlay[]
    if (!parts.length) return undefined
    return {
      lines: parts.flatMap((p) => p.lines),
      markers: parts.flatMap((p) => p.markers ?? []),
    }
  }, [formulaOverlay, tdxOverlay])

  const limitMarkers = useMemo(() => buildLimitUpMarkers(kline.data?.rows ?? []), [kline.data?.rows])
  const projection = useMemo(() => buildProjection(rows, symbol, predictBars), [rows, symbol, predictBars])
  // 通达信主图公式的信号标记（B/S），随「TDX主图」开关一起显隐
  const tdxMarkers = useMemo(
    () => (activeIndicators.includes(TDX_MAIN_KEY) ? tdxMainMarkers(rows, tdxConfig) : []),
    [rows, activeIndicators, tdxConfig],
  )
  const allMarkers = useMemo(() => [
    ...(markers ?? []),
    ...tdxMarkers,
    ...(showLimitMarkers ? limitMarkers : []),
  ], [limitMarkers, markers, tdxMarkers, showLimitMarkers])

  const toggleIndicator = useCallback((key: string) => {
    setActiveIndicators(prev => {
      if (prev.includes(key)) return prev.filter(k => k !== key)
      const subKeys = prev.filter(k => SUB_CHARTS.some(s => s.key === k))
      const rest = prev.filter(k => !SUB_CHARTS.some(s => s.key === k))
      // 副图上限 5 个: 超出时新开的替换掉最下面那个, 而不是把面板继续往下撑
      const nextSubs = subKeys.length >= MAX_SUB_CHARTS
        ? [...subKeys.slice(0, MAX_SUB_CHARTS - 1), key]
        : [...subKeys, key]
      if (SUB_CHARTS.some(s => s.key === key)) storage.stockSubChartOrder.set(nextSubs)
      return [...nextSubs, ...rest]
    })
  }, [])

  // 副图槽位切换: 把某个槽换成另一个指标; 目标已在别的槽时两者互换, 槽位数量不变
  const swapSubChart = useCallback((fromKey: string, toKey: string) => {
    setActiveIndicators(prev => {
      const fromIdx = prev.indexOf(fromKey)
      if (fromIdx < 0) return prev
      const toIdx = prev.indexOf(toKey)
      const next = [...prev]
      next[fromIdx] = toKey
      if (toIdx >= 0) next[toIdx] = fromKey
      else if (SUB_CHARTS.some(s => s.key === toKey)) {
        // 目标未显示时, 副图总数已满就挤掉最后一个
        const subKeys = next.filter(k => SUB_CHARTS.some(s => s.key === k))
        if (subKeys.length > MAX_SUB_CHARTS) {
          const dropKey = subKeys[subKeys.length - 1]
          return next.filter(k => k !== dropKey)
        }
      }
      storage.stockSubChartOrder.set(next.filter(k => SUB_CHARTS.some(s => s.key === k)))
      return next
    })
  }, [])

  // 底部副图栏拖拽排序: 只重排副图 key, 主图叠加项(TDX主图)保持原位
  const subSensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }))
  const handleSubDragEnd = useCallback((event: DragEndEvent) => {
    const activeId = String(event.active.id)
    const overId = event.over ? String(event.over.id) : null
    if (!overId || activeId === overId) return
    setActiveIndicators(prev => {
      const subKeys = prev.filter(k => SUB_CHARTS.some(s => s.key === k))
      const from = subKeys.indexOf(activeId)
      const to = subKeys.indexOf(overId)
      if (from < 0 || to < 0) return prev
      const nextSubs = arrayMove(subKeys, from, to)
      storage.stockSubChartOrder.set(nextSubs)
      return [...nextSubs, ...prev.filter(k => !SUB_CHARTS.some(s => s.key === k))]
    })
  }, [])

  const updateVolumeCompare = useCallback((patch: Partial<VolumeCompareConfig>) => {
    setVolumeCompare(prev => {
      const next = normalizeVolumeCompare({ ...prev, ...patch })
      storage.stockVolumeCompare.set(next)
      return next
    })
  }, [])

  const activeSubDefs = activeIndicators
    .map(key => SUB_CHARTS.find(s => s.key === key))
    .filter((d): d is typeof SUB_CHARTS[number] => !!d)
  let subExtraH = 0
  activeSubDefs.forEach(def => { subExtraH += SUB_INFO_H + def.height })
  if (activeSubDefs.length > 0) subExtraH += activeSubDefs.length * SUB_GAP + 14
  const chartHeight = height + subExtraH

  useEffect(() => {
    onDataChange?.({ rows, rawRows: kline.data?.rows ?? [], stockInfo, name: kline.data?.name })
  }, [kline.data?.name, kline.data?.rows, onDataChange, rows, stockInfo])

  if (!symbol) return null

  return (
    <div className={className} style={{ minHeight: chartHeight }}>
      {showIndicatorControls && rows.length > 0 && (
        <div className="flex items-center gap-1.5 px-1 pb-0.5">
          {OVERLAY_INDICATORS.map(ind => (
            <button
              key={ind.key}
              onClick={() => toggleIndicator(ind.key)}
              className={`px-2 py-0.5 rounded text-[0.625rem] font-mono cursor-pointer transition-colors ${
                activeIndicators.includes(ind.key)
                  ? 'bg-accent text-white shadow-sm ring-1 ring-accent/60'
                  : 'bg-elevated/60 text-muted hover:text-foreground'
              }`}
            >
              {ind.label}
            </button>
          ))}
          <button
            onClick={() => { setTdxCfgDraft(tdxConfig); setTdxCfgOpen(true) }}
            title="内置 TDX 主图参数"
            className="px-1.5 py-0.5 rounded text-[0.625rem] font-mono cursor-pointer transition-colors bg-elevated text-muted hover:text-accent"
          >
            ⚙ TDX
          </button>
          <button
            onClick={() => { setFormulaDraft(formulaText); setFormulaOpen(true); setFormulaWarn([]) }}
            className={`px-2 py-0.5 rounded text-[0.625rem] font-mono cursor-pointer transition-colors ${
              formulaText.trim() ? 'bg-accent text-white shadow-sm ring-1 ring-accent/60' : 'bg-elevated/60 text-muted hover:text-foreground'
            }`}
            title="粘贴通达信公式作为主图指标"
          >
            公式
          </button>
          <button
            type="button"
            onClick={() => setShowChips(v => !v)}
            title="在K线右侧显示最新交易日的筹码分布 (换手率衰减模型)"
            className={`px-2 py-0.5 rounded text-[0.625rem] font-mono cursor-pointer transition-colors ${
              showChips
                ? 'bg-accent text-white shadow-sm ring-1 ring-accent/60'
                : 'bg-elevated/60 text-muted hover:text-foreground'
            }`}
          >
            筹码
          </button>
          <div className="flex h-5 items-center gap-1 border-l border-border/70 pl-2">
            <span className="text-[0.625rem] text-muted" title="在最后一根真实K线后追加示意涨停K线, 纯预测不下单">预测</span>
            <select
              aria-label="预测涨停K线根数"
              value={predictBars}
              onChange={event => updatePredictBars(Number(event.target.value))}
              className="h-5 rounded border border-border bg-base px-1 text-[0.625rem] text-secondary outline-none"
            >
              <option value={0}>关</option>
              {[1, 2, 3, 4, 5].map(n => (
                <option key={n} value={n}>加{n}板</option>
              ))}
            </select>
          </div>
          {showMarkerToggle && showLimitMarkers && (
            <button
              onClick={() => setShowMarkers(v => !v)}
              className={`ml-auto px-2 py-0.5 rounded text-[0.625rem] font-mono cursor-pointer transition-colors ${
                showMarkers
                  ? 'text-[#FACC15] bg-[#FACC15]/10'
                  : 'bg-elevated text-muted hover:text-secondary'
              }`}
            >
              异动
            </button>
          )}
        </div>
      )}
      {kline.isLoading && <div className="text-sm text-muted py-4">加载中…</div>}
      {kline.isError && <div className="text-sm text-danger py-2">日K加载失败</div>}
      {!kline.isLoading && !kline.isError && (kline.data?.rows?.length ?? 0) > 0 && rows.length === 0 && (
        <div className="text-sm text-danger py-2">数据格式异常，请刷新页面</div>
      )}
      {rows.length > 0 && (
        <EChartsCandlestick
          data={rows}
          markers={allMarkers}
          ranges={ranges}
          priceLines={priceLines}
          height={chartHeight - 22}
          showMA={showMA}
          showInfoBar={showInfoBar}
          showMarkers={showMarkers}
          stockInfo={stockInfo}
          symbol={symbol}
          linkedPrice={linkedPrice}
          onDateClick={onDateClick}
          onPriceDoubleClick={onPriceDoubleClick}
          visibleBars={visibleBars}
          activeIndicators={activeIndicators}
          onSwapSub={swapSubChart}
          volumeCompare={volumeCompare}
          projection={projection}
          chips={chipsData}
          f10={f10Query.data}
          chipBand={chipBand}
          onChipBandChange={setChipBand}
          onHoverDate={showChips ? handleHoverDate : undefined}
          formulaOverlay={mergedOverlay}
          tdxConfig={tdxConfig}
        />
      )}

      {/* 副图指标控制: 放图表底部一条横向 item, 与主图控件分离; 副图多了可横向滚动 */}
      {showIndicatorControls && rows.length > 0 && (
        <div className="mt-1 flex items-center gap-1.5 overflow-x-auto whitespace-nowrap rounded-md border border-border/60 bg-elevated/30 px-2 py-1">
          <span className="shrink-0 text-[0.625rem] text-muted">副图</span>
          <DndContext sensors={subSensors} collisionDetection={closestCenter} onDragEnd={handleSubDragEnd}>
            <SortableContext items={activeSubDefs.map(d => d.key)} strategy={horizontalListSortingStrategy}>
              {activeSubDefs.map(def => (
                <SortableSubChip
                  key={def.key}
                  id={def.key}
                  label={def.label}
                  onToggle={() => toggleIndicator(def.key)}
                />
              ))}
            </SortableContext>
          </DndContext>
          {SUB_CHARTS.filter(ind => !activeIndicators.includes(ind.key)).map(ind => (
            <button
              key={ind.key}
              onClick={() => toggleIndicator(ind.key)}
              title={`开启 ${ind.label} 副图`}
              className="shrink-0 px-2 py-0.5 rounded text-[0.625rem] font-mono cursor-pointer transition-colors bg-elevated/60 text-muted hover:text-foreground"
            >
              {ind.label}
            </button>
          ))}
          {activeSubDefs.length > 1 && (
            <span className="shrink-0 pl-1 text-[0.5625rem] text-muted/70">可拖动排序</span>
          )}
          {activeIndicators.includes('vol') && (
            <>
              <span className="mx-1 h-4 w-px shrink-0 bg-border/70" />
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="text-[0.625rem] text-muted">量比</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={volumeCompare.enabled}
                  aria-label="开启量能对比"
                  title={volumeCompare.enabled ? '关闭量能对比' : '开启量能对比'}
                  onClick={() => updateVolumeCompare({ enabled: !volumeCompare.enabled })}
                  className={`relative h-3.5 w-6 shrink-0 rounded-full transition-colors ${
                    volumeCompare.enabled ? 'bg-accent' : 'bg-elevated'
                  }`}
                >
                  <span className={`absolute left-0 top-0.5 h-2.5 w-2.5 rounded-full bg-white transition-transform ${
                    volumeCompare.enabled ? 'translate-x-3' : 'translate-x-0.5'
                  }`} />
                </button>
                <select
                  aria-label="量能对比周期"
                  value={volumeCompare.days}
                  disabled={!volumeCompare.enabled}
                  onChange={event => updateVolumeCompare({ days: Number(event.target.value) })}
                  className="h-5 rounded border border-border bg-base px-1 text-[0.625rem] text-secondary outline-none disabled:opacity-40"
                >
                  {Array.from({ length: 20 }, (_, index) => index + 1).map(days => (
                    <option key={days} value={days}>前{days}日均量</option>
                  ))}
                </select>
              </div>
            </>
          )}
          <span className="ml-auto shrink-0 pl-2 text-[0.625rem] text-muted">
            {activeSubDefs.length === 0 ? '无副图' : `${activeSubDefs.length} / ${MAX_SUB_CHARTS} 个副图`}
          </span>
        </div>
      )}

      {tdxCfgOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
          onClick={() => setTdxCfgOpen(false)}
        >
          <div
            className="w-[580px] max-w-[94vw] max-h-[88vh] overflow-y-auto rounded-lg border border-border bg-panel p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center gap-2">
              <span className="text-sm font-semibold text-foreground">TDX 主图 · 指标信息</span>
              <span className="text-[0.625rem] text-muted">参数口径与通达信一致</span>
              <button className="ml-auto text-xs text-muted hover:text-foreground" onClick={() => setTdxCfgOpen(false)}>✕</button>
            </div>

            <div className="mb-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-[0.6875rem]">
              <div className="flex items-center gap-1.5">
                <span className="w-16 text-muted">指标类型</span>
                <span className="rounded bg-accent/10 px-2 py-0.5 text-accent">技术</span>
                <span className="rounded bg-elevated px-2 py-0.5 text-muted">选股</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-16 text-muted">画线方式</span>
                <span className="rounded bg-accent/10 px-2 py-0.5 text-accent">主图叠加</span>
                <span className="rounded bg-elevated px-2 py-0.5 text-muted">主图替换</span>
                <span className="rounded bg-elevated px-2 py-0.5 text-muted">副图</span>
              </div>
            </div>

            <div className="mt-3 mb-1.5 flex items-center gap-2">
              <span className="text-[0.6875rem] font-medium text-foreground">参数设置</span>
              <span className="text-[0.625rem] text-muted">M=通道窗口　MB=连阴上限　T=天量比　FT=回看窗口</span>
            </div>
            <div className="overflow-hidden rounded border border-border">
              <div className="grid grid-cols-[28px_1fr_1fr_1fr_1fr_22px] items-center gap-1 bg-elevated px-2 py-1 text-[0.625rem] text-muted">
                <span />
                <span>参数名</span>
                <span>最小值</span>
                <span>最大值</span>
                <span>默认值</span>
                <span />
              </div>
              {tdxCfgDraft.params.map((row, idx) => (
                <div key={row.name} className="grid grid-cols-[28px_1fr_1fr_1fr_1fr_22px] items-center gap-1 border-t border-border/60 px-2 py-1 text-[0.6875rem]">
                  <span className="text-muted">{idx + 1}</span>
                  <input
                    value={row.name}
                    onChange={(e) => setTdxCfgDraft(d => ({ ...d, params: d.params.map((p, i) => i === idx ? { ...p, name: e.target.value.toUpperCase() } : p) }))}
                    className="h-6 min-w-0 rounded border border-border bg-elevated px-1.5 text-center font-mono text-foreground outline-none focus:border-accent"
                  />
                  <input
                    type="number"
                    value={row.min}
                    onChange={(e) => setTdxCfgDraft(d => ({ ...d, params: d.params.map((p, i) => i === idx ? { ...p, min: Number(e.target.value) } : p) }))}
                    className="h-6 min-w-0 rounded border border-border bg-elevated px-1.5 text-right font-mono text-foreground outline-none focus:border-accent"
                  />
                  <input
                    type="number"
                    value={row.max}
                    onChange={(e) => setTdxCfgDraft(d => ({ ...d, params: d.params.map((p, i) => i === idx ? { ...p, max: Number(e.target.value) } : p) }))}
                    className="h-6 min-w-0 rounded border border-border bg-elevated px-1.5 text-right font-mono text-foreground outline-none focus:border-accent"
                  />
                  <input
                    type="number"
                    value={row.value}
                    onChange={(e) => setTdxCfgDraft(d => ({ ...d, params: d.params.map((p, i) => i === idx ? { ...p, value: Number(e.target.value) } : p) }))}
                    className="h-6 min-w-0 rounded border border-border bg-elevated px-1.5 text-right font-mono text-foreground outline-none focus:border-accent"
                  />
                  <button
                    title="删除该参数"
                    onClick={() => setTdxCfgDraft(d => ({ ...d, params: d.params.filter((_, i) => i !== idx) }))}
                    className="text-[0.625rem] text-muted hover:text-danger"
                  >
                    ✕
                  </button>
                </div>
              ))}
              <button
                onClick={() => setTdxCfgDraft(d => ({ ...d, params: [...d.params, { name: 'P', min: 0, max: 2000, value: 1 }] }))}
                className="w-full border-t border-border/60 py-1 text-[0.625rem] text-muted hover:text-accent"
              >
                + 添加参数
              </button>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[0.6875rem]">
              {tdxCfgDraft.useFormula && (
                <span className="text-[0.625rem] text-muted">源码模式下，线的显隐由公式里的 NODRAW / 输出决定，下面勾选只管移植版画线</span>
              )}
              {([
                ['showMa5', 'M5 均线'],
                ['showMa21', 'M21 均线'],
                ['showChannel', '高低通道'],
                ['showCost', 'COST(50)'],
                ['showMarkers', 'B / S 标记'],
              ] as [keyof TdxMainConfig, string][]).map(([key, label]) => (
                <label key={key} className={`flex items-center gap-1.5 cursor-pointer ${key === 'showMarkers' ? 'text-secondary' : tdxCfgDraft.useFormula ? 'text-muted' : 'text-secondary'}`}>
                  <input
                    type="checkbox"
                    checked={Boolean(tdxCfgDraft[key])}
                    disabled={key !== 'showMarkers' && tdxCfgDraft.useFormula}
                    onChange={(e) => setTdxCfgDraft(d => ({ ...d, [key]: e.target.checked } as TdxMainConfig))}
                    className="accent-[color:var(--accent)] disabled:opacity-40"
                  />
                  {label}
                </label>
              ))}
            </div>

            <div className="mt-3">
              <div className="mb-1 flex items-center gap-2">
                <span className="text-[0.6875rem] font-medium text-foreground">源码编辑</span>
                <span className="text-[0.625rem] text-muted">后端公式引擎执行，参数按名字注入（改哪个参数都会重算）</span>
                <label className="ml-auto flex items-center gap-1.5 cursor-pointer text-[0.625rem] text-secondary">
                  <input
                    type="checkbox"
                    checked={tdxCfgDraft.useFormula}
                    onChange={(e) => setTdxCfgDraft(d => ({ ...d, useFormula: e.target.checked }))}
                    className="accent-[color:var(--accent)]"
                  />
                  用源码求值
                </label>
              </div>
              <textarea
                value={tdxCfgDraft.formula}
                onChange={(e) => setTdxCfgDraft(d => ({ ...d, formula: e.target.value }))}
                spellCheck={false}
                className="h-40 w-full resize-y rounded border border-border bg-elevated p-2 font-mono text-[0.6875rem] leading-5 text-foreground outline-none focus:border-accent"
              />
              {(tdxQ.data?.warnings?.length ?? 0) > 0 && (
                <div className="mt-1 space-y-0.5 text-[0.625rem] text-warning">
                  {tdxQ.data?.warnings.map((w) => <div key={w}>· {w}</div>)}
                </div>
              )}
              <button
                onClick={() => setTdxCfgDraft(d => ({ ...d, formula: DEFAULT_TDX_MAIN_CONFIG.formula }))}
                className="mt-1 text-[0.625rem] text-muted hover:text-accent"
              >
                恢复官方公式
              </button>
            </div>

            <div className="mt-3">
              <div className="mb-1 text-[0.6875rem] text-muted">用法注释</div>
              <textarea
                value={tdxCfgDraft.note}
                onChange={(e) => setTdxCfgDraft(d => ({ ...d, note: e.target.value }))}
                placeholder="例如：M 为高低通道周期，MB 为连阴根数上限，T 为天量比，FT 为放量回看窗口"
                className="h-16 w-full resize-y rounded border border-border bg-elevated p-2 text-[0.6875rem] text-foreground outline-none focus:border-accent"
              />
            </div>

            <div className="mt-3 flex items-center gap-2">
              <button
                onClick={() => { applyTdxConfig(tdxCfgDraft); setTdxCfgOpen(false) }}
                className="rounded bg-accent px-3 py-1 text-xs font-medium text-white hover:opacity-90"
              >
                应用
              </button>
              <button
                onClick={() => setTdxCfgDraft({ ...DEFAULT_TDX_MAIN_CONFIG, params: DEFAULT_TDX_MAIN_CONFIG.params.map(p => ({ ...p })) })}
                className="rounded bg-elevated px-3 py-1 text-xs text-muted hover:text-foreground"
              >
                恢复默认
              </button>
              <span className="ml-auto text-[0.625rem] text-muted">参数与开关写入本地，主图按此重算</span>
            </div>
          </div>
        </div>
      )}

      {formulaOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
          onClick={() => setFormulaOpen(false)}
        >
          <div
            className="w-[720px] max-w-[92vw] rounded-lg border border-border bg-panel p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center gap-2">
              <span className="text-sm font-semibold text-foreground">公式主图 · 通达信语法</span>
              <span className="text-[0.625rem] text-muted">支持 MA/EMA/SMA/REF/HHV/LLV/SUM/CROSS/COUNT/IF/STD/COST/WINNER/DRAWTEXT…</span>
              <button className="ml-auto text-xs text-muted hover:text-foreground" onClick={() => setFormulaOpen(false)}>✕</button>
            </div>
            <textarea
              value={formulaDraft}
              onChange={(e) => setFormulaDraft(e.target.value)}
              spellCheck={false}
              placeholder={"例如：\nM5:MA(C,5),COLORRED;\nM21:MA(C,21),COLORMAGENTA;\n高:HHV(H,30),COLORYELLOW,DOTLINE;\n低:LLV(L,30),COLORGREEN;"}
              className="h-64 w-full resize-y rounded border border-border bg-elevated p-2 font-mono text-[0.75rem] leading-5 text-foreground outline-none focus:border-accent"
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="text-[0.625rem] text-muted">参数</span>
              <input
                value={formulaParams}
                onChange={(e) => setFormulaParams(e.target.value)}
                placeholder="N=20,M=60（公式里可直接写 MA(C,N)）"
                className="h-6 w-56 rounded border border-border bg-elevated px-2 font-mono text-[0.6875rem] text-foreground outline-none focus:border-accent"
              />
              <span className="text-[0.625rem] text-muted">名称</span>
              <input
                value={formulaSaveName}
                onChange={(e) => setFormulaSaveName(e.target.value)}
                placeholder="保存为…"
                className="h-6 w-32 rounded border border-border bg-elevated px-2 text-[0.6875rem] text-foreground outline-none focus:border-accent"
              />
              <button
                onClick={() => {
                  if (!formulaDraft.trim()) return
                  saveFormula('main', formulaSaveName, formulaDraft, formulaParams)
                  setFormulaLibTick(v => v + 1)
                  setFormulaSaveName('')
                }}
                className="h-6 rounded bg-elevated px-2 text-[0.625rem] text-secondary hover:text-accent"
              >
                保存到公式库
              </button>
            </div>
            {(() => {
              const saved = listFormulas('main')
              const recent = listRecent('main')
              void formulaLibTick
              if (!saved.length && !recent.length) return null
              return (
                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                  {saved.map(f => (
                    <button
                      key={f.id}
                      title={f.text}
                      onClick={() => { setFormulaDraft(f.text); setFormulaParams(f.params); setFormulaSaveName(f.name) }}
                      className="rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-[0.625rem] text-accent hover:bg-accent/20"
                    >
                      ★ {f.name}
                    </button>
                  ))}
                  {recent.slice(0, 4).map((f, i) => (
                    <button
                      key={f.id}
                      title={f.text}
                      onClick={() => { setFormulaDraft(f.text); setFormulaParams(f.params) }}
                      className="max-w-[220px] truncate rounded-full border border-border bg-elevated px-2 py-0.5 text-[0.625rem] text-muted hover:text-foreground"
                    >
                      最近 {i + 1}: {f.text.slice(0, 24)}
                    </button>
                  ))}
                </div>
              )
            })()}
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {([
                ['主图示例', 'M5:MA(C,5),COLORRED;\nM21:MA(C,21),COLORMAGENTA;\n高:HHV(H,30),COLORYELLOW,DOTLINE;\n低:LLV(L,30),COLORGREEN;\n中:COST(50),COLORWHITE,DOTLINE;\nB:=COUNT(C<O,3)>=2 AND C<M21;\nDRAWTEXT(B,0.95*C,\'B\');'],
                ['薛斯通道', 'UP:HHV(H,20),COLORYELLOW;\nDN:LLV(L,20),COLORGREEN;\nMID:MA(C,20),COLORWHITE;'],
                ['布林带', 'MID:MA(C,20),COLORWHITE;\nUP:MID+2*STD(C,20),COLORYELLOW;\nDN:MID-2*STD(C,20),COLORGREEN;'],
              ] as [string, string][]).map(([label, text]) => (
                <button
                  key={label}
                  onClick={() => setFormulaDraft(text)}
                  className="rounded bg-elevated px-2 py-0.5 text-[0.625rem] text-muted hover:text-foreground"
                >
                  {label}
                </button>
              ))}
              {(formulaQ.isFetching) && <span className="text-[0.625rem] text-muted">计算中…</span>}
              {formulaQ.isError && (
                <span className="text-[0.625rem] text-danger">{(formulaQ.error as Error)?.message ?? '求值失败'}</span>
              )}
            </div>
            {formulaWarn.length > 0 && (
              <div className="mt-1 text-[0.625rem] text-warning">已忽略：{formulaWarn.join('；')}</div>
            )}
            <div className="mt-3 flex items-center gap-2">
              <button
                onClick={() => {
                  const text = formulaDraft.trim()
                  setFormulaText(text)
                  storage.stockFormulaMain.set(text)
                  storage.stockFormulaParams.set(formulaParams)
                  pushRecent('main', text, formulaParams)
                  setFormulaWarn(formulaQ.data?.warnings ?? [])
                  if (text) setFormulaOpen(false)
                }}
                className="rounded bg-accent px-3 py-1 text-xs font-medium text-white hover:opacity-90"
              >
                应用
              </button>
              <button
                onClick={() => {
                  setFormulaDraft('')
                  setFormulaText('')
                  storage.stockFormulaMain.set('')
                  storage.stockFormulaParams.set('')
                  setFormulaOpen(false)
                }}
                className="rounded bg-elevated px-3 py-1 text-xs text-muted hover:text-foreground"
              >
                清空 / 关闭公式
              </button>
              <span className="ml-auto text-[0.625rem] text-muted">不支持的函数会在应用后提示，其余照常计算</span>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
