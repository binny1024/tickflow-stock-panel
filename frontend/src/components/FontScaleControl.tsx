/**
 * 全局字体缩放控件（每个页面右下角固定，可收起）。
 *
 * 通过调整 <html> 的根字号实现整站缩放：Tailwind 的字号/间距都是 rem，
 * 所以文字和留白会一起缩放（等价于浏览器 zoom，但不会影响图表 canvas 内部）。
 * 取值持久化在 localStorage `tf-font-scale`，跨页面、跨刷新保持。
 */
import { useEffect, useState } from 'react'
import { Minus, Plus, RotateCcw, Type } from 'lucide-react'

const KEY = 'tf-font-scale'
const MIN = 0.85
const MAX = 1.3
const STEP = 0.05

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
  const bump = (delta: number) => {
    setScale(v => {
      const next = Math.min(MAX, Math.max(MIN, Math.round((v + delta) * 100) / 100))
      return next
    })
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="调整页面字号"
        aria-label="调整页面字号"
        className="fixed bottom-5 right-4 z-[9990] inline-flex h-8 items-center gap-1 rounded-full border border-border bg-surface/90 px-2.5 text-[11px] font-medium text-muted shadow-lg backdrop-blur-md transition-all duration-200 hover:-translate-y-0.5 hover:border-accent/40 hover:text-accent"
      >
        <Type className="h-3.5 w-3.5" />
        <span className="num tabular-nums">{pct}%</span>
      </button>
    )
  }

  return (
    <div className="fixed bottom-5 right-4 z-[9990] flex items-center gap-1 rounded-full border border-border bg-surface/95 px-1.5 py-1 shadow-xl backdrop-blur-md">
      <button
        type="button"
        onClick={() => bump(-STEP)}
        disabled={scale <= MIN + 0.001}
        title="缩小字号"
        aria-label="缩小字号"
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
      >
        <Minus className="h-3.5 w-3.5" />
      </button>
      <span className="min-w-[3.25rem] text-center text-[11px] font-medium num tabular-nums text-foreground">
        字号 {pct}%
      </span>
      <button
        type="button"
        onClick={() => bump(STEP)}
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
        className="ml-0.5 inline-flex h-6 items-center rounded-full px-1.5 text-[10px] text-muted transition-colors hover:bg-elevated hover:text-foreground"
      >
        收起
      </button>
    </div>
  )
}
