import { storage } from '@/lib/storage'

export type FormulaKind = 'main' | 'screen'

export type FormulaItem = {
  id: string
  name: string
  text: string
  params: string
  kind: FormulaKind
  savedAt: number
}

/** "N=20,M=60" → {N:20, M:60}；非法项忽略 */
export function parseParams(raw: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const seg of (raw || '').split(/[,;，；\n]/)) {
    const m = seg.trim().match(/^([A-Za-z_][\w]*)\s*[:=]\s*(-?\d+(?:\.\d+)?)$/)
    if (!m) continue
    out[m[1].toUpperCase()] = Number(m[2])
  }
  return out
}

function loadLib(): FormulaItem[] {
  const raw = storage.stockFormulaLib.get([]) as any
  return Array.isArray(raw) ? (raw as FormulaItem[]) : []
}

function loadRecent(kind: FormulaKind): FormulaItem[] {
  const key = kind === 'main' ? storage.stockFormulaRecentMain : storage.stockFormulaRecentScreen
  const raw = key.get([]) as any
  return Array.isArray(raw) ? (raw as FormulaItem[]) : []
}

export function listFormulas(kind?: FormulaKind): FormulaItem[] {
  const all = loadLib()
  return (kind ? all.filter(f => f.kind === kind) : all).sort((a, b) => b.savedAt - a.savedAt)
}

export function listRecent(kind: FormulaKind): FormulaItem[] {
  return loadRecent(kind).slice(0, 8)
}

/** 保存/覆盖同名公式，返回 id */
export function saveFormula(kind: FormulaKind, name: string, text: string, params: string): string {
  const all = loadLib()
  const trimmed = name.trim() || text.slice(0, 12).replace(/\s+/g, ' ')
  const exist = all.find(f => f.kind === kind && f.name === trimmed)
  const item: FormulaItem = exist
    ? { ...exist, text, params, savedAt: Date.now() }
    : { id: `f${Date.now()}`, name: trimmed, text, params, kind, savedAt: Date.now() }
  const next = exist ? all.map(f => (f.id === exist.id ? item : f)) : [item, ...all]
  storage.stockFormulaLib.set(next as any)
  pushRecent(kind, text, params)
  return item.id
}

export function removeFormula(id: string) {
  storage.stockFormulaLib.set(loadLib().filter(f => f.id !== id) as any)
}

export function pushRecent(kind: FormulaKind, text: string, params: string) {
  const t = text.trim()
  if (!t) return
  const list = loadRecent(kind).filter(f => f.text !== t)
  list.unshift({ id: `r${Date.now()}`, name: '', text: t, params, kind, savedAt: Date.now() })
  const key = kind === 'main' ? storage.stockFormulaRecentMain : storage.stockFormulaRecentScreen
  key.set(list.slice(0, 20) as any)
}
