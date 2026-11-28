import type { MinuteKlineRow } from '@/lib/api'

export function formatMinuteTime(datetime: string): string {
  const match = datetime.match(/(\d{2}):(\d{2})/)
  if (!match) return datetime.slice(11, 16)
  const rawHour = parseInt(match[1], 10)
  // 各数据源时间口径不一致: TickFlow 给的是 UTC (需 +8 换到北京时间),
  // 选股通/东财 直接给北京时间。用小时区间区分, 避免本地时间被二次 +8 导致错位:
  // 交易时段(9~15)视为已是本地时间, 其余(01~07 的 UTC)才补 8 小时。
  const hour = rawHour >= 9 && rawHour <= 15 ? rawHour : (rawHour + 8) % 24
  return `${String(hour).padStart(2, '0')}:${match[2]}`
}

export function computeIntradayAverage(data: MinuteKlineRow[]): number[] {
  // 成交量单位各源不同: 选股通/东财(股), TickFlow(手)。用 amount/volume 与 close 的
  // 量级关系自适应, 避免均价被放大/缩小 100 倍(超出 Y 轴范围后整条线不可见)。
  const result: number[] = []
  let amount = 0
  let volume = 0
  for (const row of data) {
    amount += row.amount
    volume += row.volume
    if (volume <= 0) {
      result.push(row.close)
      continue
    }
    const raw = amount / volume
    result.push(raw > row.close * 3 ? amount / (volume * 100) : raw)
  }
  return result
}

function generateFullDayTimes(): string[] {
  const times: string[] = []
  for (let hour = 9; hour <= 11; hour++) {
    const startMinute = hour === 9 ? 30 : 0
    const endMinute = hour === 11 ? 30 : 59
    for (let minute = startMinute; minute <= endMinute; minute++) {
      times.push(`${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`)
    }
  }
  for (let hour = 13; hour <= 15; hour++) {
    const endMinute = hour === 15 ? 0 : 59
    for (let minute = 0; minute <= endMinute; minute++) {
      times.push(`${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`)
    }
  }
  return times
}

export const FULL_DAY_TIMES = generateFullDayTimes()
