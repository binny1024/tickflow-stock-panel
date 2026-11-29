import { storage } from '@/lib/storage'
import { api } from '@/lib/api'

export type FormulaKind = 'main' | 'screen'

export type FormulaParamSpec = { name: string; default: number; min: number; max: number }

export type FormulaItem = {
  id: string
  name: string
  text: string
  params: string
  kind: FormulaKind
  savedAt: number
  paramSpec?: FormulaParamSpec[]
}

const _PAIR = /([A-Za-z][A-Za-z0-9_]{0,11})\s*=\s*(-?\d+(?:\.\d+)?)/g

/** 给单参数补默认区间：默认值落在 [min,max] 里，先给一个温和的区间 */
export function defaultRange(v: number): { min: number; max: number } {
  const base = Math.abs(v)
  const min = v < 0 ? Math.round(v * 3) : 0
  const max = base > 0 ? Math.max(Math.round(base * 3), v + 10) : 100
  return { min, max }
}

/**
 * 从通达信公式正文里提取参数声明。
 *
 * 认得的写法：`M=200,SJ=10`、`参数: M=200; SJ=10`、`{参数 M=200, SJ=10}`、
 * 一行一个 `M=200`。要求整行除参数外没有别的代码（`:=` 赋值、`IF(A=1,…)` 这类不会误抓）。
 */
export function extractParamSpec(text: string): FormulaParamSpec[] {
  const out: FormulaParamSpec[] = []
  const seen = new Set<string>()
  for (const rawLine of (text || '').split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line) continue
    line = line
      .replace(/^[{[(（【]+/, '')
      .replace(/[}\]）】]+$/, '')
      .replace(/^参数(表|设置|说明)?\s*[:：]?\s*/, '')
      .trim()
    if (!line || line.includes(':=')) continue
    const pairs = [...line.matchAll(new RegExp(_PAIR.source, 'g'))]
    if (!pairs.length) continue
    const residue = line.replace(new RegExp(_PAIR.source, 'g'), '').replace(/[,，;；\s|/·]+/g, '')
    if (residue) continue
    for (const m of pairs) {
      const name = m[1].toUpperCase()
      if (seen.has(name)) continue
      seen.add(name)
      const def = Number(m[2])
      const r = defaultRange(def)
      out.push({ name, default: def, min: r.min, max: r.max })
    }
  }
  // 正文里没有参数声明时，按通达信参数面板的思路推断：被引用但没有赋值的变量
  // （如 PZ2:=HHV(C,M) 里的 M、SS:=…<SJ 里的 SJ）就是参数。
  if (!out.length) {
    const free = extractFreeVars(text)
    for (const name of free) {
      const def = guessDefault(name, text)
      const r = defaultRange(def)
      out.push({ name, default: def, min: r.min, max: r.max })
    }
  }
  return out
}

/** 通达信内置常量/序列，不作为参数 */
const _TDX_CONST = new Set([
  'C', 'O', 'H', 'L', 'V', 'A', 'VOL', 'AMOUNT', 'CLOSE', 'OPEN', 'HIGH', 'LOW', 'VOLUME',
  'DATE', 'TIME', 'SETCODE', 'CAPITAL', 'TOTALCAPITAL', 'DYNAINFO', 'FINANCE', 'INDEXC',
  'CONST', 'BARSCOUNT', 'BARPOS', 'TRUE', 'FALSE',
  // 运算符/关键字，不是参数
  'AND', 'OR', 'NOT', 'XOR', 'IF', 'THEN', 'ELSE', 'BETWEEN',
])

const _PERIOD_FN = 'MA|EMA|SMA|WMA|HHV|LLV|SUM|REF|STD|VAR|COUNT|BARSLAST|BACKSET|FILTER|ZIG|TROUGH|PEAK'

/** 找出「被使用但从未赋值」的标识符 */
export function extractFreeVars(text: string): string[] {
  const src = (text || '')
    .replace(/\{[^}]*\}/g, ' ')      // {注释}
    .replace(/\/\/[^\n]*/g, ' ')     // //注释
    .replace(/<[^>]*>/g, ' ')         // <注释>
  const assigned = new Set<string>()
  for (const m of src.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*(?::=|:(?!=))/g)) {
    assigned.add(m[1].toUpperCase())
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const m of src.matchAll(/([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = m[1].toUpperCase()
    if (assigned.has(name) || _TDX_CONST.has(name) || seen.has(name)) continue
    const nextChars = src.slice(m.index! + m[1].length, m.index! + m[1].length + 1)
    if (nextChars === '(') continue // 函数名（MA、HHV、FINANCE…）
    seen.add(name)
    out.push(name)
  }
  return out.slice(0, 12)
}

/** 给推断出来的参数一个不太离谱的默认值：周期类给 20，其余给 10 */
function guessDefault(name: string, text: string): number {
  const re = new RegExp(`(?:${_PERIOD_FN})\\s*\\([^()]*,\\s*${name}\\s*\\)`, 'i')
  return re.test(text) ? 20 : 10
}

/** 参数表 → 存储用的 "M=200,SJ=10" 字符串（试算按默认值跑） */
export function specToParams(spec: FormulaParamSpec[]): string {
  return spec
    .filter(p => p.name.trim())
    .map(p => `${p.name.trim().toUpperCase()}=${Number.isFinite(p.default) ? p.default : 0}`)
    .join(',')
}

/** 旧数据只有 "M=200,SJ=10" 字符串时，补成参数表 */
export function paramsToSpec(raw: string, existing?: FormulaParamSpec[]): FormulaParamSpec[] {
  if (existing && existing.length) return existing
  const parsed = parseParams(raw)
  return Object.entries(parsed).map(([name, def]) => {
    const r = defaultRange(def)
    return { name, default: def, min: r.min, max: r.max }
  })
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
export function saveFormula(
  kind: FormulaKind,
  name: string,
  text: string,
  params: string,
  paramSpec?: FormulaParamSpec[],
): string {
  const all = loadLib()
  const trimmed = name.trim() || text.slice(0, 12).replace(/\s+/g, ' ')
  const exist = all.find(f => f.kind === kind && f.name === trimmed)
  const item: FormulaItem = exist
    ? { ...exist, text, params, paramSpec, savedAt: Date.now() }
    : { id: `f${Date.now()}`, name: trimmed, text, params, kind, paramSpec, savedAt: Date.now() }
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
    paramSpec: i.paramSpec,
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
