import { useEffect, useRef, useCallback, useMemo, useState } from 'react'
import { chartTheme, getTheme, useTheme } from '@/lib/theme'
import { SC } from '@/lib/chartSeries'
import * as echarts from 'echarts'
import { scaleFonts, scalePxHtml, useChartScale } from '../lib/chart-font-scale'
import type { ECharts, EChartsOption } from 'echarts'
import { TDX_MAIN_KEY, hasTdxMainData, tdxMainLines, tdxParam, type TdxMainConfig } from '@/custom/tdx-main/overlay'

export interface OHLC {
  date: string
  open: number
  high: number
  low: number
  close: number
  volume?: number
  ma5?: number | null
  ma10?: number | null
  ma20?: number | null
  ma60?: number | null
  macd_dif?: number | null
  macd_dea?: number | null
  macd_hist?: number | null
  rsi_6?: number | null
  rsi_14?: number | null
  rsi_24?: number | null
  kdj_k?: number | null
  kdj_d?: number | null
  kdj_j?: number | null
  boll_upper?: number | null
  boll_lower?: number | null
  /** 筹码成本线 COST(50)，后端按换手率衰减模型逐日算出；缺失时前端用近似值兜底 */
  cost50?: number | null
  /** 当日是否涨停 (后端 signal_limit_up)，为 true 时该根蜡烛用黄色绘制 */
  limitUp?: boolean
  /** 控盘副图: 双 EMA9 的一阶变化率 (×1000), 由 lib/kpIndicator 预计算 */
  kp?: number | null
  /** 控盘当日颜色档位: weak(白) / rising(红) / falling(黄) / strong(品红) */
  kpState?: 'weak' | 'rising' | 'falling' | 'strong' | null
  /** 控盘由负转正 (绿色脉冲标记) */
  kpStart?: boolean | null
}

export interface ChipLevel {
  /** 价位 (元) */
  price: number
  /** 该价位持仓占总筹码的百分比 0~100 */
  pct: number
}

/** 右侧筹码分布数据 (来自 GET /api/kline/chips) */
export interface ChipDistribution {
  date?: string | null
  min?: number
  max?: number
  levels: ChipLevel[]
  peak_price?: number
  peak_pct?: number
  /** 最新收盘价, 用于区分获利盘/套牢盘着色 */
  close?: number | null
  /** 获利盘占比 (筹码在现价下方的比例) */
  profit_ratio?: number | null
  cost5?: number | null
  cost50?: number | null
  cost95?: number | null
  /** 平均成本 (与 cost50 同源) */
  avg_cost?: number | null
  /** 90% 筹码价格区间与集中度 (0~1) */
  percent90?: ChipPercentBand
  /** 70% 筹码价格区间与集中度 (0~1) */
  percent70?: ChipPercentBand
}

/** F10 轻量快照 (来自 /api/kline/f10) */
export interface F10Snapshot {
  symbol?: string
  main_business?: string | null
  business_scope?: string | null
  holders_date?: string
  holders?: {
    rank: number | null
    name: string
    type?: string | null
    hold_num: number | null
    ratio: number | null
    change?: string | null
    change_ratio: number | null
  }[]
  revenue?: {
    report: string
    date: string
    total_income: number | null
    by_product: { name: string; income: number | null; ratio: number | null; gross: number | null }[]
    by_industry: { name: string; income: number | null; ratio: number | null; gross: number | null }[]
    by_region: { name: string; income: number | null; ratio: number | null; gross: number | null }[]
  } | null
}

/** 筹码价格区间统计: range=[低价, 高价], concentration=(高-低)/(高+低) */
export interface ChipPercentBand {
  range: [number, number]
  concentration: number
}

/** 筹码区间口径 */
export type ChipPercentKey = '90' | '70'

export interface ChartMarker {
  date: string
  kind: 'buy' | 'sell' | 'neutral'
  label?: string
  /** 若为 true，标记放在蜡烛上方（如涨停连板标签）。 */
  above?: boolean
  /** 自定义标签颜色，覆盖默认的 kind 对应色。 */
  color?: string
}

export interface ChartRange {
  start: string
  end: string
  label?: string
  color?: string
}

export interface ChartPriceLine {
  value: number
  label?: string
  color?: string
  start?: string
  end?: string
}

export interface StockInfo {
  name?: string
  total_shares?: number
  float_shares?: number
  /** 扩展数据（key: configId__fieldName），来自 klineDaily 的 ext_columns */
  ext?: Record<string, unknown>
}

export interface VolumeCompareConfig {
  enabled: boolean
  days: number
}

interface SubChartContext {
  compact: boolean
  volumeCompare: VolumeCompareConfig
  /** 真实K线的根数; 索引 >= 该值即为追加在末尾的预测(虚拟)段 */
  realCount: number
}

/** 子图定义 */
export interface SubChartDef {
  key: string
  label: string
  /** 子图固定高度 px */
  height: number
  /** 构建 series 数组 */
  buildSeries: (data: OHLC[], context: SubChartContext) => any[]
  /** 构建信息栏文字 (当前数据行 -> 显示内容) */
  buildInfo: (d: OHLC | null) => { label: string; color: string; value: string }[]
  /** Y 轴特殊配置 */
  yAxisConfig?: Record<string, any>
}

// ===== 成交量 N 日均量 =====
function volMaN(data: OHLC[], n: number): (number | null)[] {
  const result: (number | null)[] = []
  for (let i = 0; i < data.length; i++) {
    if (i < n - 1) { result.push(null); continue }
    let sum = 0
    for (let j = i - n + 1; j <= i; j++) sum += data[j].volume ?? 0
    result.push(sum / n)
  }
  return result
}

function fmtVol(v: number | null | undefined): string {
  if (v == null) return '—'
  if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿'
  if (v >= 1e4) return (v / 1e4).toFixed(0) + '万'
  return v.toFixed(0)
}

function volumeRatioAt(data: OHLC[], index: number, days: number): number | null {
  const window = Math.max(1, Math.min(20, Math.round(days)))
  if (index < window) return null
  let sum = 0
  for (let offset = 1; offset <= window; offset++) {
    const volume = data[index - offset]?.volume
    if (volume == null || !Number.isFinite(volume)) return null
    sum += volume
  }
  const average = sum / window
  const current = data[index]?.volume
  if (current == null || !Number.isFinite(current) || average <= 0) return null
  return current / average
}

function fmtVolumeRatio(value: number | null, digits = 2): string {
  return value == null ? '—' : `${value.toFixed(digits)}x`
}

/** 追加在真实 K 线之后的「预测涨停」K 线 */
export interface ProjectionBar {
  /** x 轴类目名, 如 "预测1" */
  label: string
  open: number
  high: number
  low: number
  close: number
  /** 预测的涨停幅度, 仅用于 tooltip 展示 */
  limitPct?: number
  /** 虚拟成交量(手): 纯示意值, 副图用半透明柱表示 */
  volume?: number
  /** 标记为虚拟数据, 渲染时与真实数据区分 */
  virtual?: boolean
}

export const SUB_CHARTS: SubChartDef[] = [
  {
    key: 'vol',
    label: '成交量',
    height: 84,
    yAxisConfig: { min: 0 },
    buildSeries: (data, context) => {
      const ma5Data = volMaN(data, 5)
      const ma10Data = volMaN(data, 10)
      const compareDays = context.volumeCompare.days
      // 近 300 个真实交易日内的最高成交量: 用虚线空心框套在最新一根量柱上做参考
      const realCount = Math.min(context.realCount, data.length)
      const lookbackStart = Math.max(0, realCount - 300)
      let maxVol300 = 0
      for (let i = lookbackStart; i < realCount; i++) {
        const v = data[i]?.volume
        if (typeof v === 'number' && Number.isFinite(v) && v > maxVol300) maxVol300 = v
      }
      const lastRealIdx = realCount - 1
      return [
        {
          name: '成交量',
          type: 'bar',
          data: data.map((d, index) => {
            const virtual = index >= context.realCount
            const ratio = virtual ? null : volumeRatioAt(data, index, compareDays)
            const up = d.close >= d.open
            return {
              value: d.volume ?? 0,
              volumeRatioLabel: ratio == null ? '' : fmtVolumeRatio(ratio, 1),
              itemStyle: virtual
                // 预测段: 半透明 + 细边框, 一眼能看出是虚拟量
                ? {
                    color: up ? 'rgba(240,68,56,0.28)' : 'rgba(18,183,106,0.28)',
                    borderColor: up ? 'rgba(240,68,56,0.55)' : 'rgba(18,183,106,0.55)',
                    borderWidth: 1, borderType: 'dashed',
                  }
                : {
                    color: up ? SC().volUp : SC().volDown,
                    borderColor: up ? SC().bullBorder : SC().bearBorder,
                    borderWidth: 0,
                  },
            }
          }),
          barWidth: '60%',
          label: {
            show: context.volumeCompare.enabled && !context.compact,
            position: 'top',
            distance: 2,
            color: CT().text,
            fontSize: 8,
            fontFamily: 'JetBrains Mono, monospace',
            formatter: (params: any) => params.data?.volumeRatioLabel ?? '',
          },
          labelLayout: { hideOverlap: true },
          animation: false,
        },
        {
          name: '300日天量',
          type: 'bar',
          data: data.map((_d, i) => (i === lastRealIdx && maxVol300 > 0 ? maxVol300 : null)),
          barWidth: '74%',
          barGap: '-100%',
          silent: true,
          animation: false,
          z: 6,
          itemStyle: {
            color: 'transparent',
            borderColor: '#94A3B8',
            borderWidth: 1,
            borderType: 'dashed',
            opacity: 0.95,
          },
        },
        {
          name: 'VOL5',
          type: 'line',
          data: ma5Data,
          smooth: true, symbol: 'none', animation: false,
          lineStyle: { width: 1, color: SC().volMa5 },
          itemStyle: { color: SC().volMa5 },
        },
        {
          name: 'VOL10',
          type: 'line',
          data: ma10Data,
          smooth: true, symbol: 'none', animation: false,
          lineStyle: { width: 1, color: SC().volMa10 },
          itemStyle: { color: SC().volMa10 },
        },
      ]
    },
    buildInfo: (d) => {
      if (!d) return []
      return [
        { label: '量', color: d.close >= d.open ? '#C74040' : '#2D9B65', value: fmtVol(d.volume) },
      ]
    },
  },
  {
    key: 'macd',
    label: 'MACD',
    height: 72,
    buildSeries: (data) => [
      {
        name: 'DIF',
        type: 'line',
        data: data.map(d => d.macd_dif != null ? Number(d.macd_dif) : '-'),
        smooth: true, symbol: 'none', animation: false,
        lineStyle: { width: 1, color: SC().yellow },
        itemStyle: { color: SC().yellow },
      },
      {
        name: 'DEA',
        type: 'line',
        data: data.map(d => d.macd_dea != null ? Number(d.macd_dea) : '-'),
        smooth: true, symbol: 'none', animation: false,
        lineStyle: { width: 1, color: '#8B5CF6' },
        itemStyle: { color: '#8B5CF6' },
      },
      {
        name: 'MACD',
        type: 'bar',
        data: data.map(d => {
          const v = d.macd_hist
          if (v == null) return '-'
          return {
            value: Number(v),
            itemStyle: { color: Number(v) >= 0 ? 'rgba(240,68,56,0.6)' : 'rgba(18,183,106,0.6)' },
          }
        }),
        barWidth: '40%',
        animation: false,
      },
    ],
    buildInfo: (d) => {
      if (!d) return []
      return [
        { label: 'DIF', color: SC().yellow, value: d.macd_dif != null ? d.macd_dif.toFixed(3) : '—' },
        { label: 'DEA', color: '#8B5CF6', value: d.macd_dea != null ? d.macd_dea.toFixed(3) : '—' },
        { label: 'MACD', color: d.macd_hist != null && d.macd_hist >= 0 ? '#C74040' : '#2D9B65', value: d.macd_hist != null ? d.macd_hist.toFixed(3) : '—' },
      ]
    },
  },
  {
    key: 'rsi',
    label: 'RSI',
    height: 72,
    yAxisConfig: { min: 0, max: 100 },
    buildSeries: (data) => [
      {
        name: 'RSI6',
        type: 'line',
        data: data.map(d => d.rsi_6 != null ? Number(d.rsi_6) : '-'),
        smooth: true, symbol: 'none', animation: false,
        lineStyle: { width: 1, color: SC().yellow },
        itemStyle: { color: SC().yellow },
      },
      {
        name: 'RSI14',
        type: 'line',
        data: data.map(d => d.rsi_14 != null ? Number(d.rsi_14) : '-'),
        smooth: true, symbol: 'none', animation: false,
        lineStyle: { width: 1, color: '#3B82F6' },
        itemStyle: { color: '#3B82F6' },
      },
      {
        name: 'RSI24',
        type: 'line',
        data: data.map(d => d.rsi_24 != null ? Number(d.rsi_24) : '-'),
        smooth: true, symbol: 'none', animation: false,
        lineStyle: { width: 1, color: '#8B5CF6' },
        itemStyle: { color: '#8B5CF6' },
      },
    ],
    buildInfo: (d) => {
      if (!d) return []
      return [
        { label: 'RSI6', color: SC().yellow, value: d.rsi_6 != null ? d.rsi_6.toFixed(1) : '—' },
        { label: 'RSI14', color: '#3B82F6', value: d.rsi_14 != null ? d.rsi_14.toFixed(1) : '—' },
        { label: 'RSI24', color: '#8B5CF6', value: d.rsi_24 != null ? d.rsi_24.toFixed(1) : '—' },
      ]
    },
  },
  {
    key: 'kdj',
    label: 'KDJ',
    height: 72,
    buildSeries: (data) => [
      {
        name: 'K',
        type: 'line',
        data: data.map(d => d.kdj_k != null ? Number(d.kdj_k) : '-'),
        smooth: true, symbol: 'none', animation: false,
        lineStyle: { width: 1, color: SC().yellow },
        itemStyle: { color: SC().yellow },
      },
      {
        name: 'D',
        type: 'line',
        data: data.map(d => d.kdj_d != null ? Number(d.kdj_d) : '-'),
        smooth: true, symbol: 'none', animation: false,
        lineStyle: { width: 1, color: '#3B82F6' },
        itemStyle: { color: '#3B82F6' },
      },
      {
        name: 'J',
        type: 'line',
        data: data.map(d => d.kdj_j != null ? Number(d.kdj_j) : '-'),
        smooth: true, symbol: 'none', animation: false,
        lineStyle: { width: 1, color: '#8B5CF6' },
        itemStyle: { color: '#8B5CF6' },
      },
    ],
    buildInfo: (d) => {
      if (!d) return []
      return [
        { label: 'K', color: SC().yellow, value: d.kdj_k != null ? d.kdj_k.toFixed(1) : '—' },
        { label: 'D', color: '#3B82F6', value: d.kdj_d != null ? d.kdj_d.toFixed(1) : '—' },
        { label: 'J', color: '#8B5CF6', value: d.kdj_j != null ? d.kdj_j.toFixed(1) : '—' },
      ]
    },
  },
  {
    key: 'boll',
    label: 'BOLL',
    height: 72,
    yAxisConfig: { scale: true },
    buildSeries: (data) => {
      const bollLine = (key: 'boll_upper' | 'ma20' | 'boll_lower', color: string, name: string) => ({
        name,
        type: 'line',
        data: data.map(d => (d[key] != null ? Number(d[key]) : '-')),
        smooth: true, symbol: 'none', animation: false,
        lineStyle: { width: 1, color }, itemStyle: { color },
      })
      return [
        bollLine('boll_upper', '#E879F9', '上轨'),
        bollLine('ma20', '#9CA3AF', '中轨'),
        bollLine('boll_lower', '#E879F9', '下轨'),
      ]
    },
    buildInfo: (d) => {
      if (!d) return []
      return [
        { label: '上', color: '#E879F9', value: d.boll_upper != null ? Number(d.boll_upper).toFixed(2) : '—' },
        { label: '中', color: '#9CA3AF', value: d.ma20 != null ? Number(d.ma20).toFixed(2) : '—' },
        { label: '下', color: '#E879F9', value: d.boll_lower != null ? Number(d.boll_lower).toFixed(2) : '—' },
      ]
    },
  },
  {
    // 通达信「控盘」: 白=无庄 / 红=有庄加强 / 黄=控盘回落 / 品红=高度控盘, 绿标=由负转正
    key: 'kp',
    label: '控盘',
    height: 74,
    yAxisConfig: { scale: true },
    buildSeries: (data) => {
      const dark = getTheme() === 'dark'
      const colors: Record<string, string> = {
        weak: dark ? '#E5E7EB' : '#94A3B8',
        rising: SC().bull,
        falling: SC().yellow,
        strong: dark ? '#E040FB' : '#C026D3',
      }
      return [
        {
          name: '控盘',
          type: 'bar',
          barWidth: '62%',
          animation: false,
          data: data.map((d) => ({
            value: d.kp == null ? null : Number(d.kp),
            itemStyle: { color: d.kp == null ? 'transparent' : colors[d.kpState ?? 'weak'] },
          })),
        },
        {
          name: '开始控盘',
          type: 'scatter',
          data: data.map(d => (d.kpStart ? { value: [d.date, 0] } : null)).filter(Boolean),
          symbol: 'rect',
          symbolSize: [2, 7],
          itemStyle: { color: '#2E7D32' },
          silent: true,
          animation: false,
          z: 6,
        },
      ]
    },
    buildInfo: (d) => {
      if (!d || d.kp == null) return []
      const dark = getTheme() === 'dark'
      const color = d.kpState === 'weak' ? (dark ? '#E5E7EB' : '#94A3B8')
        : d.kpState === 'falling' ? SC().yellow
          : d.kpState === 'strong' ? (dark ? '#E040FB' : '#C026D3')
            : SC().bull
      return [{ label: '控盘', color, value: Number(d.kp).toFixed(1) }]
    },
  },
]

