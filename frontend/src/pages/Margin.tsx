/**
 * 两融数据页 — 沪深两市融资融券余额趋势 + 个股两融排行/查询。
 *
 * 数据来源: /api/margin (东方财富公开接口, 后端 eastmoney_margin 落盘缓存 6h)。
 * 市场合计 RPTA_RZRQ_LSHJ (4000+ 交易日), 个股 RPTA_WEB_RZRQ_GGMX 最近交易日。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as echarts from 'echarts'
import { scaleFonts, useChartScale } from '../lib/chart-font-scale'
import { Loader2, RefreshCw, TrendingUp, TrendingDown, Search, Landmark, Activity } from 'lucide-react'
import { api, type MarginStockRow } from '@/lib/api'
import { PageHeader } from '@/components/PageHeader'
import { useChartTheme } from '@/lib/theme'
import { toast } from '@/components/Toast'
import { cn } from '@/lib/cn'
import { fmtBigNum } from '@/lib/format'

const RANGES = [
  { key: 60, label: '60日' },
  { key: 120, label: '120日' },
  { key: 250, label: '1年' },
  { key: 500, label: '2年' },
] as const

function fmtYi(v: number | null | undefined, digits = 2): string {
  if (v == null || Number.isNaN(v)) return '—'
  return `${(v / 1e8).toFixed(digits)} 亿`
}

function fmtChg(v: number | null | undefined): { text: string; up: boolean | null } {
  if (v == null || Number.isNaN(v)) return { text: '—', up: null }
  const yi = v / 1e8
  return { text: `${yi > 0 ? '+' : ''}${yi.toFixed(2)} 亿`, up: yi >= 0 }
}

function StatCard({
  label, value, sub, icon: Icon, accent,
}: {
  label: string
  value: string
  sub?: React.ReactNode
  icon: typeof Landmark
  accent?: 'up' | 'down' | 'neutral'
}) {
  return (
    <div className="rounded-card border border-border bg-surface/70 p-4">
      <div className="flex items-center gap-2 text-xs text-muted">
        <Icon className="h-3.5 w-3.5" />
        {label}
      </div>
      <div className="mt-2 font-mono text-xl font-semibold tracking-tight">{value}</div>
      {sub && (
        <div
          className={cn(
            'mt-1 text-xs',
            accent === 'up' && 'text-danger',
            accent === 'down' && 'text-success',
            accent === 'neutral' && 'text-muted',
          )}
        >
          {sub}
        </div>
      )}
    </div>
  )
}

export function Margin() {
  const ct = useChartTheme()
  const fontScale = useChartScale()
  const qc = useQueryClient()
  const [days, setDays] = useState<number>(120)
  const [keyword, setKeyword] = useState('')
  const [querySymbol, setQuerySymbol] = useState<string | null>(null)

  const market = useQuery({
    queryKey: ['margin-market', days],
    queryFn: () => api.marginMarket(days),
    staleTime: 5 * 60 * 1000,
  })
  const stock = useQuery({
    queryKey: ['margin-stock', querySymbol],
    queryFn: () => api.marginStock(querySymbol ?? undefined, querySymbol ? 20 : 20),
    staleTime: 5 * 60 * 1000,
  })
  const refreshing = useRef(false)
  const [busy, setBusy] = useState(false)

  const doRefresh = useCallback(async () => {
    if (refreshing.current) return
    refreshing.current = true
    setBusy(true)
    try {
      const r = await api.marginRefresh()
      toast(`两融数据已更新 (市场 ${r.market} 条 / 个股 ${r.stock} 条)`, 'success')
      qc.invalidateQueries({ queryKey: ['margin-market'] })
      qc.invalidateQueries({ queryKey: ['margin-stock'] })
    } catch (e) {
      toast(`刷新失败: ${(e as Error).message}`, 'error')
    } finally {
      refreshing.current = false
      setBusy(false)
    }
  }, [qc])

  const latest = market.data?.latest
  const rows = market.data?.rows ?? []
  const totalChg = latest?.total_change ?? null
  const chg = fmtChg(totalChg)

  const chartRef = useRef<HTMLDivElement>(null)
  const chartIns = useRef<echarts.ECharts | null>(null)

  useEffect(() => {
    if (!chartRef.current) return
    if (!chartIns.current) {
      chartIns.current = echarts.init(chartRef.current, undefined, { renderer: 'canvas' })
    }
    const inst = chartIns.current
    const dates = rows.map(r => r.date)
    const options: echarts.EChartsOption = {
      backgroundColor: 'transparent',
      grid: { left: 64, right: 34, top: 34, bottom: 44 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: ct.tooltipBg,
        borderColor: ct.tooltipBorder,
        textStyle: { color: ct.tooltipText, fontSize: 12 },
        valueFormatter: (v: unknown) => `${(Number(v as number) / 1e8).toFixed(2)} 亿`,
      },
      legend: {
        top: 0, right: 8, itemWidth: 10, itemHeight: 10,
        textStyle: { color: ct.text, fontSize: 11 },
      },
      xAxis: {
        type: 'category',
        data: dates,
        axisLine: { lineStyle: { color: ct.border } },
        axisLabel: { color: ct.text, fontSize: 10, hideOverlap: true },
        axisTick: { show: false },
      },
      yAxis: [
        {
          type: 'value',
          name: '两融余额(亿)',
          nameTextStyle: { color: ct.text, fontSize: 10 },
          axisLabel: { color: ct.text, fontSize: 10, formatter: (v: number) => (v / 1e8).toFixed(0) },
          splitLine: { lineStyle: { color: ct.grid } },
        },
        {
          type: 'value',
          name: '融资余额占比(%)',
          nameTextStyle: { color: ct.text, fontSize: 10 },
          axisLabel: { color: ct.text, fontSize: 10, formatter: (v: number) => `${v.toFixed(1)}%` },
          splitLine: { show: false },
        },
      ],
      dataZoom: days > 120 ? [{ type: 'inside', xAxisIndex: 0 }] : [],
      series: [
        {
          name: '两融余额',
          type: 'line',
          yAxisIndex: 0,
          data: rows.map(r => r.total_balance),
          showSymbol: false,
          lineStyle: { width: 2, color: '#3B82F6' },
          areaStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(59,130,246,0.28)' },
              { offset: 1, color: 'rgba(59,130,246,0.02)' },
            ]),
          },
        },
        {
          name: '融资余额',
          type: 'line',
          yAxisIndex: 0,
          data: rows.map(r => r.rz_balance),
          showSymbol: false,
          lineStyle: { width: 1.4, color: '#F59E0B' },
        },
        {
          name: '融券余额',
          type: 'line',
          yAxisIndex: 0,
          data: rows.map(r => r.rq_balance),
          showSymbol: false,
          lineStyle: { width: 1.2, color: '#A1A1AA', type: 'dashed' },
        },
        {
          name: '融资余额/流通市值',
          type: 'line',
          yAxisIndex: 1,
          data: rows.map(r => r.rz_pct_float_mv),
          showSymbol: false,
          lineStyle: { width: 1.2, color: '#22C55E', type: 'dotted' },
        },
      ],
    }
    inst.setOption(scaleFonts(options), true)
    const onResize = () => inst.resize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [rows, days, ct, fontScale])

  const stockRows: MarginStockRow[] = stock.data?.rows ?? []
  const top = useMemo(
    () => (querySymbol ? stockRows : stockRows.slice(0, 20)),
    [stockRows, querySymbol],
  )

  const submitSearch = () => {
    const raw = keyword.trim().toUpperCase()
    if (!raw) {
      setQuerySymbol(null)
      return
    }
    // 601318 → 601318.SH; 000001 → 000001.SZ; 920xxx → .BJ
    if (/^\d{6}$/.test(raw)) {
      if (raw.startsWith('6')) setQuerySymbol(`${raw}.SH`)
      else if (raw.startsWith('0') || raw.startsWith('3')) setQuerySymbol(`${raw}.SZ`)
      else setQuerySymbol(`${raw}.BJ`)
    } else {
      setQuerySymbol(raw)
    }
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        title="两融数据"
        subtitle={market.data?.range ? `${market.data.range.start} ~ ${market.data.range.end}` : undefined}
        right={
          <div className="flex items-center gap-2">
            <div className="flex items-center rounded-btn border border-border overflow-hidden">
              {RANGES.map(r => (
                <button
                  key={r.key}
                  onClick={() => setDays(r.key)}
                  className={cn(
                    'px-2.5 py-1 text-xs transition-colors',
                    days === r.key ? 'bg-elevated text-foreground' : 'text-muted hover:text-foreground',
                  )}
                >
                  {r.label}
                </button>
              ))}
            </div>
            <button
              onClick={doRefresh}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-btn border border-border px-2.5 py-1 text-xs text-muted transition-colors hover:text-foreground disabled:opacity-60"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              刷新
            </button>
          </div>
        }
      />

      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
        {(market.isLoading || stock.isLoading) && (
          <div className="flex items-center gap-2 text-xs text-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> 加载中…
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            label="两融余额"
            icon={Landmark}
            value={fmtYi(latest?.total_balance)}
            sub={
              chg.up != null ? (
                <span className={chg.up ? 'text-danger' : 'text-success'}>
                  {chg.up ? <TrendingUp className="inline h-3 w-3" /> : <TrendingDown className="inline h-3 w-3" />}{' '}
                  {chg.text} 较前一日
                </span>
              ) : '—'
            }
          />
          <StatCard label="融资余额" icon={TrendingUp} value={fmtYi(latest?.rz_balance)} sub={<span className="text-muted">占比 {latest?.rz_pct_float_mv?.toFixed(2) ?? '—'}% 流通市值</span>} />
          <StatCard label="融券余额" icon={TrendingDown} value={fmtYi(latest?.rq_balance)} sub={<span className="text-muted">做空余额</span>} />
          <StatCard
            label="当日融资买入 / 偿还"
            icon={Activity}
            value={fmtYi(latest?.rz_buy)}
            sub={<span className="text-muted">偿还 {fmtYi(latest?.rz_repay)}</span>}
          />
        </div>

        <section className="rounded-card border border-border bg-surface/70 p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold">余额趋势</h2>
            <span className="text-[0.6875rem] text-muted">左轴: 余额 · 右轴: 融资余额/流通市值</span>
          </div>
          <div ref={chartRef} style={{ height: 340 }} />
        </section>

        <section className="rounded-card border border-border bg-surface/70 p-3">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">
              个股两融
              <span className="ml-2 text-[0.6875rem] font-normal text-muted">
                {stock.data?.date ? `${stock.data.date} 数据` : ''}
              </span>
            </h2>
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1.5 rounded-btn border border-border px-2 py-1">
                <Search className="h-3.5 w-3.5 text-muted" />
                <input
                  value={keyword}
                  onChange={e => setKeyword(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && submitSearch()}
                  placeholder="代码 / 600519.SH"
                  className="w-36 bg-transparent text-xs outline-none placeholder:text-muted"
                />
              </div>
              <button
                onClick={submitSearch}
                className="rounded-btn border border-border px-2.5 py-1 text-xs text-muted hover:text-foreground"
              >
                查询
              </button>
              {querySymbol && (
                <button
                  onClick={() => { setQuerySymbol(null); setKeyword('') }}
                  className="rounded-btn border border-border px-2.5 py-1 text-xs text-muted hover:text-foreground"
                >
                  返回排行
                </button>
              )}
            </div>
          </div>

          {top.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted">
              {stock.isLoading ? '加载中…' : querySymbol ? '该标的暂未进入两融名单' : '暂无数据'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border text-left text-muted">
                    <th className="py-2 pr-3 font-medium">代码</th>
                    <th className="py-2 pr-3 font-medium">名称</th>
                    <th className="py-2 pr-3 text-right font-medium">融资余额</th>
                    <th className="py-2 pr-3 text-right font-medium">融券余额</th>
                    <th className="py-2 pr-3 text-right font-medium">两融余额</th>
                    <th className="py-2 pr-3 text-right font-medium">融资占流通市值</th>
                    <th className="py-2 pr-3 text-right font-medium">收盘</th>
                    <th className="py-2 text-right font-medium">涨跌幅</th>
                  </tr>
                </thead>
                <tbody>
                  {top.map(r => {
                    const cp = r.change_pct
                    return (
                      <tr key={r.symbol} className="border-b border-border/60 last:border-0">
                        <td className="py-2 pr-3 font-mono text-muted">{r.symbol}</td>
                        <td className="py-2 pr-3">{r.name}</td>
                        <td className="py-2 pr-3 text-right font-mono">{fmtBigNum(r.rz_balance)}</td>
                        <td className="py-2 pr-3 text-right font-mono text-muted">{fmtBigNum(r.rq_balance)}</td>
                        <td className="py-2 pr-3 text-right font-mono">{fmtBigNum(r.total_balance)}</td>
                        <td className="py-2 pr-3 text-right font-mono text-muted">
                          {r.rz_pct_float_mv != null ? `${r.rz_pct_float_mv.toFixed(2)}%` : '—'}
                        </td>
                        <td className="py-2 pr-3 text-right font-mono">{r.close ?? '—'}</td>
                        <td
                          className={cn(
                            'py-2 text-right font-mono',
                            cp == null ? 'text-muted' : cp >= 0 ? 'text-danger' : 'text-success',
                          )}
                        >
                          {cp == null ? '—' : `${cp > 0 ? '+' : ''}${cp.toFixed(2)}%`}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
