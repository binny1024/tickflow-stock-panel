import { useState, type ReactNode } from 'react'
import { Settings2, RadioTower, Star } from 'lucide-react'
import type { KlineRow, FinancialMetricRecord } from '@/lib/api'
import { fmtPrice, fmtBigNum, fmtVolume } from '@/lib/format'
import { ListColumnCustomizer } from '@/components/ListColumnCustomizer'
import { WatchlistAddMenu } from '@/components/WatchlistAddMenu'
import { INFO_GROUPS, type ColumnConfig } from '@/lib/stock-info-fields'
import { normalizeTdxMainConfig, tdxParam } from '@/custom/tdx-main/overlay'
import { storage } from '@/lib/storage'

const BULL = '#C74040'
const BEAR = '#2D9B65'

export interface FinancialSnapshot {
  period_end?: string
  revenue?: number
  net_income?: number
  debt_to_asset_ratio?: number
  eps_basic?: number
  bps?: number
  roe?: number
  gross_margin?: number
  net_margin?: number
  revenue_yoy?: number
  net_income_yoy?: number
}

export interface HolderSnapshot {
  holder_num?: number
  avg_hold_num?: number
  end_date?: string
  holder_num_change_pct?: number
}

/** 涨跌停幅度：主板 10%、创业板/科创板 20%、北交所 30%，ST 5% */
function limitRate(symbol: string, name?: string): number {
  if (name && /ST/i.test(name)) return 5
  if (/^(300|301)/.test(symbol)) return 20
  if (/^688/.test(symbol)) return 20
  if (/\.BJ$/.test(symbol)) return 30
  return 10
}

interface Props {
  symbol: string
  name?: string
  stockInfo?: {
    name?: string
    total_shares?: number
    float_shares?: number
    ext?: Record<string, unknown>
    financial?: FinancialSnapshot
    holders?: HolderSnapshot
  }
  rows: KlineRow[]
  /** 信息条字段配置（由 StockPanel 提升，受控） */
  fields: ColumnConfig[]
  onFieldsChange: (fields: ColumnConfig[]) => void
  /** 财务指标最新一期（来自 useFinancialMetrics，受 Cap.FINANCIAL 门控） */
  financialMetrics?: FinancialMetricRecord
  /** 加监控回调 (个股弹窗传入, 有值时渲染 RadioTower 图标) */
  onMonitor?: () => void
  /** 自选状态与操作（传入对应回调时渲染 Star 图标） */
  inWatchlist?: boolean
  onAddToWatchlist?: (groupId: string | null) => void
  onRemoveFromWatchlist?: () => void
  watchlistPending?: boolean
}

/**
 * 精简渲染扩展数据值（信息条专用）。
 * 仍尊重 extDisplay 配置：text=纯文本，tag(默认)=按分隔符拆成小标签 + maxTags 截断。
 * 与自选列表的差异：标签模式无 maxWidth/排列方向，但保留 +N 展开交互。
 */