/** 向后兼容的 INDICATORS 导出 (不含 vol) */
export const INDICATORS = SUB_CHARTS.filter(s => s.key !== 'vol')

/** 主图叠加指标 (画在 K 线上方, 不占副图空间) */
export const OVERLAY_INDICATORS: { key: string; label: string }[] = [
  { key: TDX_MAIN_KEY, label: 'TDX主图' },
]

/** 用户粘贴的通达信公式, 后端求值后按日期对齐送到主图 */
export interface FormulaLine {
  name: string
  color?: string | null
  style?: string
  width?: number
  values: (number | null)[]
}

export interface FormulaOverlay {
  lines: FormulaLine[]
  markers: { index: number; text: string; price?: number | null }[]
  warnings?: string[]
}

interface Props {
  data: OHLC[]
  markers?: ChartMarker[]
  ranges?: ChartRange[]
  priceLines?: ChartPriceLine[]
  height?: number
  showMA?: boolean
  showInfoBar?: boolean
  showMarkers?: boolean
  onToggleMarkers?: () => void
  stockInfo?: StockInfo
  symbol?: string
  linkedPrice?: number | null
  onDateClick?: (date: string) => void
  /** 十字光标切到某根K线时回调该日期, 供外部按日期拉取筹码分布 */
  onHoverDate?: (date: string) => void
  onPriceDoubleClick?: (price: number, currentPrice: number) => void
  /** 默认可见蜡烛根数, 默认 60 */
  visibleBars?: number
  /** 已激活的子图 key 列表 (含 vol, 按点击顺序) */
  activeIndicators?: string[]
  /** F10 快照: 主营业务 / 主营构成 / 十大流通股东 (右侧空白区展示) */
  f10?: F10Snapshot
  /** 右侧筹码分布 (传入即绘制, 为空时不占位) */
  chips?: ChipDistribution
  /** 筹码区间口径: 90% 或 70% (右侧信息卡切换) */
  chipBand?: ChipPercentKey
  onChipBandChange?: (band: ChipPercentKey) => void
  /** 成交量柱相对前 N 个交易日均量的显示设置 */
  volumeCompare?: VolumeCompareConfig
  /** 追加在最后一根真实K线之后的「预测涨停」K线 */
  projection?: ProjectionBar[]
  /** 副图槽位切换: (当前 key, 目标 key) => 交换两个副图 */
  onSwapSub?: (fromKey: string, toKey: string) => void
  /** 通达信公式主图 (用户粘贴公式, 后端求值, 值已按 data 对齐) */
  formulaOverlay?: FormulaOverlay
  tdxConfig?: TdxMainConfig
}

// 序列颜色 (双主题通用); 画布轴/网格/文字等主题相关色走 CT() 动态取
const THEME = {
  bull: '#C74040',
  bear: '#2D9B65',
  bullAlpha: 'rgba(240,68,56,0.7)',
  bearAlpha: 'rgba(18,183,106,0.7)',
  ma5: '#A1A1AA',
  ma10: '#3B82F6',
  ma20: '#F97316',
  ma60: '#8B5CF6',
  bg: 'transparent',
}

/** 当前主题的图表调色板 (buildOption/信息栏在渲染时调用; 主题切换由组件 effect 触发重建)。 */
const CT = () => chartTheme(getTheme())

/** 可见蜡烛超过此数量时，涨停/炸板标签切换为小圆点。 */
const COMPACT_THRESHOLD = 60

/** 子图上方信息栏高度 (px) */
const INFO_BAR_H = 20
/** 子图之间的间距 (px) */
const SUB_GAP_PX = 4
/** 右侧筹码信息卡宽度占比 */
function buildSubInfoGraphics(
  data: OHLC[],
  infoIdx: number,
  activeIndicators: string[],
  subStartTop: number,
  volumeCompare: VolumeCompareConfig,
): any[] {
  const d = infoIdx >= 0 && infoIdx < data.length ? data[infoIdx] : null
  const graphics: any[] = []
  let curTop = subStartTop

  activeIndicators.forEach((key) => {
    const def = SUB_CHARTS.find(s => s.key === key)
    if (!def) return

    const items = def.buildInfo(d)
    if (def.key === 'vol' && d) {
      const calcVolMa = (n: number) => {
        if (infoIdx < n - 1) return null
        let sum = 0
        for (let j = infoIdx - n + 1; j <= infoIdx; j++) sum += data[j].volume ?? 0
        return sum / n
      }
      const vol5 = calcVolMa(5)
      const vol10 = calcVolMa(10)
      items.push({ label: 'VOL5', color: SC().yellow, value: fmtVol(vol5) })
      items.push({ label: 'VOL10', color: '#8B5CF6', value: fmtVol(vol10) })
      if (volumeCompare.enabled) {
        const ratio = volumeRatioAt(data, infoIdx, volumeCompare.days)
        items.push({
          label: `量比${volumeCompare.days}`,
          color: ratio != null && ratio >= 1 ? '#C74040' : '#2D9B65',
          value: fmtVolumeRatio(ratio),
        })
      }
    }

    // 每个元素加固定 id，确保 ECharts 增量更新时能正确匹配
    graphics.push({
      id: `sub-sep-${key}`,
      type: 'line',
      shape: { x1: 0, y1: curTop, x2: 2000, y2: curTop },
      style: { stroke: 'rgba(255,255,255,0.08)', lineWidth: 1 },
      silent: true, z: 0,
    })
    graphics.push({
      id: `sub-label-${key}`,
      type: 'text',
      style: {
        text: def.label,
        x: 4, y: curTop + 4,
        fill: '#8E8E96',
        fontSize: 10, fontFamily: 'JetBrains Mono, monospace',
        fontWeight: 'bold',
      },
      silent: true, z: 10,
    })

    const richTextParts: string[] = []
    const rich: Record<string, any> = {}
    items.forEach((item, idx) => {
      const styleKey = `s${idx}`
      richTextParts.push(`{${styleKey}|${item.label}:${item.value}}`)
      rich[styleKey] = {
        fill: item.color,
        fontSize: 10,
        fontFamily: 'JetBrains Mono, monospace',
      }
    })
    graphics.push({
      id: `sub-val-${key}`,
      type: 'text',
      x: 58,
      style: {
        text: richTextParts.join(`{gap|  }`),
        y: curTop + 3,
        rich: {
          gap: { fill: 'transparent', fontSize: 10 },
          ...rich,
        },
        fontSize: 10,
        fontFamily: 'JetBrains Mono, monospace',
        textAlign: 'left',
        textVerticalAlign: 'top',
      },
      silent: true, z: 10,
    })

    curTop += INFO_BAR_H + def.height + SUB_GAP_PX
  })

  return graphics
}

/** 筹码柱/现价线的固定 series id — 换日期时按 id 局部更新, 避免重建整个 option */
const CHIP_PANE_H = 220
const CHIP_BARS_ID = 'chip-bars'
const CHIP_CLOSE_ID = 'chip-close'

/** 把某日的筹码分布整理成 custom 系列数据: [归一化占比, 价格, 颜色] */
/** 按持仓占比累计取分位价位: 用于把筹码面板的纵向范围收缩到有效分布区间 */
function chipQuantilePrice(levels: ChipLevel[], q: number): number | null {
  if (!levels || levels.length === 0) return null
  const sorted = [...levels].sort((a, b) => a.price - b.price)
  const total = sorted.reduce((acc, l) => acc + (Number(l.pct) || 0), 0)
  if (!(total > 0)) return null
  let acc = 0
  for (const l of sorted) {
    acc += Number(l.pct) || 0
    if (acc / total >= q) return l.price
  }
  return sorted[sorted.length - 1].price
}

