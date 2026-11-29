/**
 * 个股日K信息条（StockInfoBar Row 2）的指标自定义配置。
 *
 * 与自选列表列配置同源：复用 list-columns 的通用列模型与合并/序列化底座，
 * 仅做纯 localStorage 同步持久化（无后端双写）。个股预览弹窗与回测成交K线
 * Modal 共用同一份配置。
 */

import { storage } from '@/lib/storage'
import {
  buildExtColumnsParam as buildExtColumnsParamBase,
  mergeColumns as mergeColumnsBase,
  serializeColumns as serializeColumnsBase,
  type ColumnConfig,
  type ColumnGroup,
} from '@/lib/list-columns'

export type { ColumnConfig, ColumnGroup }

// ===== 内置指标注册表 =====

export const BUILTIN_INFO_FIELDS: ColumnConfig[] = [
  // 规模
  { id: 'builtin:market_cap', source: { type: 'builtin', key: 'market_cap' }, label: '市值', visible: true, align: 'left' },
  { id: 'builtin:float_market_cap', source: { type: 'builtin', key: 'float_market_cap' }, label: '流通值', visible: true, align: 'left' },
  // 成交
  { id: 'builtin:turnover', source: { type: 'builtin', key: 'turnover' }, label: '换手', visible: true, align: 'left' },
  { id: 'builtin:volume', source: { type: 'builtin', key: 'volume' }, label: '成交量', visible: false, align: 'left' },
  { id: 'builtin:amplitude', source: { type: 'builtin', key: 'amplitude' }, label: '振幅', visible: false, align: 'left' },
  // 行情
  { id: 'builtin:open', source: { type: 'builtin', key: 'open' }, label: '开盘', visible: false, align: 'left' },
  { id: 'builtin:high', source: { type: 'builtin', key: 'high' }, label: '最高', visible: false, align: 'left' },
  { id: 'builtin:low', source: { type: 'builtin', key: 'low' }, label: '最低', visible: false, align: 'left' },
  // 位置与涨停
  { id: 'builtin:limit_up_price', source: { type: 'builtin', key: 'limit_up_price' }, label: '涨停价', visible: true, align: 'left' },
  { id: 'builtin:rebound', source: { type: 'builtin', key: 'rebound' }, label: '低点反弹', visible: true, align: 'left' },
  { id: 'builtin:drawdown', source: { type: 'builtin', key: 'drawdown' }, label: '高点回撤', visible: true, align: 'left' },
  { id: 'builtin:range_pct', source: { type: 'builtin', key: 'range_pct' }, label: '区间幅度', visible: true, align: 'left' },
  // 财务（数据来自 financials metrics 接口，默认隐藏；pe_ttm/pb 用 close 现算）
  { id: 'builtin:eps', source: { type: 'builtin', key: 'eps' }, label: 'EPS', visible: true, align: 'left' },
  { id: 'builtin:bps', source: { type: 'builtin', key: 'bps' }, label: 'BPS', visible: true, align: 'left' },
  { id: 'builtin:roe', source: { type: 'builtin', key: 'roe' }, label: 'ROE', visible: true, align: 'left' },
  { id: 'builtin:pe_ttm', source: { type: 'builtin', key: 'pe_ttm' }, label: 'PE', visible: true, align: 'left' },
  { id: 'builtin:pb', source: { type: 'builtin', key: 'pb' }, label: 'PB', visible: true, align: 'left' },
  { id: 'builtin:gross_margin', source: { type: 'builtin', key: 'gross_margin' }, label: '毛利率', visible: true, align: 'left' },
  { id: 'builtin:net_margin', source: { type: 'builtin', key: 'net_margin' }, label: '净利率', visible: true, align: 'left' },
  { id: 'builtin:debt_ratio', source: { type: 'builtin', key: 'debt_ratio' }, label: '负债率', visible: true, align: 'left' },
  { id: 'builtin:revenue_yoy', source: { type: 'builtin', key: 'revenue_yoy' }, label: '营收增速', visible: true, align: 'left' },
  { id: 'builtin:net_income_yoy', source: { type: 'builtin', key: 'net_income_yoy' }, label: '净利增速', visible: true, align: 'left' },
  { id: 'builtin:revenue', source: { type: 'builtin', key: 'revenue' }, label: '营收', visible: true, align: 'left' },
  { id: 'builtin:net_income', source: { type: 'builtin', key: 'net_income' }, label: '净利润', visible: true, align: 'left' },
  { id: 'builtin:holder_num', source: { type: 'builtin', key: 'holder_num' }, label: '股东数', visible: true, align: 'left' },
  { id: 'builtin:avg_hold', source: { type: 'builtin', key: 'avg_hold' }, label: '人均持股', visible: true, align: 'left' },
]

