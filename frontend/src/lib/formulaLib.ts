import { storage } from '@/lib/storage'
import { api } from '@/lib/api'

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
  // 服务端也存一份（失败不阻塞本地使用）
  void api.formulaLibSave({ ...item, note: '' }).catch(() => undefined)
  return item.id
}

export function removeFormula(id: string) {
  storage.stockFormulaLib.set(loadLib().filter(f => f.id !== id) as any)
  void api.formulaLibDelete(id).catch(() => undefined)
}

export function pushRecent(kind: FormulaKind, text: string, params: string) {
  const t = text.trim()
  if (!t) return
  const list = loadRecent(kind).filter(f => f.text !== t)
  list.unshift({ id: `r${Date.now()}`, name: '', text: t, params, kind, savedAt: Date.now() })
  const key = kind === 'main' ? storage.stockFormulaRecentMain : storage.stockFormulaRecentScreen
  key.set(list.slice(0, 20) as any)
}


// ── 服务端同步 ────────────────────────────────────────────────
// localStorage 现在只是"离线缓存 + 同步落点"；真正的持久化在服务端
// data/user_data/formulas.json，换设备/清缓存都还在。

export const FORMULA_LIB_CHANGED = 'tf-formula-lib-changed'

function emitChanged() {
  try {
    window.dispatchEvent(new Event(FORMULA_LIB_CHANGED))
  } catch {
    /* ignore */
  }
}

/** 用服务端列表覆盖本地缓存（服务端为准） */
export async function pullFormulasFromServer(): Promise<FormulaItem[]> {
  const res = await api.formulaLib()
  const items = (res.items ?? []).map(i => ({
    id: i.id,
    name: i.name,
    text: i.text,
    params: i.params,
    kind: i.kind,
    savedAt: i.savedAt ?? 0,
  })) as FormulaItem[]
  storage.stockFormulaLib.set(items as any)
  emitChanged()
  return items
}

/** 把本地缓存里尚未上传的公式搬到服务端，返回迁移结果 */
export async function migrateLocalFormulas(): Promise<{ added: number; skipped: number; total: number }> {
  const local = loadLib()
  const res = await api.formulaLibImport(local)
  await pullFormulasFromServer().catch(() => undefined)
  return res
}

/** 启动时拉一次，让两个弹窗里的公式标签跟服务端一致 */
export async function syncFormulaLibOnBoot() {
  try {
    await pullFormulasFromServer()
  } catch {
    /* 未登录 / 网络异常时保持本地缓存，不打扰用户 */
  }
}