function chipBarsFor(chips: ChipDistribution): {
  data: [number, number, string][]
  close: number | null
  prices: number[]
} {
  const maxPct = Math.max(...chips.levels.map(l => l.pct), 1)
  const axisMax = maxPct * 1.02
  const close = chips.close != null && Number.isFinite(chips.close) ? chips.close : null
  const data: [number, number, string][] = chips.levels.map((l) => {
    const profit = close != null && l.price <= close
    const isPeak = chips.peak_price != null && Math.abs(l.price - chips.peak_price) <= 0.005
    const fill = isPeak
      ? (profit ? 'rgba(255,120,110,0.98)' : 'rgba(125,190,255,0.98)')
      : (profit ? 'rgba(240,68,56,0.62)' : 'rgba(96,165,250,0.60)')
    return [Math.min(l.pct / axisMax, 1), l.price, fill]
  })
  return { data, close, prices: chips.levels.map(l => l.price) }
}

/** 在任意价格网格上采样某日筹码占比 (0~1 归一化), 供不同日期之间做补间 */
function sampleChipFrac(prices: number[], fracs: number[], price: number): number {
  const n = prices.length
  if (n === 0) return 0
  if (price <= prices[0]) return fracs[0]
  if (price >= prices[n - 1]) return fracs[n - 1]
  let lo = 0
  let hi = n - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (prices[mid] <= price) lo = mid
    else hi = mid
  }
  const span = prices[hi] - prices[lo]
  if (span <= 0) return fracs[lo]
  const t = (price - prices[lo]) / span
  return fracs[lo] * (1 - t) + fracs[hi] * t
}

