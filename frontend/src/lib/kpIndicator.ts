// 「控盘」副图 (通达信经典指标) 的前端实现
//
// 原公式:
//   VAR1:=EMA(EMA(CLOSE,9),9);
//   控盘:=(VAR1-REF(VAR1,1))/REF(VAR1,1)*1000;
//   STICKLINE(控盘<0, ...)                 白: 无庄/走弱
//   STICKLINE(控盘>REF(控盘,1) AND 控盘>0)  红: 有庄, 力度加强
//   STICKLINE(VAR2>50 AND COST(85)<CLOSE AND 控盘>0) 品红: 高度控盘
//   STICKLINE(控盘<REF(控盘,1) AND 控盘>0)  黄: 控盘回落(主力出货)
//   A10:=CROSS(控盘,0); 开始控盘 打绿标
//
// 这里算的 KP 与公式完全一致(双 EMA9 的一阶变化率×1000);
// 高度控盘需要 WINNER(CLOSE*0.95)>50 与 COST(85)<CLOSE, 前端没有筹码分布,
// 用日K自带的 cost50 近似: cost50 是当日筹码成本中位, WINNER(0.95C)>50
// 等价于中位成本低于 0.95×现价, 也就是 cost50 < 0.95*close。

export type KpState = 'weak' | 'rising' | 'falling' | 'strong'

export interface KpFields {
  /** 控盘值 (千分制变化率) */
  kp?: number | null
  /** 当日颜色档位 */
  kpState?: KpState | null
  /** 当天控盘由负转正 (绿标) */
  kpStart?: boolean | null
}

function ema(values: (number | null)[], n: number): (number | null)[] {
  const k = 2 / (n + 1)
  const out: (number | null)[] = []
  let prev: number | null = null
  for (const v of values) {
    if (v == null || !Number.isFinite(v)) {
      out.push(prev)
      continue
    }
    prev = prev == null ? v : v * k + prev * (1 - k)
    out.push(prev)
  }
  return out
}

/** 给日K行补上控盘值/颜色档位/翻正标记 (原地返回新数组) */
export function withKpSeries<T extends { close: number; cost50?: number | null }>(rows: T[]): (T & KpFields)[] {
  const closes = rows.map(r => (Number.isFinite(r.close) ? Number(r.close) : null))
  const smooth = ema(ema(closes, 9), 9)
  let prevKp: number | null = null
  return rows.map((row, i) => {
    const cur = smooth[i]
    const before = i > 0 ? smooth[i - 1] : null
    let kp: number | null = null
    if (cur != null && before != null && before !== 0) {
      kp = ((cur - before) / before) * 1000
    }
    let kpState: KpState | null = null
    if (kp != null) {
      const close = Number(row.close)
      const cost50 = row.cost50 != null && Number.isFinite(Number(row.cost50)) ? Number(row.cost50) : null
      if (kp < 0) kpState = 'weak'
      else if (prevKp != null && kp < prevKp) kpState = 'falling'
      else if (cost50 != null && cost50 < close * 0.95) kpState = 'strong'
      else kpState = 'rising'
    }
    const kpStart = kp != null && kp > 0 && prevKp != null && prevKp <= 0
    if (kp != null) prevKp = kp
    return { ...row, kp, kpState, kpStart }
  })
}