function renderExtInline(
  val: unknown,
  col: ColumnConfig,
  expanded: boolean,
  onToggle: () => void,
): ReactNode {
  if (val == null || (typeof val === 'number' && Number.isNaN(val))) {
    return <span className="text-muted">—</span>
  }
  if (typeof val === 'number') {
    const displayVal = Number.isInteger(val) ? fmtPrice(val, 0) : fmtPrice(val)
    return <span className="tabular-nums">{displayVal}</span>
  }
  if (typeof val === 'boolean') {
    return <span className={val ? 'text-bull' : 'text-muted'}>{val ? '是' : '否'}</span>
  }
  const str = String(val)
  // 纯文本模式
  if (col.extDisplay?.displayMode === 'text') {
    return <span>{str}</span>
  }
  // 标签模式（默认）：按分隔符拆成小标签
  const sep = col.extDisplay?.separator?.trim() || null
  const tags = sep
    ? str.split(sep).map(s => s.trim()).filter(Boolean)
    : str.split(/[、,，;；\-]/).map(s => s.trim()).filter(Boolean)
  if (tags.length === 0) return <span className="text-muted">—</span>
  // maxTags 截断 + 展开交互：收起时显示前 N 个 + +N，展开时显示全部 + 收起
  const maxTags = col.extDisplay?.maxTags ?? 0
  const hiddenIndices = maxTags > 0 ? col.extDisplay?.hiddenIndices : undefined
  const showAll = maxTags <= 0 || expanded
  const sliced = showAll ? tags : tags.slice(0, maxTags)
  const shown = hiddenIndices?.length ? sliced.filter((_, i) => !hiddenIndices.includes(i)) : sliced
  const overflow = tags.length - shown.length
  return (
    <span className="inline-flex flex-wrap items-center gap-0.5">
      {shown.map((tag, i) => (
        <span key={i} className="inline-block px-1 rounded text-[0.6875rem] leading-tight text-amber-700 bg-amber-500/10 dark:text-amber-300">
          {tag}
        </span>
      ))}
      {!showAll && overflow > 0 && (
        <button
          onClick={onToggle}
          className="inline-block px-1 rounded text-[0.6875rem] leading-tight text-accent bg-accent/10 hover:bg-accent/20 transition-colors"
        >
          +{overflow}
        </button>
      )}
      {showAll && maxTags > 0 && tags.length > maxTags && (
        <button
          onClick={onToggle}
          className="inline-block px-1 rounded text-[0.6875rem] leading-tight text-muted hover:text-foreground transition-colors"
        >
          收起
        </button>
      )}
    </span>
  )
}