function buildOption(
  data: OHLC[],
  dates: string[],
  dateIndexMap: Map<string, number>,
  markers: ChartMarker[] | undefined,
  ranges: ChartRange[] | undefined,
  priceLines: ChartPriceLine[] | undefined,
  showMA: boolean,
  compact: boolean,
  activeIndicators: string[],
  containerHeight: number,
  containerWidth: number,
  infoIdx: number,
  linkedPrice: number | null | undefined,
  volumeCompare: VolumeCompareConfig,
  projection: ProjectionBar[] | undefined,
  chips: ChipDistribution | undefined,
  chipAxisRef: { yIdx: number | null },
  formulaOverlay?: FormulaOverlay,
  tdxConfig?: TdxMainConfig,
  projLayout?: { projGrid: number; volGrid: number; subGrids: number[]; chipGrid: number },
): EChartsOption {
  if (projLayout) { projLayout.projGrid = -1; projLayout.volGrid = -1; projLayout.subGrids = []; projLayout.chipGrid = -1 }
  const candleData: any[] = data.map(d => {
    const value = [d.open, d.close, d.low, d.high]
    // 涨停日: 用黄色蜡烛 (与「板」标记同色系), 其余按默认红涨绿跌
    if (!d.limitUp) return value
    return {
      value,
      itemStyle: { color: SC().yellow, borderColor: SC().yellow },
    }
  })

  const hasMA = showMA && data.some(d => d.ma5 != null || d.ma10 != null || d.ma20 != null || d.ma60 != null)

  const markPointData: any[] = []
  if (markers && markers.length > 0) {
    for (const m of markers) {
      const idx = dateIndexMap.get(m.date)
      if (idx == null) continue
      const d = data[idx]
      const isBuy = m.kind === 'buy'
      const isSell = m.kind === 'sell'

      if (m.above) {
        const dotColor = m.color ?? (isBuy ? SC().yellow : CT().text)
        if (compact) {
          markPointData.push({
            name: m.date, coord: [m.date, d.high],
            symbol: 'circle', symbolSize: 4, symbolOffset: [0, -10],
            itemStyle: { color: dotColor, cursor: 'pointer' },
            label: { show: false }, z: 100, zlevel: 10,
          })
        } else {
          markPointData.push({
            name: m.date, coord: [m.date, d.high],
            symbol: 'circle', symbolSize: 12, symbolOffset: [0, -2],
            itemStyle: { color: 'transparent' },
            label: {
              show: true, formatter: m.label ?? '', position: 'top', distance: 0,
              color: dotColor, fontSize: 10, fontWeight: 'normal',
              fontFamily: 'JetBrains Mono, monospace',
            },
            z: 100, zlevel: 10,
          })
        }
      } else {
        markPointData.push({
          name: m.label ?? '',
          coord: [m.date, isBuy ? d.low : d.high],
          symbol: 'arrow', symbolSize: 12,
          symbolRotate: isBuy ? 0 : 180,
          symbolOffset: isBuy ? [0, '60%'] : [0, '-60%'],
          itemStyle: { color: isBuy ? THEME.bull : isSell ? THEME.bear : CT().text },
          label: {
            show: !!m.label, formatter: m.label ?? '',
            position: isBuy ? 'bottom' : 'top', distance: 8,
            color: CT().text, fontSize: 10,
            fontFamily: 'JetBrains Mono, monospace',
          },
        })
      }
    }
  }

  // ====== 布局计算 ======
  const left = 60
  const right = 20
  const topPad = 8
  const candleBottomPad = 22

  let subTotalH = 0
  const activeSubDefs: SubChartDef[] = []
  activeIndicators.forEach(key => {
    const def = SUB_CHARTS.find(s => s.key === key)
    if (!def) return
    activeSubDefs.push(def)
    subTotalH += INFO_BAR_H + def.height
  })
  if (activeSubDefs.length > 0) subTotalH += activeSubDefs.length * SUB_GAP_PX

  const candleAvail = Math.max(containerHeight - topPad - candleBottomPad - subTotalH, 100)

  const grids: any[] = []
  const xAxes: any[] = []
  const yAxes: any[] = []
  const series: any[] = []
  const xAxisIndices: number[] = []

  const priceLineValues = (priceLines ?? [])
    .map(line => line.value)
    .filter(value => Number.isFinite(value) && value > 0)
  const axisMin = priceLineValues.length > 0
    ? ({ min, max }: { min: number; max: number }) => {
        const nextMin = Math.min(min, ...priceLineValues)
        const nextMax = Math.max(max, ...priceLineValues)
        return nextMin - Math.max((nextMax - nextMin) * 0.03, nextMax * 0.001)
      }
    : undefined
  const axisMax = priceLineValues.length > 0
    ? ({ min, max }: { min: number; max: number }) => {
        const nextMin = Math.min(min, ...priceLineValues)
        const nextMax = Math.max(max, ...priceLineValues)
        return nextMax + Math.max((nextMax - nextMin) * 0.03, nextMax * 0.001)
      }
    : undefined

  // 预测K线单独占一块「预测区」, 不进主图 x 轴: 主图/副图只放真实日期
  const projOn = !!(projection && projection.length > 0)

  // 右侧筹码分布: 存在时给主图右侧让出一块竖向区域
  const chipsOn = !!(chips && chips.levels.length > 0)
  chipAxisRef.yIdx = null

  // 预测区与主图共用一套价格范围 (把预测K线的最高/最低也算进去, 否则预测柱会被裁掉)
  let pxLo = Infinity
  let pxHi = -Infinity
  for (const d of data) {
    if (Number.isFinite(d.low)) pxLo = Math.min(pxLo, d.low)
    if (Number.isFinite(d.high)) pxHi = Math.max(pxHi, d.high)
  }
  for (const p of projection ?? []) {
    if (Number.isFinite(p.low)) pxLo = Math.min(pxLo, p.low)
    if (Number.isFinite(p.high)) pxHi = Math.max(pxHi, p.high)
  }
  const pxPad = Number.isFinite(pxLo) && Number.isFinite(pxHi) ? Math.max((pxHi - pxLo) * 0.04, pxHi * 0.002) : 0
  const projMin = Number.isFinite(pxLo) ? pxLo - pxPad : undefined
  const projMax = Number.isFinite(pxHi) ? pxHi + pxPad : undefined

  // 预测区初版布局 (占位), 真正的宽度/柱宽在渲染后用主图真实类目宽度精调 (applyProjLayout)
  const W = Math.max(containerWidth || 0, 320)
  const zonePct = projOn ? 8 : 0
  const mainRight = chipsOn
    ? `${17 + zonePct + 0.6}%`
    : `${(right / W * 100) + zonePct + 0.6}%`
  const projLeft = chipsOn ? `${83 - zonePct - 0.6}%` : `${100 - zonePct - 0.5}%`
  const projRight = chipsOn ? '16%' : 4
  const projBarPct = '40%'

  // ===== grid 0: K线主图 =====
  grids.push({ left, right: mainRight, top: topPad, height: candleAvail })
  xAxes.push({
    type: 'category', data: dates, boundaryGap: true,
    axisLine: { lineStyle: { color: CT().border } },
    axisLabel: { color: CT().text, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' },
    axisTick: { show: false },
    splitLine: { show: false },
  })
  yAxes.push({
    // 开预测区时改用固定价格区间(含预测K线), 保证主图与预测区同一把尺子
    scale: projOn ? false : true,
    min: projOn ? projMin : axisMin,
    max: projOn ? projMax : axisMax,
    // 上下各留 3% 边距: 防止最高/最低点的蜡烛贴边, 涨停/炸板标签被遮挡
    boundaryGap: [0.03, 0.03],
    splitArea: { show: false },
    axisLine: { show: false }, axisTick: { show: false },
    splitLine: { lineStyle: { color: CT().grid } },
    axisLabel: {
      color: CT().text, fontSize: 10, fontFamily: 'JetBrains Mono, monospace',
      // 叠加公式/筹码算出的极值常带一串小数, 直接渲染会出现 9.999999999 这种长串
      formatter: (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(0) : v.toFixed(2)),
    },
  })
  xAxisIndices.push(0)

  // ===== 右侧筹码分布 (独立 grid, 与主图共用价格区间) =====
  // grid / 轴要等子图建完后追加 (子图轴索引是写死的 i+1), 这里先攒配置
  let chipPanePlan: { gridH: number; yAxisDef: any; xAxisDef: any } | null = null
  let chipSeriesFrom = 0
  let chipSeriesTo = 0
  if (chipsOn) {
    let lo = Infinity
    let hi = -Infinity
    for (const d of data) {
      if (Number.isFinite(d.low)) lo = Math.min(lo, d.low)
      if (Number.isFinite(d.high)) hi = Math.max(hi, d.high)
    }
    for (const p of projection ?? []) {
      lo = Math.min(lo, p.low)
      hi = Math.max(hi, p.high)
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) {
      lo = chips!.min ?? 0
      hi = chips!.max ?? 1
    }
    // 筹码网格高度固定, 与主图/副图的显隐完全解耦:
    // 否则一开关副图, candleAvail 变化, 筹码柱带高被压缩, 看着像被截断
    const chipGridH = CHIP_PANE_H
    // 注意: 筹码的 grid / 轴要等所有子图建完再追加, 否则会顶掉子图写死的轴索引
    chipPanePlan = { gridH: chipGridH, yAxisDef: null as any, xAxisDef: null as any }
    chipSeriesFrom = series.length
    // 筹码面板已与主图解耦, 纵向范围用筹码自身的分布区间(而非全区间最高/最低),
    // 否则 13.6~17.3 的密集峰会被压成一条线, 看着像被截断
    // 纵向范围取筹码有效分布区间(累计 5%~95% 的价位), 主峰铺满面板;
    // 直接用 min/max 会把 13.6~17.3 的密集峰压成薄薄一条, 看着像被截断
    const chipLo = chipQuantilePrice(chips!.levels, 0.05) ?? (Number.isFinite(chips!.min) ? Number(chips!.min) : lo)
    const chipHi = chipQuantilePrice(chips!.levels, 0.95) ?? (Number.isFinite(chips!.max) ? Number(chips!.max) : hi)
    const chipPad = Math.max((chipHi - chipLo) * 0.04, 0.01)
    const chipYAxisDef = {
      type: 'value' as const,
      min: chipLo - chipPad,
      max: chipHi + chipPad,
      name: '筹码分布',
      nameLocation: 'end',
      nameGap: 6,
      nameTextStyle: {
        color: CT().text, fontSize: 9, align: 'right',
        fontFamily: 'JetBrains Mono, monospace',
      },
      axisLine: { show: false }, axisTick: { show: false },
      splitLine: { lineStyle: { color: CT().grid, opacity: 0.7 } },
      /* 主图已有一条价格轴, 筹码区收窄后不再重复刻度, 把宽度留给筹码柱 */
      axisLabel: { show: false },
    }
    chipPanePlan.yAxisDef = chipYAxisDef
    const chipXAxisDef = {
      type: 'value' as const,
      min: 0,
      max: 1,
      show: false,
    }
    // 轴索引待子图建完后统一分配 (见下方 chipPanePlan 落地处)
    chipPanePlan.xAxisDef = chipXAxisDef
    const chipXIdx = 0
    const band = Math.max(2, Math.floor(chipGridH / Math.max(chips!.levels.length, 1)))
    // 横向柱: 用 custom 系列自己画矩形 (bar 系列在双 value 轴上会竖着画)
    series.push({
      // id 固定, 筹码换日期时只做数据补间, 不再重建整个 option (否则十字光标和图形都会闪)
      id: CHIP_BARS_ID,
      name: '筹码',
      type: 'custom',
      xAxisIndex: chipXIdx,
      yAxisIndex: chipXIdx,
      silent: true,
      clip: true,
      animation: false,
      // 数据维度: x = 占比(0~1, x 轴固定 0~1), y = 价格, 第三维为颜色(随日期重算)
      data: chipBarsFor(chips!).data,
      renderItem: (_params: any, apiRef: any) => {
        const frac = Number(apiRef.value(0))
        const price = Number(apiRef.value(1))
        if (!Number.isFinite(frac) || !Number.isFinite(price)) return null
        // 宽度按容器宽度自算 (grid: left 83% / right 12), 避开双 value 轴的坐标换算差异
        const chartW = apiRef.getWidth()
        const plotRight = chartW - 12
        const plotLeft = chartW * 0.83
        const plotW = Math.max(plotRight - plotLeft, 10)
        const width = Math.max(Math.min(frac, 1) * plotW, 1)
        const yPx = apiRef.coord([0, price])[1]
        const h = band > 2 ? band - 1 : band
        return {
          type: 'rect',
          shape: { x: plotRight - width, y: yPx - h / 2, width, height: h },
          style: { fill: String(apiRef.value(2) || 'rgba(96,165,250,0.6)') },
        }
      },
    })
    // 现价参考线 (横贯筹码区), 平均成本改由右下信息卡展示
    const refLines = [
      { value: chips!.close, label: '现价', color: CT().textStrong },
    ].filter(r => r.value != null && Number.isFinite(r.value))
    for (const r of refLines) {
      series.push({
        id: CHIP_CLOSE_ID,
        name: r.label,
        type: 'line',
        xAxisIndex: chipXIdx,
        yAxisIndex: chipXIdx,
        data: [[0, r.value], [1, r.value]],
        symbol: 'none',
        silent: true,
        animation: false,
        lineStyle: { color: r.color, type: 'dashed', width: 1, opacity: 0.85 },
        endLabel: {
          show: true, formatter: r.label, color: r.color,
          fontSize: 9, fontFamily: 'JetBrains Mono, monospace',
        },
        z: 3,
      })
    }
    chipSeriesTo = series.length
  }

  const markAreaData = (ranges ?? [])
    .filter(r => dateIndexMap.has(r.start) && dateIndexMap.has(r.end))
    .map(r => ([
      {
        name: r.label ?? '',
        xAxis: r.start,
        itemStyle: { color: r.color ?? 'rgba(59,130,246,0.08)' },
        label: {
          show: !!r.label,
          position: 'insideTop',
          distance: 8,
          color: CT().tooltipText,
          backgroundColor: CT().tooltipBg,
          borderColor: 'rgba(59,130,246,0.35)',
          borderWidth: 1,
          borderRadius: 4,
          padding: [2, 6],
          fontSize: 10,
          fontFamily: 'JetBrains Mono, monospace',
        },
      },
      { xAxis: r.end },
    ]))

  const markLineData: any[] = (priceLines ?? [])
    .filter(line => Number.isFinite(line.value))
    .map(line => {
      const lineStyle = {
        color: line.color ?? CT().text,
        type: 'dashed' as const,
        width: 1,
        opacity: 0.92,
      }
      const label = {
        show: !!line.label,
        formatter: line.label ?? '',
        position: 'insideEndTop' as const,
        color: line.color ?? CT().text,
        backgroundColor: CT().tooltipBg,
        borderRadius: 4,
        padding: [2, 6],
        fontSize: 10,
        fontFamily: 'JetBrains Mono, monospace',
      }
      if (line.start && line.end && dateIndexMap.has(line.start) && dateIndexMap.has(line.end)) {
        return [
          { xAxis: line.start, yAxis: line.value },
          { xAxis: line.end, yAxis: line.value, lineStyle, label, symbol: 'none' },
        ]
      }
      return { yAxis: line.value, lineStyle, label, symbol: 'none' }
    })

  if (linkedPrice != null) {
    markLineData.push({
      yAxis: linkedPrice,
      lineStyle: { color: '#3B82F6', type: 'dashed', width: 1, opacity: 0.7 },
      label: {
        show: true,
        formatter: linkedPrice.toFixed(2),
        position: 'insideEndTop',
        color: '#3B82F6',
        fontSize: 10,
        fontFamily: 'JetBrains Mono, monospace',
        backgroundColor: CT().tooltipBg,
        borderColor: '#3B82F6',
        borderWidth: 1,
        padding: [1, 4],
        borderRadius: 2,
      },
      symbol: 'none',
    })
  }

  // 预测K线的角标在独立预测区里画 (见下方 proj pane), 这里不再往主图 markPoint 里塞

  series.push({
    name: 'K', type: 'candlestick', data: candleData,
    animation: false,
    itemStyle: {
      color: SC().bull, color0: SC().bear,
      borderColor: SC().bullBorder, borderColor0: SC().bearBorder,
      borderWidth: 1,
      cursor: 'pointer',
    },
    markPoint: markPointData.length > 0 ? { data: markPointData, animation: false } : undefined,
    markArea: markAreaData.length > 0 ? { silent: true, data: markAreaData } : undefined,
    markLine: markLineData.length > 0 ? { silent: true, symbol: 'none', data: markLineData, animation: false } : undefined,
  })

  if (hasMA) {
    const maLine = (key: keyof OHLC, color: string, name: string) => ({
      name, type: 'line',
      data: data.map(d => (d[key] != null ? Number(d[key]) : '-')),
      smooth: true, symbol: 'none', animation: false,
      silent: true,
      lineStyle: { width: 1, color }, itemStyle: { color },
    })
    series.push(maLine('ma5', SC().ma5, 'MA5'))
    series.push(maLine('ma10', SC().ma10, 'MA10'))
    series.push(maLine('ma20', SC().ma20, 'MA20'))
    series.push(maLine('ma60', SC().ma60, 'MA60'))
  }

  // 公式主图: 用户粘贴的通达信公式 (后端求值), 线样式/颜色由公式修饰符决定
  if (formulaOverlay && formulaOverlay.lines.length > 0) {
    for (const line of formulaOverlay.lines) {
      const styleType = line.style === 'dashed' ? 'dashed' : line.style === 'dotted' ? 'dotted' : 'solid'
      series.push({
        name: `公式·${line.name}`,
        type: 'line',
        data: line.values.map((v) => (v == null ? '-' : v)),
        smooth: false,
        symbol: 'none',
        animation: false,
        silent: true,
        connectNulls: false,
        z: 4,
        lineStyle: { width: Math.max(1, Math.min(line.width ?? 1, 4)), color: line.color || '#E879F9', type: styleType },
        itemStyle: { color: line.color || '#E879F9' },
      })
    }
    const marks = (formulaOverlay.markers ?? []).filter(m => Number.isFinite(m.index))
    if (marks.length > 0) {
      series.push({
        name: '公式标注',
        type: 'scatter',
        data: marks.map((m) => ({
          value: [m.index, m.price ?? 0],
          label: {
            show: true,
            position: 'top',
            distance: 2,
            formatter: m.text,
            // S(卖出/出货嫌疑) 深绿, B(买点) 深红; 暗色主题仍用原来的琥珀色
            color: /^s/i.test(String(m.text).trim()) ? SC().markS : SC().markB,
            fontSize: 9,
            fontFamily: 'JetBrains Mono, monospace',
          },
        })),
        symbol: 'circle',
        symbolSize: 1,
        itemStyle: { color: 'transparent' },
        animation: false,
        silent: true,
        z: 5,
        labelLayout: { hideOverlap: true },
      })
    }
  }

  // 通达信主图公式移植（M5/M21/30日高-低/筹码中位近似），按「TDX主图」开关激活
  if (activeIndicators.includes(TDX_MAIN_KEY) && hasTdxMainData(data)) {
    for (const line of tdxMainLines(data, tdxConfig)) {
      series.push({
        name: line.name, type: 'line',
        data: line.values,
        smooth: false, symbol: 'none', animation: false,
        silent: true,
        connectNulls: false,
        lineStyle: { width: 1, color: line.color, type: line.dashed ? 'dashed' as const : 'solid' as const },
        itemStyle: { color: line.color },
      })
    }
  }

  // ===== 子图区域 =====
  let curTop = topPad + candleAvail + candleBottomPad

  // 副图只跟真实日期对齐: 预测段已挪到主图右侧独立预测区, 不再混进副图类目
  const projectionShade: any = null

  activeSubDefs.forEach((def, i) => {
    const gridIdx = i + 1
    const xAxisIdx = i + 1
    const yAxisIdx = i + 1
    if (projLayout) projLayout.subGrids.push(gridIdx)

    const chartTop = curTop + INFO_BAR_H
    grids.push({
      // 副图与主图保持同宽: 右侧同样让出筹码列/预测区, 避免副图比主图更宽
      left, right: mainRight,
      top: chartTop,
      height: def.height,
      show: true,
      borderColor: CT().border,
      borderWidth: 1,
    })

    xAxes.push({
      type: 'category', gridIndex: gridIdx, data: dates, boundaryGap: true,
      axisLine: { show: false }, axisLabel: { show: false },
      axisTick: { show: false }, splitLine: { show: false },
      axisPointer: { label: { show: false } },
    })

    const isFixedRange = !!def.yAxisConfig
    yAxes.push({
      scale: !isFixedRange,
      ...(isFixedRange ? def.yAxisConfig : {}),
      gridIndex: gridIdx,
      splitNumber: 2,
      axisLine: { show: false }, axisTick: { show: false },
      splitLine: { lineStyle: { color: CT().grid } },
      axisLabel: {
        show: true, color: CT().text, fontSize: 9,
        fontFamily: 'JetBrains Mono, monospace',
        // 顶部刻度与左侧指标名在同一行会重叠, 最大值交给信息行显示
        showMaxLabel: false,
      },
    })

    xAxisIndices.push(xAxisIdx)

    const subSeries = def.buildSeries(data, { compact, volumeCompare, realCount: data.length })
    subSeries.forEach((s: any, si: number) => {
      const extra: any = {}
      // 预测区在每组副图上做浅灰底纹, 和真实区隔开
      if (si === 0 && projectionShade) {
        // projectionShade 本身已是 markArea 的 data 结构 [[start, end]]
        extra.markArea = { silent: true, animation: false, data: projectionShade }
      }
      series.push({ ...s, ...extra, xAxisIndex: xAxisIdx, yAxisIndex: yAxisIdx })
    })

    curTop += INFO_BAR_H + def.height + SUB_GAP_PX
  })

  // ===== 筹码面板落地: 子图建完后再追加, 避免挤占子图写死的轴索引 =====
  if (chipPanePlan) {
    const chipGridIdx = grids.length
    if (projLayout) projLayout.chipGrid = chipGridIdx
    grids.push({ left: '83%', right: 30, top: topPad, height: chipPanePlan.gridH })
    const chipYIdx = yAxes.length
    yAxes.push({ ...chipPanePlan.yAxisDef, gridIndex: chipGridIdx })
    const chipXAxisIdx = xAxes.length
    xAxes.push({ ...chipPanePlan.xAxisDef, gridIndex: chipGridIdx })
    chipAxisRef.yIdx = chipYIdx
    for (let i = chipSeriesFrom; i < chipSeriesTo; i++) {
      series[i] = { ...(series[i] as any), xAxisIndex: chipXAxisIdx, yAxisIndex: chipYIdx }
    }
  }

  // ===== 预测区: 独立 grid, 卡在主图右侧、筹码列左侧, 预测K线再也不会压进筹码 =====
  if (projOn && projection) {
    const projGridIdx = grids.length
    if (projLayout) projLayout.projGrid = projGridIdx
    grids.push({
      left: projLeft, right: projRight, top: topPad, height: candleAvail,
      show: true, borderColor: 'rgba(148,163,184,0.3)', borderWidth: 1,
    })
    const projXIdx = xAxes.length
    xAxes.push({
      type: 'category', gridIndex: projGridIdx, data: projection.map(p => p.label), boundaryGap: true,
      axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
      axisLabel: { show: false },
    })
    const projYIdx = yAxes.length
    yAxes.push({
      gridIndex: projGridIdx,
      scale: false, min: projMin, max: projMax, boundaryGap: [0, 0],
      axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { show: false }, splitLine: { show: false },
    })
    const projMarkPoints = projection.map(p => ({
      name: `预测-${p.label}`,
      coord: [p.label, p.high],
      symbol: 'none',
      label: {
        show: true,
        formatter: p.limitPct ? `+${(p.limitPct * 100).toFixed(0)}%` : '预测',
        position: 'top', distance: 2,
        color: THEME.bull, fontSize: 8,
        fontFamily: 'JetBrains Mono, monospace',
      },
      z: 100,
    }))
    series.push({
      name: '预测K',
      type: 'candlestick',
      xAxisIndex: projXIdx, yAxisIndex: projYIdx,
      data: projection.map(p => ({
        value: [p.open, p.close, p.low, p.high],
        itemStyle: {
          color: THEME.bull, color0: THEME.bull,
          borderColor: THEME.bull, borderColor0: THEME.bull, borderWidth: 1,
        },
      })),
      barWidth: projBarPct,
      animation: false,
      markPoint: { silent: true, animation: false, data: projMarkPoints },
    })

    // 预测区的虚拟成交量柱: 垂直方向与第一组副图(成交量)对齐, 不再挤压预测K线
    const volTop = topPad + candleAvail + candleBottomPad + INFO_BAR_H
    const projVolGridIdx = grids.length
    if (projLayout) projLayout.volGrid = projVolGridIdx
    const maxProjVol = Math.max(1, ...projection.map(p => p.volume ?? 0))
    grids.push({
      left: projLeft, right: projRight, top: volTop,
      height: activeSubDefs[0]?.height ?? 80,
    })
    const projVolXIdx = xAxes.length
    xAxes.push({
      type: 'category', gridIndex: projVolGridIdx, data: projection.map(p => p.label), boundaryGap: true,
      axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
      axisLabel: {
        show: true, color: CT().text, fontSize: 9, interval: 0,
        fontFamily: 'JetBrains Mono, monospace',
        formatter: (v: string) => String(v).replace('预', ''),
      },
    })
    const projVolYIdx = yAxes.length
    yAxes.push({
      gridIndex: projVolGridIdx, min: 0, max: maxProjVol * 1.15,
      axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { show: false }, splitLine: { show: false },
    })
    series.push({
      name: '预测量',
      type: 'bar',
      xAxisIndex: projVolXIdx, yAxisIndex: projVolYIdx,
      data: projection.map(p => p.volume ?? 0),
      barWidth: projBarPct,
      animation: false,
      itemStyle: {
        color: THEME.bull,
        borderColor: THEME.bull, borderWidth: 1,
      },
    })
  }

  // 子图信息栏 graphic
  const subStartTop = topPad + candleAvail + candleBottomPad
  const infoGraphics = buildSubInfoGraphics(data, infoIdx, activeIndicators, subStartTop, volumeCompare)
  if (projOn && projection) {
    infoGraphics.push({
      type: 'text',
      left: chipsOn ? `${83 - zonePct - 0.6}%` : `${100 - zonePct - 0.5}%`,
      top: Math.max(topPad - 14, 0),
      style: {
        text: `预测区 · ${projection.length}板`,
        fill: 'rgba(240,68,56,0.85)',
        fontSize: 11,
        fontFamily: 'JetBrains Mono, monospace',
      },
      silent: true,
      z: 100,
    })
  }

  return {
    animation: false,
    backgroundColor: CT().plotBg,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross', crossStyle: { color: CT().crosshair } },
      backgroundColor: 'rgba(12,16,24,0.97)',
      borderColor: 'rgba(203,213,225,0.45)',
      borderWidth: 1,
      padding: [8, 10],
      confine: true,
      transitionDuration: 0.08,
      extraCssText: 'border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,0.45);pointer-events:none;backdrop-filter:blur(2px);',
      textStyle: { color: '#FFFFFF', fontSize: 11.5, fontFamily: 'JetBrains Mono, monospace' },
      formatter: (params: any) => {
        const list = Array.isArray(params) ? params : [params]
        const kp = list.find((p: any) => p?.seriesName === 'K' || p?.seriesName === '预测K')
        if (!kp) return ''
        const row = (k: string, v: string, c: string) =>
          `<div style="display:flex;justify-content:space-between;gap:16px;line-height:1.55">`
          + `<span style="color:#FFFFFF">${k}</span>`
          + `<span style="color:${c};font-weight:600">${v}</span></div>`

        if (kp.seriesName === '预测K') {
          const pb = projection?.[kp.dataIndex]
          if (!pb) return ''
          const pct = pb.limitPct ? `+${(pb.limitPct * 100).toFixed(2)}%` : ''
          return `<div style="min-width:132px">`
            + `<div style="color:${THEME.bull};font-weight:700;margin-bottom:4px">预测·${pb.label}<span style="opacity:.6;font-weight:400"> · 示意</span></div>`
            + row('开', pb.open.toFixed(2), '#FFFFFF')
            + row('高', pb.high.toFixed(2), THEME.bull)
            + row('低', pb.low.toFixed(2), THEME.bear)
            + row('收', pb.close.toFixed(2), THEME.bull)
            + row('涨幅', pct, THEME.bull)
            + row('量', fmtVol(pb.volume), '#FFFFFF')
            + `</div>`
        }

        const idx = kp.dataIndex
        const d = data[idx]
        if (!d) return ''
        const prev = idx > 0 ? data[idx - 1] : null
        const chg = prev ? d.close - prev.close : 0
        const isUp = chg >= 0
        const clr = isUp ? THEME.bull : THEME.bear
        const chgPct = prev ? `${isUp ? '+' : ''}${(chg / prev.close * 100).toFixed(2)}%` : ''
        const amp = d.low > 0 ? `${((d.high - d.low) / d.low * 100).toFixed(2)}%` : ''
        return `<div style="min-width:136px">`
          + `<div style="color:#FFFFFF;font-weight:700;margin-bottom:4px">${d.date}</div>`
          + row('开', d.open.toFixed(2), d.open >= d.close ? THEME.bear : THEME.bull)
          + row('高', d.high.toFixed(2), THEME.bull)
          + row('低', d.low.toFixed(2), THEME.bear)
          + row('收', d.close.toFixed(2), clr)
          + row('涨跌', chgPct, clr)
          + row('振幅', amp, '#FFFFFF')
          + row('量', fmtVol(d.volume), '#FFFFFF')
          + `</div>`
      },
    },
    axisPointer: {
      link: [{ xAxisIndex: xAxisIndices }],
      label: {
        backgroundColor: CT().crosshairLabelBg,
        fontFamily: 'JetBrains Mono, monospace',
        fontSize: 10,
      },
    },
    graphic: infoGraphics.length > 0 ? infoGraphics : undefined,
    grid: grids,
    xAxis: xAxes,
    yAxis: yAxes,
    dataZoom: [
      {
        type: 'inside',
        xAxisIndex: xAxisIndices,
        start: 0,
        end: 100,
        moveOnMouseMove: true,
        zoomOnMouseWheel: true,
      },
    ],
    series,
  }
}


