// 序列色 (K线/成交量/均线) 按主题分档
//
// 亮色主题下把红绿和均线整体压深一档: 白/浅灰底上细线太淡会"眼花",
// 描边比填充深, 蜡烛轮廓才清楚。暗色主题沿用原来的高饱和配色。
import { getTheme, type Theme } from '@/lib/theme'

export interface SeriesPalette {
  /** 阳线/涨 填充 */
  bull: string
  /** 阴线/跌 填充 */
  bear: string
  /** 阳线描边 (比填充深一档) */
  bullBorder: string
  /** 阴线描边 */
  bearBorder: string
  /** 成交量柱 涨 / 跌 */
  volUp: string
  volDown: string
  /** 指标图里的黄线 (亮色底上用深黄, 否则看不清) */
  yellow: string
  /** 成交量均线 VOL5 / VOL10 */
  volMa5: string
  volMa10: string
  /** 公式/主图信号标注: S(卖出) 深绿, B(买入) 深红 */
  markS: string
  markB: string
  /** 主图均线 MA5 / MA10 / MA20 / MA60 */
  ma5: string
  ma10: string
  ma20: string
  ma60: string
}

const DARK: SeriesPalette = {
  bull: '#C74040',
  bear: '#2D9B65',
  bullBorder: '#C74040',
  bearBorder: '#2D9B65',
  volUp: 'rgba(240,68,56,0.60)',
  volDown: 'rgba(18,183,106,0.60)',
  yellow: '#FACC15',
  volMa5: '#FACC15',
  volMa10: '#8B5CF6',
  markS: '#F5C542',
  markB: '#F5C542',
  ma5: '#A1A1AA',
  ma10: '#3B82F6',
  ma20: '#F97316',
  ma60: '#8B5CF6',
}

const LIGHT: SeriesPalette = {
  bull: '#D23B36',
  bear: '#12855A',
  bullBorder: '#9F2D2A',
  bearBorder: '#0C6243',
  volUp: 'rgba(210,59,54,0.85)',
  volDown: 'rgba(18,133,90,0.85)',
  yellow: '#B45309',
  volMa5: '#CA8A04',
  volMa10: '#6D28D9',
  markS: '#0B7A47',
  markB: '#B91C1C',
  ma5: '#64748B',
  ma10: '#1D4ED8',
  ma20: '#C2410C',
  ma60: '#6D28D9',
}

export function seriesColors(theme?: Theme): SeriesPalette {
  return (theme ?? getTheme()) === 'dark' ? DARK : LIGHT
}

/** 渲染时取当前主题的序列色 */
export const SC = () => seriesColors()