export function StockInfoBar({
  symbol,
  name,
  stockInfo,
  rows,
  fields,
  onFieldsChange,
  financialMetrics,
  onMonitor,
  inWatchlist,
  onAddToWatchlist,
  onRemoveFromWatchlist,
  watchlistPending,
}: Props) {
  // 弹窗开关：纯本地状态，与数据/配置无关，放早期 return 之前
  const [customizerOpen, setCustomizerOpen] = useState(false)
  // ext 标签展开状态：按 symbol::colId，切股/切字段时互不干扰
  const [expandedExt, setExpandedExt] = useState<Set<string>>(new Set())

  const toggleExtExpand = (key: string) => {
    setExpandedExt(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  if (rows.length === 0) return null

  const latest = rows[rows.length - 1]
  const prev = rows.length >= 2 ? rows[rows.length - 2] : null
  const close = Number(latest.close)
  const chg = prev ? close - Number(prev.close) : 0
  const chgPct = prev ? chg / Number(prev.close) * 100 : 0
  const isUp = chg >= 0
  const clr = isUp ? BULL : BEAR

  const totalShares = stockInfo?.total_shares
  const floatShares = stockInfo?.float_shares
  const marketCap = totalShares ? close * totalShares : null
  const floatMarketCap = floatShares ? close * floatShares : null
  const turnoverRate = floatShares && latest.volume
    ? (Number(latest.volume) * 100 / floatShares * 100)
    : null

  const displayName = stockInfo?.name ?? name ?? ''
  const extData = stockInfo?.ext ?? {}

  // 财务/股东快照：优先接口快照，其次 useFinancialMetrics 传入的最新一期
  const fin = stockInfo?.financial ?? {}
  const hold = stockInfo?.holders ?? {}
  const fm = financialMetrics as Record<string, number | null | undefined> | undefined
  const revenue = fin.revenue ?? fm?.revenue
  const netIncome = fin.net_income ?? fm?.net_income
  const debtRatio = fin.debt_to_asset_ratio ?? fm?.debt_to_asset_ratio
  const eps = fin.eps_basic ?? fm?.eps_basic
  const bps = fin.bps ?? fm?.bps
  const roe = fin.roe ?? fm?.roe
  const grossMargin = fin.gross_margin ?? fm?.gross_margin
  const netMargin = fin.net_margin ?? fm?.net_margin
  const revenueYoy = fin.revenue_yoy ?? fm?.revenue_yoy
  const netIncomeYoy = fin.net_income_yoy ?? fm?.net_income_yoy

  // 区间位置：口径与 TDX 主图一致，取参数 M（默认 200）根 K 线内的最高/最低
  const tdxWindow = tdxParam(
    normalizeTdxMainConfig((storage.stockTdxMainConfig.get({}) ?? {}) as Record<string, unknown>),
    'M',
    200,
  )
  const statRows = rows.length > tdxWindow ? rows.slice(rows.length - tdxWindow) : rows
  let lowest = Number.POSITIVE_INFINITY
  let highest = 0
  for (const r of statRows) {
    const lo = Number(r.low)
    const hi = Number(r.high)
    if (Number.isFinite(lo) && lo > 0 && lo < lowest) lowest = lo
    if (Number.isFinite(hi) && hi > highest) highest = hi
  }
  const reboundPct = Number.isFinite(lowest) && lowest > 0 ? (close - lowest) / lowest * 100 : null
  const drawdownPct = highest > 0 ? (close - highest) / highest * 100 : null
  // 区间幅度：同一窗口内最低点到最高点的涨幅（TDX 主图 HHV/LLV 口径）
  const rangePct = Number.isFinite(lowest) && lowest > 0 && highest > lowest ? (highest - lowest) / lowest * 100 : null

  // 明日涨停价：按板块规则用最新收盘价换算（四舍五入到分）
  const rate = limitRate(symbol, displayName)
  const limitUpPrice = Math.round(close * (1 + rate / 100) * 100) / 100

  // 按指标 key 计算格式化值，无数据返回 null（渲染时跳过，与原行为一致）。
  // 普通函数：依赖行情值每次 render 都变，useCallback 无收益；且必须定义在早期 return 之后。
  const computeBuiltinValue = (key: string): string | null => {
    switch (key) {
      case 'market_cap':       return marketCap != null ? fmtBigNum(marketCap) : null
      case 'float_market_cap': return floatMarketCap != null ? fmtBigNum(floatMarketCap) : null
      case 'turnover':         return turnoverRate != null ? `${turnoverRate.toFixed(2)}%` : null
      case 'volume':           return latest.volume != null ? fmtVolume(Number(latest.volume)) : null
      case 'amplitude': {
        const prevClose = prev ? Number(prev.close) : null
        if (prevClose == null || prevClose === 0) return null
        const hi = Number(latest.high)
        const lo = Number(latest.low)
        return `${((hi - lo) / prevClose * 100).toFixed(2)}%`
      }
      case 'open': return fmtPrice(Number(latest.open))
      case 'high': return fmtPrice(Number(latest.high))
      case 'low':  return fmtPrice(Number(latest.low))
      // 财务指标：百分比字段存储为百分点(12.3 表示 12.3%)，直接 toFixed(2) + %
      case 'revenue':     return revenue != null ? fmtBigNum(revenue) : null
      case 'net_income':  return netIncome != null ? fmtBigNum(netIncome) : null
      case 'holder_num':  return hold.holder_num != null ? fmtBigNum(hold.holder_num) + '户' : null
      case 'avg_hold':    return hold.avg_hold_num != null ? `${fmtBigNum(hold.avg_hold_num)}股` : null
      case 'limit_up_price': return `${fmtPrice(limitUpPrice)} (${rate}%)`
      case 'rebound':     return reboundPct != null ? `${reboundPct >= 0 ? '+' : ''}${reboundPct.toFixed(2)}%` : null
      case 'drawdown':    return drawdownPct != null ? `${drawdownPct.toFixed(2)}%` : null
      case 'range_pct':   return rangePct != null ? `+${rangePct.toFixed(2)}%` : null
      case 'eps':         return eps != null ? fmtPrice(eps) : null
      case 'bps':         return bps != null ? fmtPrice(bps) : null
      case 'roe':         return roe != null ? `${roe.toFixed(2)}%` : null
      case 'gross_margin':return grossMargin != null ? `${grossMargin.toFixed(2)}%` : null
      case 'net_margin':  return netMargin != null ? `${netMargin.toFixed(2)}%` : null
      case 'debt_ratio':  return debtRatio != null ? `${debtRatio.toFixed(2)}%` : null
      case 'revenue_yoy': return revenueYoy != null ? `${revenueYoy.toFixed(2)}%` : null
      case 'net_income_yoy': return netIncomeYoy != null ? `${netIncomeYoy.toFixed(2)}%` : null
      // PE/PB 后端无此字段，用现价现算（PE 基于最新一期 EPS，非严格 TTM）
      case 'pe_ttm': return eps && eps !== 0 ? fmtPrice(close / eps) : null
      case 'pb': return bps && bps !== 0 ? fmtPrice(close / bps) : null
      default: return null
    }
  }

  const keyToGroup = new Map<string, number>()
  INFO_GROUPS.forEach((g, gi) => g.keys.forEach(k => keyToGroup.set(k, gi)))
  const groupOf = (f: ColumnConfig): number =>
    f.source.type === 'builtin' ? (keyToGroup.get(f.source.key) ?? 99) : 99

  const visibleFields = fields.filter(f => f.visible)
  // 按是否单独显示分组：普通列按指标分组各占一行，standalone 列各自独占整行
  const inlineFields = visibleFields.filter(f => !f.standalone)
  const standaloneFields = visibleFields.filter(f => f.standalone)

  // 普通列按 INFO_GROUPS 分组分行：规模 / 成交 / 行情 / 财务 / 筹码，ext 字段归到「扩展」
  const groupedRows = (() => {
    const buckets: { gi: number; label: string; fields: ColumnConfig[] }[] = []
    for (const f of inlineFields) {
      const gi = groupOf(f)
      let bucket = buckets.find(b => b.gi === gi)
      if (!bucket) {
        bucket = { gi, label: gi === 99 ? '扩展' : (INFO_GROUPS[gi]?.label ?? '其它'), fields: [] }
        buckets.push(bucket)
      }
      bucket.fields.push(f)
    }
    return buckets.sort((a, b) => a.gi - b.gi)
  })()

  // 「筹码」并进「规模」行：两组字段都不长, 合成一行少占一栏高度
  const mergedRows = (() => {
    let rows = groupedRows
    // 筹码并入规模: 一行放得下, 省一行高度给 K 线
    const scale = rows.find(r => r.gi === 0)
    const holder = rows.find(r => r.gi === 4)
    if (scale && holder) {
      const merged = { gi: 0, label: '筹码/规模', fields: [...holder.fields, ...scale.fields] }
      rows = rows.map(r => (r === scale ? merged : r)).filter(r => r !== holder)
    }
    // 行情并入成交: 开高低/涨停价/反弹回撤 与 换手/量/振幅 同属当日盘面数据
    const quote = rows.find(r => r.gi === 2)
    const volume = rows.find(r => r.gi === 1)
    if (quote && volume) {
      const merged = { gi: 2, label: '行情/成交', fields: [...quote.fields, ...volume.fields] }
      rows = rows.map(r => (r === quote ? merged : r)).filter(r => r !== volume)
    }
    return rows
  })()

  // 渲染单个字段（builtin / ext 通用）
  const renderField = (f: ColumnConfig): ReactNode => {
    if (f.source.type === 'ext') {
      const { configId, fieldName } = f.source
      const val = extData[`${configId}__${fieldName}`]
      // 无值的 ext 字段整体跳过（与 builtin 无数据行为一致）
      if (val == null || (typeof val === 'number' && Number.isNaN(val))) return null
      const cellKey = `${symbol}::${f.id}`
      return (
        <span key={f.id} className="inline-flex items-center gap-1.5">
          <span className="text-secondary">{f.label}</span>
          <span className="text-foreground">
            {renderExtInline(val, f, expandedExt.has(cellKey), () => toggleExtExpand(cellKey))}
          </span>
        </span>
      )
    }
    // builtin
    const key = f.source.type === 'builtin' ? f.source.key : ''
    const value = computeBuiltinValue(key)
    if (value == null) return null
    // 涨跌方向染色：反弹/回撤按正负，用 A 股红涨绿跌
    const signed = key === 'rebound' || key === 'drawdown'
    const tone = signed ? (String(value).startsWith('-') ? '#2EBD85' : '#F6465D') : undefined
    return (
      <span
        key={f.id}
        className="whitespace-nowrap"
        title={['rebound', 'drawdown', 'range_pct'].includes(key) ? `按 TDX 主图窗口 M=${tdxWindow} 根K线计算` : undefined}
      >
        <span className="text-secondary">{f.label}</span>{' '}
        <span className="font-medium tabular-nums text-foreground" style={tone ? { color: tone } : undefined}>{value}</span>
      </span>
    )
  }

  return (
    <div className="px-2 pb-3 font-mono text-[0.8125rem] select-none space-y-1.5">
      {/* Row 1: code, name, price, change, change% */}
      <div className="flex items-baseline gap-x-3 flex-wrap">
        <span className="text-foreground font-bold text-base tracking-wide">{symbol}</span>
        <span className="text-foreground font-semibold text-[0.9375rem]">{displayName}</span>
        <span style={{ color: clr }} className="text-xl font-bold tabular-nums">
          {fmtPrice(close)}
        </span>
        <span style={{ color: clr }} className="tabular-nums font-medium">
          {isUp ? '+' : ''}{fmtPrice(chg)}
        </span>
        <span style={{ color: clr }} className="tabular-nums font-medium">
          {isUp ? '+' : ''}{fmtPrice(chgPct)}%
        </span>
        {/* 右侧操作按钮：加自选 + 加监控 + 信息条配置 */}
        <div className="ml-auto self-center flex items-center gap-1">
          {inWatchlist && onRemoveFromWatchlist ? (
            <button
              type="button"
              onClick={onRemoveFromWatchlist}
              disabled={watchlistPending}
              className="rounded-btn p-1 text-[#FACC15] transition-colors cursor-pointer hover:bg-elevated disabled:opacity-50"
              title="移出自选"
              aria-label={`将 ${symbol} 移出自选`}
            >
              <Star className="h-3.5 w-3.5" />
            </button>
          ) : !inWatchlist && onAddToWatchlist ? (
            <WatchlistAddMenu
              onSelect={onAddToWatchlist}
              disabled={watchlistPending}
              triggerClassName="rounded-btn p-1 text-muted transition-colors cursor-pointer hover:bg-elevated hover:text-foreground disabled:opacity-50"
              ariaLabel={`将 ${symbol} 加入自选`}
            >
              <Star className="h-3.5 w-3.5" />
            </WatchlistAddMenu>
          ) : null}
          {onMonitor && (
            <button
              onClick={onMonitor}
              className="p-1 rounded-btn text-amber-400 hover:bg-amber-400/10 transition-colors cursor-pointer"
              title="加监控"
            >
              <RadioTower className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            onClick={() => setCustomizerOpen(true)}
            className="p-1 rounded-btn text-muted hover:text-foreground hover:bg-elevated transition-colors"
            title="自定义信息条"
          >
            <Settings2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 指标分组分行：每组一行，组名做左侧标签，方便扫读 */}
      {mergedRows.map(row => (
        <div key={row.gi} className="flex items-start gap-2 rounded-md bg-elevated/30 px-1.5 py-1">
          <span className="mt-px shrink-0 rounded bg-elevated px-1.5 py-0.5 text-[0.625rem] leading-tight text-secondary">
            {row.label}
          </span>
          <div className={`flex flex-wrap items-center gap-x-5 gap-y-1.5 leading-relaxed ${
            // 基本面(财务/扩展)字段多且长, 字号略小, 一行能放下更多
            row.gi === 3 || row.gi === 99 ? 'text-[0.75rem]' : 'text-[0.8125rem]'
          }`}>
            {row.fields.map(f => renderField(f))}
          </div>
        </div>
      ))}

      {/* 单独显示的指标：各占一行 */}
      {standaloneFields.map(f => {
        const node = renderField(f)
        if (node == null) return null
        return (
          <div key={f.id} className="flex items-center gap-x-4 text-[0.8125rem] flex-wrap text-muted">
            {node}
          </div>
        )
      })}

      <ListColumnCustomizer
        columns={fields}
        groups={INFO_GROUPS}
        onChange={onFieldsChange}
        open={customizerOpen}
        onClose={() => setCustomizerOpen(false)}
        title="信息条指标"
        builtinSectionLabel="可选指标"
        extColumnAlign="left"
        showStandaloneToggle
      />
    </div>
  )
}