export function EChartsCandlestick({
  data,
  markers,
  ranges,
  priceLines,
  height = 480,
  showMA = true,
  showInfoBar = true,
  showMarkers: showMarkersProp = true,
  onToggleMarkers: _onToggleMarkers,
  stockInfo,
  symbol: _symbol,
  linkedPrice,
  onDateClick,
  onHoverDate,
  onSwapSub,
  onPriceDoubleClick,
  visibleBars = 60,
  activeIndicators = [],
  volumeCompare = { enabled: true, days: 1 },
  projection,
  chips,
  f10,
  chipBand = '90',
  onChipBandChange,
  formulaOverlay,
  tdxConfig,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<ECharts | null>(null)
  const dataRef = useRef(data)
  dataRef.current = data
  const onDateClickRef = useRef(onDateClick)
  onDateClickRef.current = onDateClick
  const onPriceDoubleClickRef = useRef(onPriceDoubleClick)
  onPriceDoubleClickRef.current = onPriceDoubleClick
  const onHoverDateRef = useRef(onHoverDate)
  onHoverDateRef.current = onHoverDate
  // 主题: buildOption/信息栏内部通过 CT() 动态取调色板, 这里只负责切换时触发重建
  const theme = useTheme()
  // 全站字号倍率: 图表内字号(坐标轴/图例/tooltip)与信息条 HTML 都跟着它走
  const fontScale = useChartScale()

  // --- 全部用 ref，避免高频交互触发 React 重渲染 ---
  const infoIdxRef = useRef<number>(data.length - 1)
  // 副图槽位切换菜单: 记录当前展开的槽位序号
  const [subMenuSlot, setSubMenuSlot] = useState<number | null>(null)
  const compactRef = useRef(false)
  const userZoomRef = useRef<{ start: number; end: number } | null>(null)

  // 需要在闭包中访问最新值的变量 — 先声明占位，后面赋值
  const activeIndicatorsRef = useRef(activeIndicators)
  activeIndicatorsRef.current = activeIndicators
  const volumeCompareRef = useRef(volumeCompare)
  volumeCompareRef.current = volumeCompare
  const projectionRef = useRef(projection)
  projectionRef.current = projection
  // 筹码分布 y 轴索引 (随主图缩放同步价格区间)
  const chipAxisRef = useRef<{ yIdx: number | null }>({ yIdx: null })
  // 筹码换日期: 只按 series id 局部更新 + 180ms 补间, 不重建整个 option
  const chipsRef = useRef(chips)
  chipsRef.current = chips
  const formulaOverlayRef = useRef(formulaOverlay)
  formulaOverlayRef.current = formulaOverlay
  const tdxConfigRef = useRef(tdxConfig)
  tdxConfigRef.current = tdxConfig
  const chipsActive = !!(chips && chips.levels.length > 0)
  const chipBuiltRef = useRef<{ date: string | null } | null>(null)
  const chipPrevRef = useRef<{ prices: number[]; fracs: number[]; close: number | null } | null>(null)
  const chipAnimRef = useRef<number | null>(null)
  const syncChipAxisRef = useRef<() => void>(() => {})
  const projLayoutRef = useRef({ projGrid: -1, volGrid: -1, subGrids: [] as number[], chipGrid: -1 })
  const applyProjLayoutRef = useRef<() => void>(() => {})
  const chartHeightRef = useRef(300)
  const subTotalHRef = useRef(0)
  const getInfoBarHTMLRef = useRef<() => string>(() => '')

  // 强制刷新信息栏 DOM 的回调
  const infoBarRef = useRef<HTMLDivElement>(null)
  const triggerInfoBarUpdate = useRef(() => {
    const idx = infoIdxRef.current
    const curData = dataRef.current
    const d = idx >= 0 && idx < curData.length ? curData[idx] : null
    if (!d) return
    const chart = chartRef.current
    if (!chart) return
    const subStartTop = chartHeightRef.current - subTotalHRef.current
    const infoGraphics = buildSubInfoGraphics(
      curData,
      idx,
      activeIndicatorsRef.current,
      subStartTop,
      volumeCompareRef.current,
    )
    if (infoGraphics.length > 0) {
      chart.setOption({ graphic: infoGraphics }, { lazyUpdate: true })
    }
  }).current

  // 计算子图总高度
  const activeSubDefs = activeIndicators
    .map(key => SUB_CHARTS.find(s => s.key === key))
    .filter((d): d is SubChartDef => !!d)

  let subTotalH = 0
  activeSubDefs.forEach(def => { subTotalH += INFO_BAR_H + def.height })
  if (activeSubDefs.length > 0) subTotalH += activeSubDefs.length * SUB_GAP_PX

  // TDX 主图多一行区间幅度（反弹/回撤/区间幅度）
  // 信息栏压成一行后只需要 26px(带 TDX 标签)/22px
  const mainInfoBarH = showInfoBar ? (activeIndicators.includes(TDX_MAIN_KEY) ? 26 : 22) : 0
  const minCandleH = 120

  const chartHeight = Math.max(height - mainInfoBarH, 8 + minCandleH + 14 + subTotalH)
  chartHeightRef.current = chartHeight
  subTotalHRef.current = subTotalH

  // 右侧筹码列(筹码峰 + 获利统计 + F10)固定从主图顶部起排, 不随副图数量下移
  const chipRowTop = chipsActive ? 8 + CHIP_PANE_H + 10 : -1
  const volIdx = activeSubDefs.findIndex(d => d.key === 'vol')
  // F10 面板: 占副图右侧空白列, 从成交量信息行下方一直到底部
  const f10Top = volIdx >= 0 ? chipRowTop + 108 : -1

  // 预计算 date→index Map (O(1) 查找)
  const dates = useMemo(() => data.map(d => d.date), [data])
  const dateIndexMap = useMemo(() => {
    const m = new Map<string, number>()
    dates.forEach((d, i) => m.set(d, i))
    return m
  }, [dates])

  // 计算 dataZoom 初始范围
  const initialZoom = useMemo(() => ({
    start: Math.max(0, 100 - (visibleBars / Math.max(data.length, 1)) * 100),
    end: 100,
  }), [visibleBars, data.length])

  // ===== 信息栏 HTML 内容 (基于 infoIdxRef.current) =====
  const getInfoBarHTML = useCallback(() => {
    // 标签用高对比色, 与数值靠得更近
    const infoLabel = getTheme() === 'dark' ? '#FFFFFF' : '#111827'
    let idx = infoIdxRef.current
    let d = idx >= 0 && idx < data.length ? data[idx] : null
    // fallback: 如果当前 idx 无数据，取最后一根 K 线
    if (!d && data.length > 0) {
      idx = data.length - 1
      d = data[idx]
    }
    if (!d) return ''
    const prev = idx > 0 ? data[idx - 1] : null
    const chg = prev ? d.close - prev.close : 0
    const isUp = chg >= 0
    const clr = isUp ? THEME.bull : THEME.bear
    const floatShares = stockInfo?.float_shares
    const turnoverRate = floatShares && d.volume ? (d.volume * 100 / floatShares * 100) : null

    // 主图信息栏合并成一行: 行情 + 均线 + BOLL + TDX 区间, 省掉两行高度留给 K 线
    let html = `<div style="display:flex;align-items:center;gap:4px;padding:0 6px;font:10.5px 'JetBrains Mono',monospace;height:22px;overflow:hidden;white-space:nowrap">`
    html += `<span style="color:${infoLabel}">${d.date}</span>`
    html += `<span style="color:${infoLabel}">开</span>`
    html += `<span style="color:${d.open >= d.close ? THEME.bear : THEME.bull}">${d.open.toFixed(2)}</span>`
    html += `<span style="color:${infoLabel}">高</span>`
    html += `<span style="color:${THEME.bull}">${d.high.toFixed(2)}</span>`
    html += `<span style="color:${infoLabel}">低</span>`
    html += `<span style="color:${THEME.bear}">${d.low.toFixed(2)}</span>`
    html += `<span style="color:${infoLabel}">收</span>`
    html += `<span style="color:${clr};font-weight:600">${d.close.toFixed(2)}</span>`
    if (prev) {
      const chgPct = (chg / prev.close * 100)
      html += `<span style="color:${clr};margin-left:4px">${isUp ? '+' : ''}${chgPct.toFixed(2)}%</span>`
    }
    html += `<span style="color:${infoLabel};margin-left:4px">量</span>`
    html += `<span style="color:${infoLabel}">${fmtVol(d.volume)}</span>`
    if (turnoverRate != null) {
      html += `<span style="color:${infoLabel};margin-left:4px">换手</span>`
      html += `<span style="color:${infoLabel}">${turnoverRate.toFixed(2)}%</span>`
    }
    // 均线、BOLL 紧跟换手后面, 与行情同一行
    if (showMA) {
      if (d.ma5 != null) html += `<span style="color:${THEME.ma5};margin-left:4px">MA5:${Number(d.ma5).toFixed(2)}</span>`
      if (d.ma10 != null) html += `<span style="color:${THEME.ma10}">MA10:${Number(d.ma10).toFixed(2)}</span>`
      if (d.ma20 != null) html += `<span style="color:${THEME.ma20}">MA20:${Number(d.ma20).toFixed(2)}</span>`
      if (d.ma60 != null) html += `<span style="color:${THEME.ma60}">MA60:${Number(d.ma60).toFixed(2)}</span>`
      if (d.boll_upper != null && activeIndicators.includes('boll')) {
        html += `<span style="color:#E879F9">BOLL:${Number(d.boll_upper).toFixed(2)}/${Number(d.ma20).toFixed(2)}/${Number(d.boll_lower).toFixed(2)}</span>`
      }
    }
    // TDX 区间幅度: 压成小号标签拼在同一行末尾, 不再单独占一行
    if (activeIndicators.includes(TDX_MAIN_KEY)) {
      const M = tdxParam(tdxConfigRef.current, 'M', 200)
      const from = Math.max(0, idx - M + 1)
      let lo = Infinity
      let hi = -Infinity
      for (let i = from; i <= idx; i++) {
        const r = data[i]
        if (Number.isFinite(r.low) && r.low < lo) lo = r.low
        if (Number.isFinite(r.high) && r.high > hi) hi = r.high
      }
      if (Number.isFinite(lo) && lo > 0 && hi > lo) {
        const rebound = ((d.close - lo) / lo) * 100
        const drawdown = ((d.close - hi) / hi) * 100
        const range = ((hi - lo) / lo) * 100
        const labelColor = getTheme() === 'dark' ? '#fff' : '#0F172A'
        const upColor = getTheme() === 'dark' ? '#FF6B6B' : '#C74040'
        const downColor = getTheme() === 'dark' ? '#34D399' : '#1F9D63'
        html += `<span style="margin-left:auto;display:inline-flex;align-items:center;gap:6px;padding:1px 6px;border-radius:3px;border-left:2px solid #2563EB;background:rgba(59,130,246,0.26)">`
        html += `<span style="background:#2563EB;color:#fff;padding:0 4px;border-radius:2px;font-size:10px">TDX M=${M}</span>`
        html += `<span style="color:${labelColor}">反弹</span><span style="color:${rebound >= 0 ? upColor : downColor}">${rebound >= 0 ? '+' : ''}${rebound.toFixed(1)}%</span>`
        html += `<span style="color:${labelColor}">回撤</span><span style="color:${drawdown >= 0 ? upColor : downColor}">${drawdown >= 0 ? '+' : ''}${drawdown.toFixed(1)}%</span>`
        html += `<span style="color:${labelColor}">幅度</span><span style="color:${upColor}">+${range.toFixed(1)}%</span>`
        html += `<span style="color:${labelColor}">${lo.toFixed(2)}→${hi.toFixed(2)}</span>`
        html += `</span>`
      }
    }
    html += `</div>`

    return html
  }, [data, stockInfo, showMA, activeIndicators, tdxConfig])
  getInfoBarHTMLRef.current = getInfoBarHTML

  // data 变化时重置 infoIdx
  useEffect(() => {
    infoIdxRef.current = data.length - 1
    compactRef.current = false
    userZoomRef.current = null
  }, [data.length])

  // ===== 初始化 chart (只在 chartHeight 变化时重建) =====
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const chart = echarts.init(el, undefined, { renderer: 'canvas' })
    chartRef.current = chart

    // 鼠标移动 → 只更新 ref + DOM，不触发 React re-render
    // 设计原则: 找不到有效数据时保持上次显示，永远不清空信息栏
    chart.on('updateAxisPointer', (event: any) => {
      const axesInfo = event.axesInfo
      if (!axesInfo) return // 鼠标移出图表区域，保持当前显示
      for (const info of Object.values(axesInfo)) {
        const val = (info as any)?.value
        if (val == null) continue
        const d = dataRef.current
        const idx = typeof val === 'number' ? val : d.findIndex(x => x.date === val)
        // 悬停到预测K线: 显示预测值, 并标注「预测」防止误读成真实行情
        const proj = projectionRef.current
        const projIdx = proj && proj.length > 0
          ? (typeof val === 'string' ? proj.findIndex(p => p.label === val) : val - d.length)
          : -1
        if (projIdx >= 0 && proj && projIdx < proj.length) {
          const pb = proj[projIdx]
          const infoEl = infoBarRef.current
          if (infoEl) {
            const clr = pb.close >= pb.open ? THEME.bull : THEME.bear
            const pct = pb.limitPct ? `+${(pb.limitPct * 100).toFixed(0)}%` : ''
            infoEl.innerHTML = `<div style="display:flex;align-items:center;gap:6px;padding:0 8px;font:11px 'JetBrains Mono',monospace;height:20px;flex-wrap:wrap">`
              + `<span style="color:${THEME.bull};font-weight:600">预测·${pb.label}</span>`
              + `<span style="color:${CT().text}">开</span><span style="color:${clr}">${pb.open.toFixed(2)}</span>`
              + `<span style="color:${CT().text}">高</span><span style="color:${THEME.bull}">${pb.high.toFixed(2)}</span>`
              + `<span style="color:${CT().text}">低</span><span style="color:${THEME.bear}">${pb.low.toFixed(2)}</span>`
              + `<span style="color:${CT().text}">收</span><span style="color:${clr};font-weight:600">${pb.close.toFixed(2)}</span>`
              + `<span style="color:${clr}">${pct}</span>`
              + `<span style="color:${CT().text}">(示意, 非真实行情)</span></div>`
          }
          return
        }
        if (idx >= 0 && idx < d.length) {
          if (infoIdxRef.current === idx) return
          infoIdxRef.current = idx
          onHoverDateRef.current?.(d[idx].date)

          // 直接更新信息栏 DOM (通过 ref 读取最新的生成函数)
          const infoEl = infoBarRef.current
          if (infoEl) {
            const html = getInfoBarHTMLRef.current()
            if (html) infoEl.innerHTML = html  // 只在有内容时更新
          }

          // 更新子图 graphic
          triggerInfoBarUpdate()
          return
        }
      }
      // 没有找到有效数据 — 不做任何操作，保持上次显示
    })

    chart.on('click', (params: any) => {
      if (params.componentType === 'markPoint' && params.name) {
        onDateClickRef.current?.(params.name)
        return
      }
      if (params.seriesName !== 'K' || params.dataIndex == null) return
      const d = dataRef.current
      const idx = params.dataIndex
      if (idx >= 0 && idx < d.length) {
        onDateClickRef.current?.(d[idx].date)
      }
    })

    const handlePriceDoubleClick = (event: { offsetX: number; offsetY: number }) => {
      const pixel: [number, number] = [event.offsetX, event.offsetY]
      if (!chart.containPixel({ gridIndex: 0 }, pixel)) return
      const coordinate = chart.convertFromPixel({ xAxisIndex: 0, yAxisIndex: 0 }, pixel)
      const price = Array.isArray(coordinate) ? Number(coordinate[1]) : NaN
      const currentPrice = dataRef.current[dataRef.current.length - 1]?.close
      if (Number.isFinite(price) && price > 0 && Number.isFinite(currentPrice) && currentPrice > 0) {
        onPriceDoubleClickRef.current?.(price, currentPrice)
      }
    }
    chart.getZr().on('dblclick', handlePriceDoubleClick)

    // dataZoom → 只更新 ref，不触发 React re-render
    // compact 变化时需要增量更新 markPoint
    chart.on('dataZoom', () => {
      const opt = chart.getOption() as any
      const zoom = opt?.dataZoom?.[0]
      if (!zoom) return
      userZoomRef.current = { start: zoom.start, end: zoom.end }
      syncChipAxisRef.current()
      applyProjLayoutRef.current()

      const d = dataRef.current
      const total = d.length
      const visibleCount = Math.round(total * (zoom.end - zoom.start) / 100)
      const newCompact = visibleCount > COMPACT_THRESHOLD
      if (newCompact !== compactRef.current) {
        compactRef.current = newCompact
        updateCompactPresentation()
      }
    })

    const ro = new ResizeObserver(() => { chart.resize() })
    ro.observe(el)

    // 手势: 纵向滚 → 缩放 (ECharts 内置); 横向滚 / 触控板两指左右滑 → 平移 K 线
    // 必须挂在 window 捕获阶段: ECharts 把 wheel 处理挂在图表容器本身且会
    // stopImmediatePropagation, 挂容器上抢不到事件。
    const onWheel = (e: WheelEvent) => {
      const dx = e.deltaX || 0
      const dy = e.deltaY || 0
      if (Math.abs(dx) <= Math.abs(dy)) return
      const target = e.target as Node | null
      if (!target || !el.contains(target)) return
      const zoom = (chart.getOption() as any)?.dataZoom?.[0]
      if (!zoom) return
      e.preventDefault()
      e.stopPropagation()
      const width = Math.max(120, chart.getWidth())
      const zStart = Number(zoom.start ?? 0)
      const zEnd = Number(zoom.end ?? 100)
      const span = zEnd - zStart
      // 横滑多少像素就平移对应比例的区间, 手感接近拖动
      const shift = (dx / width) * span
      let start = zStart + shift
      let end = zEnd + shift
      if (start < 0) { end -= start; start = 0 }
      if (end > 100) { start -= end - 100; end = 100; if (start < 0) start = 0 }
      chart.dispatchAction({ type: 'dataZoom', dataZoomIndex: 0, start, end })
    }
    window.addEventListener('wheel', onWheel, { passive: false, capture: true })

    return () => {
      window.removeEventListener('wheel', onWheel, { capture: true } as any)
      chart.off('updateAxisPointer')
      chart.off('click')
      chart.off('dataZoom')
      chart.getZr().off('dblclick', handlePriceDoubleClick)
      ro.disconnect()
      chart.dispose()
      chartRef.current = null
    }
  }, [chartHeight]) // eslint-disable-line react-hooks/exhaustive-deps

  // 缩放跨过紧凑阈值时，仅增量更新标签，不重建整张图。
  function updateCompactPresentation() {
    const chart = chartRef.current
    if (!chart) return
    const mkrs = showMarkersProp ? markers : undefined
    const compact = compactRef.current
    const seriesUpdates: any[] = []
    const markPointData: any[] = []
    for (const m of mkrs ?? []) {
      const idx = dateIndexMap.get(m.date)
      if (idx == null) continue
      const d = data[idx]
      const isBuy = m.kind === 'buy'
      const isSell = m.kind === 'sell'
      if (m.above) {
        const dotColor = m.color ?? (isBuy ? SC().yellow : CT().text)
        if (compact) {
          markPointData.push({
            name: m.date, coord: [m.date, d.high],
            symbol: 'circle', symbolSize: 4, symbolOffset: [0, -10],
            itemStyle: { color: dotColor, cursor: 'pointer' },
            label: { show: false }, z: 100, zlevel: 10,
          })
        } else {
          markPointData.push({
            name: m.date, coord: [m.date, d.high],
            symbol: 'circle', symbolSize: 12, symbolOffset: [0, -2],
            itemStyle: { color: 'transparent' },
            label: {
              show: true, formatter: m.label ?? '', position: 'top', distance: 0,
              color: dotColor, fontSize: 10, fontWeight: 'normal',
              fontFamily: 'JetBrains Mono, monospace',
            },
            z: 100, zlevel: 10,
          })
        }
      } else {
        markPointData.push({
          name: m.label ?? '',
          coord: [m.date, isBuy ? d.low : d.high],
          symbol: 'arrow', symbolSize: 12,
          symbolRotate: isBuy ? 0 : 180,
          symbolOffset: isBuy ? [0, '60%'] : [0, '-60%'],
          itemStyle: { color: isBuy ? THEME.bull : isSell ? THEME.bear : CT().text },
          label: {
            show: !!m.label, formatter: m.label ?? '',
            position: isBuy ? 'bottom' : 'top', distance: 8,
            color: CT().text, fontSize: 10,
            fontFamily: 'JetBrains Mono, monospace',
          },
        })
      }
    }
    if (mkrs?.length) {
      seriesUpdates.push({
        name: 'K',
        markPoint: markPointData.length > 0 ? { data: markPointData, animation: false } : undefined,
      })
    }
    if (activeIndicatorsRef.current.includes('vol')) {
      seriesUpdates.push({
        name: '成交量',
        label: { show: volumeCompareRef.current.enabled && !compact },
      })
    }
    if (seriesUpdates.length > 0) chart.setOption({ series: seriesUpdates })
  }

  // ===== 核心: 仅在数据/配置变更时全量 setOption =====
  useEffect(() => {
    const chart = chartRef.current
    if (!chart) return

    const option = buildOption(
      data, dates, dateIndexMap,
      showMarkersProp ? markers : undefined,
      ranges,
      priceLines,
      showMA, compactRef.current,
      activeIndicators, chartHeight, chart.getWidth(),
      infoIdxRef.current,
      linkedPrice,
      volumeCompare,
      projectionRef.current,
      chipsRef.current,
      chipAxisRef.current,
      formulaOverlayRef.current,
      tdxConfigRef.current,
      projLayoutRef.current,
    )

    chart.setOption(scaleFonts(option), true)

    // 记录筹码面板当前基线, 后续换日期只做补间, 不再全量重建
    const c0 = chipsRef.current
    chipBuiltRef.current = c0 && c0.levels.length > 0 ? { date: c0.date ?? null } : null
    if (c0 && c0.levels.length > 0) {
      const bars0 = chipBarsFor(c0)
      chipPrevRef.current = { prices: bars0.prices, fracs: bars0.data.map(d => d[0]), close: bars0.close }
    }

    // 恢复用户缩放位置
    const zoom = userZoomRef.current
    if (zoom) {
      chart.dispatchAction({ type: 'dataZoom', start: zoom.start, end: zoom.end })
    } else {
      chart.dispatchAction({ type: 'dataZoom', start: initialZoom.start, end: initialZoom.end })
    }

    // 筹码分布价格轴跟随主图当前区间 (主图 scale+boundaryGap 3%)
    syncChipAxisRef.current = () => {
      const idx = chipAxisRef.current.yIdx
      if (idx == null) return
      const model: any = (chart as any).getModel?.()
      const ext = model?.getComponent('yAxis', 0)?.axis?.scale?.getExtent?.()
      if (!ext || !Number.isFinite(ext[0]) || !Number.isFinite(ext[1])) return
      const pad = Math.max((ext[1] - ext[0]) * 0.03, ext[1] * 0.001)
      const yLen = ((chart.getOption() as any)?.yAxis?.length ?? idx + 1)
      const patch = Array.from({ length: yLen }, (_, i) => (
        i === idx ? { min: ext[0] - pad, max: ext[1] + pad } : {}
      ))
      chart.setOption({ yAxis: patch }, { lazyUpdate: true })
    }
    syncChipAxisRef.current()

    // 预测区精调: 用主图真实类目宽度算柱宽和区域宽度, 让预测K线跟真实蜡烛一模一样粗
    applyProjLayoutRef.current = () => {
      const ch = chartRef.current
      const L = projLayoutRef.current
      const proj = projectionRef.current
      if (!ch || !proj || proj.length === 0 || L.projGrid < 0) return
      let catW = 0
      try {
        const a = ch.convertToPixel({ xAxisIndex: 0 }, 0) as number
        const b = ch.convertToPixel({ xAxisIndex: 0 }, 1) as number
        catW = Math.abs(b - a)
      } catch { return }
      if (!Number.isFinite(catW) || catW <= 0) return
      const fullW = ch.getWidth()
      const zoneW = Math.max(catW * (proj.length + 1.4), 34)
      const chipLeft = chipsRef.current && chipsRef.current.levels.length > 0 ? fullW * 0.83 : fullW - 8
      const projLeft = chipLeft - zoneW
      const mainRight = Math.max(fullW - projLeft - 6, 20)
      const gridsOpt = (ch.getOption() as any)?.grid ?? []
      const gridPatch: any[] = gridsOpt.map(() => ({}))
      // 主图 + 各副图右边界统一
      gridPatch[0] = { right: mainRight }
      const subCount = L.subGrids.length
      for (let i = 0; i < subCount; i++) gridPatch[L.subGrids[i]] = { right: mainRight }
      if (L.projGrid >= 0) gridPatch[L.projGrid] = { left: projLeft, right: fullW - chipLeft }
      if (L.volGrid >= 0) gridPatch[L.volGrid] = { left: projLeft, right: fullW - chipLeft }
      ch.setOption({
        grid: gridPatch,
        series: [
          { name: '预测K', barWidth: Math.max(2, catW * 0.6) },
          { name: '预测量', barWidth: Math.max(2, catW * 0.6) },
        ],
      }, { lazyUpdate: true })
    }
    applyProjLayoutRef.current()

    // 初始信息栏
    const infoEl = infoBarRef.current
    if (infoEl) {
      infoEl.innerHTML = scalePxHtml(getInfoBarHTML())
    }
  }, [data, markers, ranges, priceLines, linkedPrice, showMA, showMarkersProp, activeIndicators, volumeCompare, chartHeight, dates, dateIndexMap, initialZoom, getInfoBarHTML, theme, projection, chipsActive, formulaOverlay, tdxConfig, fontScale])

  // ===== 筹码按日期切换: 只更新该系列数据 + 180ms 补间 (不再全量 setOption) =====
  useEffect(() => {
    const chart = chartRef.current
    const cur = chips
    if (!chart || !cur || !cur.levels.length) return
    if (!chipBuiltRef.current) return // 面板尚未建立(由全量重建负责)
    const dateKey = cur.date ?? null
    if (chipBuiltRef.current.date === dateKey) return
    chipBuiltRef.current.date = dateKey

    const bars = chipBarsFor(cur)
    const prev = chipPrevRef.current
    // 目标网格上的起点: 若上一日网格相同(同一序列接口)则逐档对齐, 否则按价格采样
    const sameGrid = prev != null && prev.prices.length === bars.prices.length
      && Math.abs((prev.prices[0] ?? 0) - (bars.prices[0] ?? 0)) < 1e-6
      && Math.abs((prev.prices[prev.prices.length - 1] ?? 0) - (bars.prices[bars.prices.length - 1] ?? 0)) < 1e-6
    const fromFracs = prev
      ? (sameGrid ? prev.fracs : bars.prices.map(p => sampleChipFrac(prev.prices, prev.fracs, p)))
      : bars.data.map(d => d[0])
    const fromClose = prev?.close ?? bars.close

    if (chipAnimRef.current != null) cancelAnimationFrame(chipAnimRef.current)
    const prevSnapshot = { prices: bars.prices, fracs: bars.data.map(d => d[0]), close: bars.close }
    const t0 = performance.now()
    const dur = 180
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / dur)
      const ease = 1 - Math.pow(1 - k, 3)
      const data = bars.data.map((d, i) => {
        const f0 = fromFracs[i] ?? d[0]
        return [f0 + (d[0] - f0) * ease, d[1], d[2]]
      })
      const patch: any = { series: [{ id: CHIP_BARS_ID, data }] }
      if (bars.close != null) {
        const closeNow = fromClose != null ? fromClose + (bars.close - fromClose) * ease : bars.close
        patch.series.push({ id: CHIP_CLOSE_ID, data: [[0, closeNow], [1, closeNow]] })
      }
      chart.setOption(patch, { lazyUpdate: true })
      if (k < 1) {
        chipAnimRef.current = requestAnimationFrame(step)
      } else {
        chipAnimRef.current = null
        chipPrevRef.current = prevSnapshot
      }
    }
    chipAnimRef.current = requestAnimationFrame(step)
  }, [chips])

  useEffect(() => () => {
    if (chipAnimRef.current != null) cancelAnimationFrame(chipAnimRef.current)
  }, [])

  // 渲染信息栏容器 (内容由 JS 直接写入)
  const initialHTML = useMemo(() => {
    // 信息栏标签用高对比色, 暗色纯白/亮色近黑
    const infoLabel = getTheme() === 'dark' ? '#FFFFFF' : '#111827'
    const idx = data.length - 1
    const d = idx >= 0 && idx < data.length ? data[idx] : null
    if (!d) return ''
    const floatShares = stockInfo?.float_shares
    const turnoverRate = floatShares && d.volume ? (d.volume * 100 / floatShares * 100) : null
    let html = `<div style="display:flex;align-items:center;gap:3px;padding:0 6px;font:11px 'JetBrains Mono',monospace;height:20px;flex-wrap:wrap">`
    html += `<span style="color:${infoLabel}">${d.date}</span>`
    html += `<span style="color:${infoLabel}">开</span>`
    html += `<span style="color:${d.open >= d.close ? THEME.bear : THEME.bull}">${d.open.toFixed(2)}</span>`
    html += `<span style="color:${infoLabel}">高</span>`
    html += `<span style="color:${THEME.bull}">${d.high.toFixed(2)}</span>`
    html += `<span style="color:${infoLabel}">低</span>`
    html += `<span style="color:${THEME.bear}">${d.low.toFixed(2)}</span>`
    html += `<span style="color:${infoLabel}">收</span>`
    const prevClose0 = data[idx-1]?.close ?? d.close
    const clr0 = d.close >= prevClose0 ? THEME.bull : THEME.bear
    html += `<span style="color:${clr0};font-weight:600">${d.close.toFixed(2)}</span>`
    // 涨跌幅 (收盘后, 换手前; 和收间隔一些距离)
    if (idx > 0) {
      const chgPct0 = ((d.close - prevClose0) / prevClose0 * 100)
      html += `<span style="color:${clr0};margin-left:5px">${chgPct0 >= 0 ? '+' : ''}${chgPct0.toFixed(2)}%</span>`
    }
    if (turnoverRate != null) {
      html += `<span style="color:${infoLabel}">换手</span>`
      html += `<span style="color:${infoLabel}">${turnoverRate.toFixed(2)}%</span>`
    }
    html += `</div>`
    if (showMA) {
      html += `<div style="display:flex;align-items:center;gap:6px;padding:0 6px;font:11px 'JetBrains Mono',monospace;height:20px;flex-wrap:wrap">`
      if (d.ma5 != null) html += `<span style="color:${THEME.ma5}">MA5:${Number(d.ma5).toFixed(2)}</span>`
      if (d.ma10 != null) html += `<span style="color:${THEME.ma10}">MA10:${Number(d.ma10).toFixed(2)}</span>`
      if (d.ma20 != null) html += `<span style="color:${THEME.ma20}">MA20:${Number(d.ma20).toFixed(2)}</span>`
      if (d.ma60 != null) html += `<span style="color:${THEME.ma60}">MA60:${Number(d.ma60).toFixed(2)}</span>`
      if (d.boll_upper != null && activeIndicators.includes('boll')) {
        html += `<span style="color:#E879F9">BOLL:${Number(d.boll_upper).toFixed(2)}/${Number(d.ma20).toFixed(2)}/${Number(d.boll_lower).toFixed(2)}</span>`
      }
      html += `</div>`
    }
    return html
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const chipBandData = chips
    ? (chipBand === '70' ? chips.percent70 : chips.percent90)
    : undefined
  const chipProfit = chips?.profit_ratio
  const chipAvgCost = chips?.avg_cost ?? chips?.cost50
  const fmt2 = (v: number | null | undefined) => (v != null && Number.isFinite(v) ? v.toFixed(2) : '--')
  // F10 面板用到的金额压缩与高度
  const f10Yi = (v: number | null | undefined) => {
    if (v == null || !Number.isFinite(v)) return '--'
    if (Math.abs(v) >= 1e8) return `${(v / 1e8).toFixed(2)}亿`
    if (Math.abs(v) >= 1e4) return `${(v / 1e4).toFixed(0)}万`
    return v.toFixed(0)
  }
  const f10Pct = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '--' : `${(v * 100).toFixed(2)}%`)
  // 浮窗/信息块的高对比配色 (暗色用亮字, 亮色用深字, 保证两种主题都清楚)
  const isDarkTheme = getTheme() === 'dark'
  const ovText = isDarkTheme ? '#FFFFFF' : '#111827'
  const ovLabel = isDarkTheme ? '#E4E4E7' : '#1F2937'
  const ovMuted = isDarkTheme ? '#A1A1AA' : '#4B5563'
  const ovBg = isDarkTheme ? 'rgba(24,24,27,0.94)' : 'rgba(255,255,255,0.97)'
  const ovBorder = isDarkTheme ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.16)'

  return (
    <div className="w-full">
      {/* 主图信息栏 — 内容由 JS 直接操作 innerHTML */}
      {showInfoBar && (
        <div ref={infoBarRef} style={{ backgroundColor: CT().infoBarBg }}
          dangerouslySetInnerHTML={{ __html: scalePxHtml(initialHTML) }} />
      )}

      {/* ECharts canvas */}
      <div className="relative w-full">
        <div ref={containerRef} className="w-full" style={{ height: chartHeight }} />

        {/* 每个副图顶部右侧的槽位切换器: 点开可把该槽换成其它未展示的副图 */}
        {activeSubDefs.length > 0 && onSwapSub && (
          <div className="pointer-events-none absolute inset-0 z-20">
            {(() => {
              let acc = 0
              return activeSubDefs.map((def, i) => {
                const top = chartHeight - subTotalH + acc
                acc += INFO_BAR_H + def.height + SUB_GAP_PX
                return (
                  <div key={def.key} className="pointer-events-auto absolute" style={{ top: top + 1, right: 'calc(17% + 6px)' }}>
                    <button
                      type="button"
                      onClick={() => setSubMenuSlot(v => v === i ? null : i)}
                      title="切换这个副图显示什么指标"
                      className="flex h-4 items-center gap-0.5 rounded border border-border/60 bg-elevated/80 px-1 text-[0.5625rem] font-mono text-secondary backdrop-blur-sm transition-colors hover:border-accent/60 hover:text-foreground"
                    >
                      {def.label}
                      <svg width="7" height="7" viewBox="0 0 8 8" className="opacity-70"><path d="M1 3l3 3 3-3" stroke="currentColor" strokeWidth="1.2" fill="none" /></svg>
                    </button>
                    {subMenuSlot === i && (
                      <div className="absolute right-0 top-5 z-30 w-28 rounded border border-border bg-panel p-1 shadow-xl">
                        <div className="px-1 pb-1 text-[0.5625rem] text-muted">替换为</div>
                        {SUB_CHARTS.map(opt => {
                          const usedElsewhere = activeIndicators.includes(opt.key) && opt.key !== def.key
                          return (
                            <button
                              key={opt.key}
                              onClick={() => { onSwapSub(def.key, opt.key); setSubMenuSlot(null) }}
                              className={`flex w-full items-center justify-between rounded px-1 py-0.5 text-left text-[0.625rem] font-mono transition-colors ${
                                opt.key === def.key
                                  ? 'text-accent'
                                  : usedElsewhere
                                    ? 'text-muted hover:bg-elevated/60'
                                    : 'text-secondary hover:bg-elevated/60'
                              }`}
                              title={usedElsewhere ? '与已显示的副图互换位置' : '显示该副图'}
                            >
                              {opt.label}
                              {opt.key === def.key && <span>✓</span>}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })
            })()}
          </div>
        )}

        {/* 筹码统计: 副图右侧空白列, 纵向排列(获利/处获利盘/成本/集中度/区间) */}
        {chipsActive && chipRowTop >= 0 && (
          <div style={{
            position: 'absolute',
            right: 10,
            top: chipRowTop,
            width: 'calc(17% - 16px)',
            display: 'flex',
            flexDirection: 'column',
            gap: 1,
            padding: '3px 6px 5px',
            background: ovBg,
            backdropFilter: 'blur(2px)',
            border: `1px solid ${ovBorder}`,
            borderRadius: 4,
            zIndex: 6,
            pointerEvents: 'none',
            fontFamily: 'JetBrains Mono, monospace',
            fontSize: 10.5,
            lineHeight: '14px',
            color: ovLabel,
            whiteSpace: 'nowrap',
          }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, marginBottom: 1 }}>
              <span style={{ color: ovLabel }}>{chips?.date ? `${chips.date.slice(5)} 获利` : '获利比例'}</span>
              <span style={{ marginLeft: 'auto', color: THEME.bull, fontWeight: 700 }}>
                {chipProfit != null ? `${chipProfit.toFixed(1)}%` : '--'}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <span style={{ color: THEME.bull }}>{fmt2(chips?.close)}处获利</span>
              <span style={{ marginLeft: 'auto', color: ovText }}>
                {chipProfit != null ? `${chipProfit.toFixed(1)}%` : '--'}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <span style={{ color: ovLabel }}>平均成本</span>
              <span style={{ marginLeft: 'auto', color: ovText }}>{fmt2(chipAvgCost)}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 3, marginTop: 1 }}>
              {(['90', '70'] as ChipPercentKey[]).map(band => (
                <button
                  key={band}
                  type="button"
                  onClick={() => onChipBandChange?.(band)}
                  style={{
                    height: 13, padding: '0 4px', borderRadius: 2, cursor: 'pointer',
                    fontSize: 8.5, fontFamily: 'inherit', lineHeight: 1,
                    pointerEvents: 'auto',
                    color: chipBand === band ? '#fff' : ovLabel,
                    background: chipBand === band ? '#3B82F6' : 'transparent',
                    border: `1px solid ${chipBand === band ? '#3B82F6' : CT().border}`,
                  }}
                >{band}%</button>
              ))}
              <span style={{ marginLeft: 'auto', color: ovLabel }}>集中度</span>
              <span style={{ color: ovText }}>{chipBandData ? `${(chipBandData.concentration * 100).toFixed(1)}%` : '--'}</span>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <span style={{ color: ovLabel }}>价格区间</span>
              <span style={{ marginLeft: 'auto', color: ovText }}>
                {chipBandData ? `${fmt2(chipBandData.range[0])}-${fmt2(chipBandData.range[1])}` : '--'}
              </span>
            </div>
          </div>
        )}

        {/* F10 面板: 筹码峰下方的空白区展示 十大股东 / 主营业务 / 营收构成 */}
        {f10 && f10Top >= 0 && (f10.main_business || f10.revenue || (f10.holders && f10.holders.length > 0)) && (
          <div style={{
            position: 'absolute',
            right: 10,
            top: f10Top,
            bottom: 8,
            width: 'calc(17% - 16px)',
            overflowY: 'auto',
            overflowX: 'hidden',
            boxSizing: 'border-box',
            padding: '5px 7px 7px',
            background: ovBg,
            backdropFilter: 'blur(2px)',
            border: `1px solid ${ovBorder}`,
            borderRadius: 4,
            fontFamily: 'JetBrains Mono, monospace',
            fontSize: 10.5,
            lineHeight: '15px',
            color: ovLabel,
            zIndex: 5,
            pointerEvents: 'auto',
          }}>
            {/* 1. 十大流通股东变化 */}
            {f10.holders && f10.holders.length > 0 && (
              <div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, marginBottom: 3 }}>
                  <span style={{ color: ovText, fontWeight: 700 }}>十大流通股东</span>
                  {f10.holders_date && (
                    <span style={{ marginLeft: 'auto', fontSize: 8.5, color: ovMuted }}>{f10.holders_date}</span>
                  )}
                </div>
                {f10.holders.slice(0, 6).map(h => {
                  const chg = (h.change || '').replace('增持', '增').replace('减持', '减')
                  const chgColor = chg.includes('增') ? THEME.bull : chg.includes('减') ? THEME.bear : chg.includes('新进') ? '#3B82F6' : ovLabel
                  return (
                    <div key={h.rank ?? h.name} style={{ display: 'flex', gap: 4, alignItems: 'baseline' }}>
                      <span style={{ color: ovLabel, width: 10, flex: '0 0 10px' }}>{h.rank}</span>
                      <span title={h.name} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, color: ovText }}>
                        {h.name}
                      </span>
                      <span style={{ color: ovText, flex: '0 0 auto', fontWeight: 600 }}>
                        {h.ratio != null ? `${h.ratio.toFixed(2)}%` : '--'}
                      </span>
                      <span style={{ color: chgColor, flex: '0 0 24px', textAlign: 'right' }}>{chg || ''}</span>
                    </div>
                  )
                })}
              </div>
            )}

            {/* 2. 主营业务 */}
            {f10.main_business && (
              <div style={{ marginTop: 6, borderTop: `1px solid ${CT().border}`, paddingTop: 5 }}>
                <div style={{ color: ovText, fontWeight: 700, marginBottom: 2 }}>主营业务</div>
                <div title={f10.business_scope || f10.main_business} style={{ color: ovLabel }}>
                  {f10.main_business}
                </div>
              </div>
            )}

            {/* 3. 营收与构成 */}
            {f10.revenue && (
              <div style={{ marginTop: 6, borderTop: `1px solid ${CT().border}`, paddingTop: 5 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, marginBottom: 2 }}>
                  <span style={{ color: ovText, fontWeight: 700 }}>营收构成</span>
                  <span style={{ marginLeft: 'auto', fontSize: 8.5, color: ovMuted }}>{f10.revenue.report}</span>
                </div>
                <div style={{ display: 'flex', gap: 4, marginBottom: 3 }}>
                  <span style={{ color: ovLabel }}>营收</span>
                  <span style={{ color: THEME.bull, fontWeight: 700 }}>{f10Yi(f10.revenue.total_income)}</span>
                </div>
                {(f10.revenue.by_product.length ? f10.revenue.by_product : f10.revenue.by_industry).slice(0, 6).map(item => (
                  <div key={item.name} style={{ marginBottom: 3 }}>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <span title={item.name} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{item.name}</span>
                      <span style={{ flex: '0 0 auto', color: ovText, fontWeight: 600 }}>{f10Yi(item.income)}</span>
                      <span style={{ flex: '0 0 34px', textAlign: 'right', color: ovLabel }}>{f10Pct(item.ratio)}</span>
                    </div>
                    <div style={{ height: 3, marginTop: 1, borderRadius: 2, background: CT().fillSubtle, overflow: 'hidden' }}>
                      <div style={{
                        width: `${Math.min(100, Math.max(0, (item.ratio ?? 0) * 100))}%`,
                        height: '100%',
                        background: '#3B82F6',
                        borderRadius: 2,
                      }} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
