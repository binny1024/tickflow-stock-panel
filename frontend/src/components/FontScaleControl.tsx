/**
 * 全局字体缩放控件（每个页面右下角固定，可收起）。
 *
 * DOM：调整 <html> 根字号，Tailwind 的字号/间距都是 rem，整站同步放大。
 * 图表：ECharts canvas 里的字号是写死的 px，交给 lib/chart-font-scale 按同一倍率重绘。
 * 取值持久化在 localStorage `tf-font-scale`，跨页面、跨刷新保持。
 */
import { useEffect, useState } from 'react'
import { Minus, Plus, RotateCcw, Type } from 'lucide-react'
import { setChartScale } from '../lib/chart-font-scale'

const KEY = 'tf-font-scale'
const MIN = 0.85
const MAX = 3
const PRESETS = [1, 1.25, 1.5, 2, 2.5, 3]

function readScale(): number {
  try {
    const raw = Number(localStorage.getItem(KEY))
    if (Number.isFinite(raw) && raw >= MIN && raw <= MAX) return raw
  } catch {
    /* ignore */
  }
  return 1
}

function applyScale(v: number) {
  // 16px 是 Tailwind 的根字号基准；缩放后所有 rem 尺寸同步变化
  document.documentElement.style.fontSize = `${Math.round(16 * v * 100) / 100}px`
  setChartScale(v)
}

export function FontScaleControl() {
  const [scale, setScale] = useState<number>(() => (typeof window === 'undefined' ? 1 : readScale()))
  const [open, setOpen] = useState(false)

  useEffect(() => {
    applyScale(scale)
    try {
      localStorage.setItem(KEY, String(scale))
    } catch {
      /* ignore */
    }
  }, [scale])

  const pct = Math.round(scale * 100)
  // 小倍率细调 5%，大倍率 10%，避免从 100% 点到 300% 点 40 次
  const step = scale < 2 ? 0.05 : 0.1
  const bump = (delta: number) => {
    setScale(v => Math.min(MAX, Math.max(MIN, Math.round((v + delta) * 100) / 100)))
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="调整页面字号"
        aria-label="调整页面字号"
        className="fixed bottom-5 right-4 z-[9990] inline-flex h-8 items-center gap-1 rounded-full border border-border bg-surface/90 px-2.5 text-[0.6875rem] font-medium text-muted shadow-lg backdrop-blur-md transition-all duration-200 hover:-translate-y-0.5 hover:border-accent/40 hover:text-accent"
      >
        <Type className="h-3.5 w-3.5" />
        <span className="num tabular-nums">{pct}%</span>
      </button>
    )
  }

  return (
    <div className="fixed bottom-5 right-4 z-[9990] flex flex-col gap-1 rounded-2xl border border-border bg-surface/95 px-2 py-1.5 shadow-xl backdrop-blur-md">
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => bump(-step)}
          disabled={scale <= MIN + 0.001}
          title="缩小字号"
          aria-label="缩小字号"
          className="inline-flex h-6 w-6 items-center justify-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <span className="min-w-[4.25rem] text-center text-[0.6875rem] font-medium num tabular-nums text-foreground">
          字号 {pct}%
        </span>
        <button
          type="button"
          onClick={() => bump(step)}
          disabled={scale >= MAX - 0.001}
          title="放大字号"
          aria-label="放大字号"
          className="inline-flex h-6 w-6 items-center justify-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setScale(1)}
          title="恢复 100%"
          aria-label="恢复 100%"
          className="inline-flex h-6 w-6 items-center justify-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-foreground"
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          title="收起"
          aria-label="收起字号控件"
          className="ml-0.5 inline-flex h-6 items-center rounded-full px-1.5 text-[0.625rem] text-muted transition-colors hover:bg-elevated hover:text-foreground"
        >
          收起
        </button>
      </div>
      <div className="flex items-center gap-0.5">
        {PRESETS.map(p => (
          <button
            key={p}
            type="button"
            onClick={() => setScale(p)}
            className={`flex-1 rounded-full px-1.5 py-0.5 text-[0.625rem] tabular-nums transition-colors ${
              Math.abs(scale - p) < 0.001
                ? 'bg-accent/15 font-semibold text-accent'
                : 'text-muted hover:bg-elevated hover:text-foreground'
            }`}
          >
            {Math.round(p * 100)}%
          </button>
        ))}
      </div>
    </div>
  )
}