export const INFO_GROUPS: ColumnGroup[] = [
  { id: 'scale', label: '规模', icon: '🏦', keys: ['market_cap', 'float_market_cap'] },
  { id: 'volume', label: '成交', icon: '📊', keys: ['turnover', 'volume', 'amplitude'] },
  { id: 'quote', label: '行情', icon: '📈', keys: ['open', 'high', 'low', 'limit_up_price', 'rebound', 'drawdown', 'range_pct'] },
  { id: 'finance', label: '财务', icon: '📋', keys: ['revenue', 'net_income', 'eps', 'bps', 'roe', 'pe_ttm', 'pb', 'gross_margin', 'net_margin', 'debt_ratio', 'revenue_yoy', 'net_income_yoy'] },
  { id: 'holder', label: '筹码', icon: '👥', keys: ['holder_num', 'avg_hold'] },
]

// ===== localStorage 持久化 =====

/** 加载信息条指标配置：localStorage → 默认值，自动补齐新增默认项。 */
export function loadInfoFields(): ColumnConfig[] {
  const saved = storage.stockInfoBarFields.get([]) as ColumnConfig[]
  if (saved.length === 0) return [...BUILTIN_INFO_FIELDS]
  return mergeFields(saved, BUILTIN_INFO_FIELDS)
}

/** 保存信息条指标配置：localStorage 即时生效 + 后端持久化（失败静默降级）。 */
export function saveInfoFields(columns: ColumnConfig[]): void {
  const saveable = serializeFields(columns)
  storage.stockInfoBarFields.set(saveable)
  void (async () => {
    try {
      const { api } = await import('@/lib/api')
      await api.updateInfoBarColumns(saveable)
    } catch {
      // 后端不可用时 localStorage 仍然有效
    }
  })()
}

/** 异步加载：优先后端（跨域名/跨设备一致），回退 localStorage，最后默认值。 */
export async function loadInfoFieldsRemote(): Promise<ColumnConfig[]> {
  try {
    const { api } = await import('@/lib/api')
    const res = await api.infoBarColumns()
    if (res.columns && res.columns.length > 0) {
      const merged = mergeFields(res.columns as ColumnConfig[], BUILTIN_INFO_FIELDS)
      storage.stockInfoBarFields.set(serializeFields(merged))
      return merged
    }
    // 后端还没有配置（首次部署 / 老用户）: 以本机配置为基线回写一次,
    // 这样其它域名打开时就能直接拿到同一份，不会再各配各的。
    const local = loadInfoFields()
    void api.updateInfoBarColumns(serializeFields(local)).catch(() => {})
    return local
  } catch {
    // 忽略，走本地
  }
  return loadInfoFields()
}

/** 序列化（此处无 pinned/action 列，直接用底座默认实现）。 */
function serializeFields(columns: ColumnConfig[]): ColumnConfig[] {
  return serializeColumnsBase(columns)
}

/** 从信息条字段配置中提取 ext 列参数（逗号分隔 config_id.field_name），用于 klineDaily 接口。 */
export function buildInfoExtColumnsParam(columns: ColumnConfig[]): string {
  return buildExtColumnsParamBase(columns)
}

/** 合并用户保存的配置与默认配置。 */
function mergeFields(saved: ColumnConfig[], defaults: ColumnConfig[]): ColumnConfig[] {
  // 无固定列，传入空的 pinnedFirstIds 跳过「代码置顶」逻辑
  return mergeColumnsBase(saved, defaults, { pinnedFirstIds: [] })
}
