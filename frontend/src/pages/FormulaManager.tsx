/**
 * 公式管理 — 通达信公式的服务端仓库（原来只存在浏览器 localStorage）。
 *
 * 能力：
 * - 列表 / 搜索 / 按类型（主图、公式选股）筛选
 * - 新建、编辑（名称/类型/参数/公式正文）、复制、删除
 * - 试算：指定一只票，跑一遍公式，看输出线最新值（不需要先选股）
 * - 本机迁移：早期存在 localStorage 的公式一键搬上服务端（幂等）
 *
 * 存储：后端 data/user_data/formulas.json；localStorage 仅作离线缓存。
 */
import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Calculator, Check, Copy, FunctionSquare, History, Pencil, Plus, RefreshCw, ScanSearch, Search,
  Trash2, Upload, X, Loader2, AlertTriangle, RotateCcw,
} from 'lucide-react'
import { api, type FormulaLibItem } from '@/lib/api'
import { toast } from '@/components/Toast'
import { FormulaScreenerDialog } from '@/components/screener/FormulaScreenerDialog'
import { PageHeader } from '@/components/PageHeader'
import { extractParamSpec, paramsToSpec, parseParams, specToParams, type FormulaParamSpec } from '@/lib/formulaLib'
import { cn } from '@/lib/cn'

type Kind = 'main' | 'screen'
type KindFilter = 'all' | Kind

type Draft = {
  id?: string
  name: string
  kind: Kind
  params: string
  text: string
  /** 参数表：一行一个参数，默认值/最小/最大都可编辑 */
  spec: FormulaParamSpec[]
  /** 用户手动改过参数表后，粘贴新正文不再覆盖它 */
  specTouched: boolean
}

const EMPTY_DRAFT: Draft = { name: '', kind: 'screen', params: '', text: '', spec: [], specTouched: false }

const KIND_META: Record<Kind, { label: string; cls: string; hint: string }> = {
  main: { label: '主图', cls: 'border-accent/40 bg-accent/10 text-accent', hint: '叠加在 K 线主图上' },
  screen: { label: '选股', cls: 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400', hint: '末行需写出 XG:，命中即最新值 > 0' },
}

function fmtTime(ts: number) {
  if (!ts) return '--'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function FormulaManager() {
  const qc = useQueryClient()
  const lib = useQuery({ queryKey: ['formula-lib'], queryFn: api.formulaLib })
  const [kind, setKind] = useState<KindFilter>('all')
  const [q, setQ] = useState('')
  const [expanded, setExpanded] = useState<string | null>(null)

  // 公式选股（用库里这条 screen 公式直接跑全市场）
  const [screenFor, setScreenFor] = useState<FormulaLibItem | null>(null)

  // 编辑器
  const [draft, setDraft] = useState<Draft | null>(null)
  // 试算
  const [testing, setTesting] = useState<FormulaLibItem | null>(null)
  const [testSymbols, setTestSymbols] = useState('000803.SZ, 000001.SZ, 600519.SH')
  const [testResult, setTestResult] = useState<null | {
    rows: { symbol: string; name?: string | null; date?: string | null; close?: number | null; outputs: Record<string, number | null>; warnings: string[] }[]
    errors: { symbol: string; error: string }[]
    outputs: string[]
  }>(null)
  const [versionsFor, setVersionsFor] = useState<FormulaLibItem | null>(null)
  const versionsQuery = useQuery({
    queryKey: ['formula-versions', versionsFor?.id],
    queryFn: () => api.formulaVersions(versionsFor!.id),
    enabled: !!versionsFor,
  })

  const items = lib.data?.items ?? []
  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase()
    return items.filter(i => {
      if (kind !== 'all' && i.kind !== kind) return false
      if (!kw) return true
      return i.name.toLowerCase().includes(kw) || i.text.toLowerCase().includes(kw)
    })
  }, [items, kind, q])

  const counts = useMemo(() => ({
    all: items.length,
    main: items.filter(i => i.kind === 'main').length,
    screen: items.filter(i => i.kind === 'screen').length,
  }), [items])

  const saveMut = useMutation({
    mutationFn: (d: Draft) => api.formulaLibSave({
      id: d.id ?? '',
      name: d.name,
      text: d.text,
      params: specToParams(d.spec) || d.params,
      paramSpec: d.spec,
      kind: d.kind,
      savedAt: Date.now(),
      note: '',
    }, d.id),
    onSuccess: () => {
      toast('公式已保存', 'success')
      setDraft(null)
      void qc.invalidateQueries({ queryKey: ['formula-lib'] })
    },
    onError: (e: Error) => toast(`保存失败: ${e.message}`, 'error'),
  })

  const delMut = useMutation({
    mutationFn: (id: string) => api.formulaLibDelete(id),
    onSuccess: () => {
      toast('公式已删除', 'success')
      void qc.invalidateQueries({ queryKey: ['formula-lib'] })
    },
    onError: (e: Error) => toast(`删除失败: ${e.message}`, 'error'),
  })

  const importMut = useMutation({
    mutationFn: async () => {
      const { migrateLocalFormulas } = await import('@/lib/formulaLib')
      return migrateLocalFormulas()
    },
    onSuccess: r => {
      toast(r.added > 0 ? `已导入 ${r.added} 条公式` : '本机公式都已存在，无需导入', 'success')
      void qc.invalidateQueries({ queryKey: ['formula-lib'] })
    },
    onError: (e: Error) => toast(`导入失败: ${e.message}`, 'error'),
  })

  const testMut = useMutation({
    mutationFn: (item: FormulaLibItem) => api.formulaEvalBatch({
      formula: item.text,
      symbols: testSymbols.split(/[,\s;，、]+/).map(s => s.trim()).filter(Boolean),
      days: 400,
      params: parseParams(item.params),
    }),
    onSuccess: res => setTestResult(res),
    onError: (e: Error) => {
      setTestResult(null)
      toast(`试算失败: ${e.message}`, 'error')
    },
  })

  const restoreMut = useMutation({
    mutationFn: ({ id, versionId }: { id: string; versionId: string }) => api.formulaRestore(id, versionId),
    onSuccess: () => {
      toast('已回滚到该版本', 'success')
      void qc.invalidateQueries({ queryKey: ['formula-lib'] })
      void qc.invalidateQueries({ queryKey: ['formula-versions'] })
    },
    onError: (e: Error) => toast(`回滚失败: ${e.message}`, 'error'),
  })

  const localCount = useMemo(() => {
    try {
      const raw = localStorage.getItem('stock_formula_lib')
      const arr = raw ? (JSON.parse(raw) as unknown[]) : []
      return Array.isArray(arr) ? arr.length : 0
    } catch {
      return 0
    }
  }, [lib.dataUpdatedAt])
  const showImportHint = counts.all === 0 && localCount > 0

  const openNew = () => setDraft({ ...EMPTY_DRAFT })
  const openEdit = (item: FormulaLibItem) => setDraft({
    id: item.id, name: item.name, kind: item.kind, params: item.params, text: item.text,
    spec: paramsToSpec(item.params, item.paramSpec),
    specTouched: false,
  })
  const duplicate = (item: FormulaLibItem) => setDraft({
    name: `${item.name} 副本`, kind: item.kind, params: item.params, text: item.text,
    spec: paramsToSpec(item.params, item.paramSpec),
    specTouched: false,
  })
  const openTest = (item: FormulaLibItem) => {
    setTesting(item)
    setTestResult(null)
    testMut.mutate(item)
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title="公式管理"
        subtitle="通达信公式集中保存 · 服务端存储，换设备不丢"
        right={(
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void lib.refetch()}
              title="刷新"
              className="inline-flex h-8 w-8 items-center justify-center rounded-btn border border-border text-muted transition-colors hover:border-accent/40 hover:text-accent"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', lib.isFetching && 'animate-spin')} />
            </button>
            <button
              type="button"
              onClick={() => importMut.mutate()}
              disabled={importMut.isPending}
              className="inline-flex h-8 items-center gap-1.5 rounded-btn border border-border px-2.5 text-xs font-medium text-secondary transition-colors hover:border-accent/40 hover:text-foreground disabled:opacity-50"
            >
              {importMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              导本机公式
            </button>
            <button
              type="button"
              onClick={openNew}
              className="inline-flex h-8 items-center gap-1.5 rounded-btn bg-accent px-2.5 text-xs font-semibold text-white shadow-sm transition-all hover:brightness-110 active:scale-[0.97]"
            >
              <Plus className="h-3.5 w-3.5" /> 新建公式
            </button>
          </div>
        )}
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
        {showImportHint && (
          <div className="mb-3 flex items-start gap-2 rounded-card border border-warning/30 bg-warning/5 px-3 py-2">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
            <span className="text-xs leading-5 text-secondary">
              检测到本机浏览器里还有 <b className="text-foreground">{localCount}</b> 条旧公式（只存在 localStorage）。
              点右上角「导本机公式」一次性搬到服务端，之后换设备/清缓存都不会丢。
            </span>
          </div>
        )}

        {/* 工具条 */}
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-0.5 rounded-btn border border-border bg-surface p-0.5">
            {([['all', `全部 ${counts.all}`], ['main', `主图 ${counts.main}`], ['screen', `选股 ${counts.screen}`]] as const).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setKind(k as KindFilter)}
                className={cn(
                  'rounded-[6px] px-2.5 py-1 text-[0.6875rem] font-medium transition-colors',
                  kind === k ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-elevated/70 hover:text-secondary',
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
            <input
              value={q}
              onChange={e => setQ(e.target.value)}
              placeholder="搜索公式名 / 内容"
              className="h-8 w-56 rounded-btn border border-border bg-surface pl-7 pr-2 text-xs text-foreground placeholder:text-muted focus:border-accent/50 focus:outline-none"
            />
          </div>
          <span className="ml-auto text-[0.6875rem] text-muted">
            {filtered.length} / {items.length} 条 · 服务端 {fmtTime(items[0]?.savedAt ?? 0)} 最后更新
          </span>
        </div>

        {lib.isLoading && (
          <div className="grid place-items-center rounded-card border border-border bg-surface/60 py-16 text-xs text-muted">
            <Loader2 className="mb-2 h-4 w-4 animate-spin" /> 读取公式库…
          </div>
        )}

        {!lib.isLoading && filtered.length === 0 && (
          <div className="grid place-items-center rounded-card border border-dashed border-border bg-surface/40 py-16">
            <FunctionSquare className="mb-2 h-6 w-6 text-muted/60" />
            <p className="text-sm font-medium text-secondary">{items.length === 0 ? '公式库还是空的' : '没有匹配的公式'}</p>
            <p className="mt-1 text-xs text-muted">
              {items.length === 0 ? '点右上角「新建公式」，或把本机旧公式导进来' : '换个关键词或切换筛选类型试试'}
            </p>
          </div>
        )}

        <div className="space-y-2">
          {filtered.map(item => {
            const meta = KIND_META[item.kind]
            const isOpen = expanded === item.id
            const params = Object.entries(parseParams(item.params))
            return (
              <div
                key={item.id}
                className="rounded-card border border-border bg-surface/80 px-3 py-2.5 transition-colors hover:border-accent/30"
              >
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-foreground">{item.name}</span>
                      <span className={cn('rounded border px-1 py-px text-[0.625rem] font-medium', meta.cls)}>{meta.label}</span>
                      {params.map(([k, v]) => (
                        <span key={k} className="rounded border border-border bg-base px-1 py-px text-[0.625rem] font-mono text-secondary">
                          {k}={v}
                        </span>
                      ))}
                    </div>
                    <div className="mt-1 flex items-center gap-2 text-[0.625rem] text-muted">
                      <span>更新于 {fmtTime(item.savedAt)}</span>
                      <span className="text-border">·</span>
                      <span>{item.text.split('\n').length} 行</span>
                      {item.note ? (<><span className="text-border">·</span><span className="truncate">{item.note}</span></>) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setExpanded(isOpen ? null : item.id)}
                      className="rounded-btn border border-border px-2 py-1 text-[0.6875rem] text-secondary transition-colors hover:border-accent/40 hover:text-foreground"
                    >
                      {isOpen ? '收起' : '查看'}
                    </button>
                    {item.kind === 'screen' && (
                      <button
                        type="button"
                        onClick={() => setScreenFor(item)}
                        className="inline-flex items-center gap-1 rounded-btn border border-emerald-400/40 bg-emerald-400/10 px-2 py-1 text-[0.6875rem] text-emerald-400 transition-colors hover:bg-emerald-400/20"
                      >
                        <ScanSearch className="h-3 w-3" /> 选股
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => openTest(item)}
                      className="inline-flex items-center gap-1 rounded-btn border border-border px-2 py-1 text-[0.6875rem] text-secondary transition-colors hover:border-accent/40 hover:text-accent"
                    >
                      <Calculator className="h-3 w-3" /> 试算
                    </button>
                    <button
                      type="button"
                      onClick={() => openEdit(item)}
                      className="inline-flex items-center gap-1 rounded-btn border border-border px-2 py-1 text-[0.6875rem] text-secondary transition-colors hover:border-accent/40 hover:text-accent"
                    >
                      <Pencil className="h-3 w-3" /> 编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => setVersionsFor(item)}
                      title="历史版本"
                      className="inline-flex items-center gap-1 rounded-btn border border-border px-2 py-1 text-[0.75rem] text-secondary transition-colors hover:border-accent/40 hover:text-accent"
                    >
                      <History className="h-3 w-3" /> {(((item as unknown as { versions?: unknown[] }).versions)?.length ?? 0) || '版本'}
                    </button>
                    <button
                      type="button"
                      onClick={() => duplicate(item)}
                      title="复制为副本"
                      className="inline-flex h-6 w-6 items-center justify-center rounded-btn border border-border text-secondary transition-colors hover:border-accent/40 hover:text-accent"
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (!window.confirm(`删除公式「${item.name}」？此操作不可撤销。`)) return
                        delMut.mutate(item.id)
                      }}
                      title="删除"
                      className="inline-flex h-6 w-6 items-center justify-center rounded-btn border border-border text-muted transition-colors hover:border-danger/50 hover:text-danger"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                {isOpen && (
                  <pre className="mt-2 max-h-64 overflow-auto rounded-btn border border-border bg-base px-2.5 py-2 text-[0.6875rem] leading-5 text-secondary">
                    {item.text}
                  </pre>
                )}
              </div>
            )
          })}
        </div>

        <p className="mt-4 text-[0.6875rem] leading-5 text-muted">
          公式语法与通达信一致：赋值用 <code className="rounded bg-elevated px-1">:=</code>，输出用 <code className="rounded bg-elevated px-1">:</code>；
          选股公式需要一条 <code className="rounded bg-elevated px-1">XG:</code> 输出线，最新一根 K 线值 &gt; 0 视为命中。
          参数写成 <code className="rounded bg-elevated px-1">M=200,SJ=10,R1=10,P=8</code>。
        </p>
      </div>

      {/* 编辑器 */}
      {draft && (
        <div className="fixed inset-0 z-[9995] grid place-items-center bg-black/55 p-4 backdrop-blur-sm">
          <div
            className="flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-card border border-border bg-surface shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
              <h2 className="text-sm font-semibold text-foreground">{draft.id ? '编辑公式' : '新建公式'}</h2>
              <button type="button" onClick={() => setDraft(null)} className="rounded p-1 text-muted hover:bg-elevated hover:text-foreground">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="grid gap-3 overflow-y-auto px-4 py-3">
              <div className="grid grid-cols-[1fr_9rem] gap-3">
                <label className="block">
                  <span className="mb-1 block text-[0.6875rem] font-medium text-muted">公式名称</span>
                  <input
                    value={draft.name}
                    onChange={e => setDraft({ ...draft, name: e.target.value })}
                    placeholder="如 低位区间窄幅缩量"
                    className="h-8 w-full rounded-btn border border-border bg-base px-2 text-xs text-foreground placeholder:text-muted focus:border-accent/50 focus:outline-none"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[0.6875rem] font-medium text-muted">类型</span>
                  <select
                    value={draft.kind}
                    onChange={e => setDraft({ ...draft, kind: e.target.value as Kind })}
                    className="h-8 w-full rounded-btn border border-border bg-base px-2 text-xs text-foreground focus:border-accent/50 focus:outline-none"
                  >
                    <option value="screen">选股（XG: 输出）</option>
                    <option value="main">主图叠加</option>
                  </select>
                </label>
              </div>
              <p className="text-[0.6875rem] text-muted">{KIND_META[draft.kind].hint}</p>
              <div className="rounded-btn border border-border bg-base/50">
                <div className="flex flex-wrap items-center gap-2 border-b border-border px-2.5 py-1.5">
                  <span className="text-[0.6875rem] font-medium text-foreground">参数表</span>
                  <span className="text-[0.6875rem] text-muted">
                    {draft.spec.length > 0
                      ? `${draft.spec.length} 个参数 · 粘贴正文自动提取，可改默认值和范围`
                      : '粘贴正文后自动提取（声明行或未赋值的参数）'}
                  </span>
                  <div className="ml-auto flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setDraft({
                        ...draft,
                        spec: extractParamSpec(draft.text).length
                          ? extractParamSpec(draft.text)
                          : draft.spec,
                        specTouched: false,
                      })}
                      className="inline-flex h-6 items-center gap-1 rounded-btn border border-border px-2 text-[0.6875rem] text-secondary transition-colors hover:border-accent/40 hover:text-accent"
                    >
                      <RefreshCw className="h-3 w-3" /> 从正文提取
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraft({
                        ...draft,
                        spec: [...draft.spec, { name: nextParamName(draft.spec), default: 0, min: 0, max: 100 }],
                        specTouched: true,
                      })}
                      className="inline-flex h-6 items-center gap-1 rounded-btn border border-border px-2 text-[0.6875rem] text-secondary transition-colors hover:border-accent/40 hover:text-accent"
                    >
                      <Plus className="h-3 w-3" /> 加一行
                    </button>
                  </div>
                </div>

                {draft.spec.length === 0 ? (
                  <p className="px-2.5 py-3 text-[0.6875rem] text-muted">
                    还没有参数。正文里有 `M=200,SJ=10` 这类声明会自动填；没有声明时，公式里被用到但没赋值的变量（如 `HHV(C,M)` 的 M）也会识别成参数；也可以点“加一行”手动建。
                  </p>
                ) : (
                  <div className="max-h-44 overflow-auto">
                    <table className="w-full text-xs">
                      <thead className="sticky top-0 z-10 bg-base">
                        <tr className="text-[0.6875rem] text-muted">
                          <th className="w-[26%] px-2 py-1 text-left font-medium">参数</th>
                          <th className="px-1.5 py-1 text-right font-medium">默认值</th>
                          <th className="px-1.5 py-1 text-right font-medium">最小值</th>
                          <th className="px-1.5 py-1 text-right font-medium">最大值</th>
                          <th className="w-7 px-1 py-1" />
                        </tr>
                      </thead>
                      <tbody>
                        {draft.spec.map((p, idx) => (
                          <tr key={idx} className="border-t border-border/60">
                            <td className="px-2 py-1">
                              <input
                                value={p.name}
                                onChange={e => setDraft({
                                  ...draft,
                                  spec: draft.spec.map((x, i) => (i === idx ? { ...x, name: e.target.value.toUpperCase() } : x)),
                                  specTouched: true,
                                })}
                                className="h-7 w-full rounded-btn border border-border bg-surface px-1.5 font-mono text-xs text-foreground focus:border-accent/50 focus:outline-none"
                              />
                            </td>
                            {(['default', 'min', 'max'] as const).map(f => (
                              <td key={f} className="px-1.5 py-1">
                                <input
                                  type="number"
                                  value={Number.isFinite(p[f]) ? p[f] : 0}
                                  onChange={e => setDraft({
                                    ...draft,
                                    spec: draft.spec.map((x, i) => (i === idx ? { ...x, [f]: Number(e.target.value) } : x)),
                                    specTouched: true,
                                  })}
                                  className="h-7 w-full rounded-btn border border-border bg-surface px-1.5 text-right font-mono text-xs text-foreground focus:border-accent/50 focus:outline-none"
                                />
                              </td>
                            ))}
                            <td className="px-1 py-1">
                              <button
                                type="button"
                                onClick={() => setDraft({
                                  ...draft,
                                  spec: draft.spec.filter((_, i) => i !== idx),
                                  specTouched: true,
                                })}
                                className="rounded p-1 text-muted transition-colors hover:bg-elevated hover:text-danger"
                                title="删除该参数"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
              <label className="block">
                <span className="mb-1 block text-[0.6875rem] font-medium text-muted">公式正文</span>
                <textarea
                  value={draft.text}
                  onChange={e => {
                    const text = e.target.value
                    setDraft(d => {
                      if (!d) return d
                      const next: Draft = { ...d, text }
                      if (!d.specTouched) {
                        const spec = extractParamSpec(text)
                        if (spec.length) next.spec = spec
                      }
                      return next
                    })
                  }}
                  spellCheck={false}
                  rows={14}
                  placeholder={'{注释}\nPZ2:=HHV(C,M);\nXG:C<PZ2 AND C>MA(C,M);'}
                  className="w-full resize-y rounded-btn border border-border bg-base px-2.5 py-2 font-mono text-xs leading-5 text-foreground placeholder:text-muted focus:border-accent/50 focus:outline-none"
                />
              </label>
            </div>
            <div className="flex items-center gap-2 border-t border-border px-4 py-2.5">
              {draft.kind === 'screen' && !/^[A-Za-z_]\w*\s*:/m.test(draft.text) && (
                <span className="inline-flex items-center gap-1 text-[0.6875rem] text-warning">
                  <AlertTriangle className="h-3 w-3" /> 选股公式缺少输出线（形如 XG:…）
                </span>
              )}
              <div className="ml-auto flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setDraft(null)}
                  className="h-8 rounded-btn border border-border px-3 text-xs text-secondary transition-colors hover:text-foreground"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (!draft.text.trim()) { toast('公式正文不能为空', 'error'); return }
                    saveMut.mutate(draft)
                  }}
                  disabled={saveMut.isPending}
                  className="inline-flex h-8 items-center gap-1.5 rounded-btn bg-accent px-3 text-xs font-semibold text-white transition-all hover:brightness-110 active:scale-[0.97] disabled:opacity-60"
                >
                  {saveMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  保存
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 试算（支持批量对比） */}
      {testing && (
        <div className="fixed inset-0 z-[9995] grid place-items-center bg-black/55 p-4 backdrop-blur-sm" onClick={() => setTesting(null)}>
          <div
            className="flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-card border border-border bg-surface shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
              <h2 className="text-sm font-semibold text-foreground">试算对比 · {testing.name}</h2>
              <button type="button" onClick={() => setTesting(null)} className="rounded p-1 text-muted hover:bg-elevated hover:text-foreground">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-2 border-b border-border px-4 py-2.5">
              <textarea
                value={testSymbols}
                onChange={e => setTestSymbols(e.target.value)}
                rows={2}
                placeholder="多个标的用逗号 / 空格 / 分号分隔，如 000803.SZ, 600519.SH"
                className="w-full resize-y rounded-btn border border-border bg-base px-2 py-1.5 font-mono text-xs text-foreground focus:border-accent/50 focus:outline-none"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => testMut.mutate(testing)}
                  disabled={testMut.isPending || !testSymbols.trim()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-btn bg-accent/90 px-3 text-xs font-medium text-white transition-colors hover:bg-accent disabled:opacity-60"
                >
                  {testMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Calculator className="h-3.5 w-3.5" />}
                  批量试算
                </button>
                <span className="text-[0.6875rem] text-muted">
                  {testSymbols.split(/[,;，、\s]+/).filter(Boolean).length} 只 · 近 400 根日线 · 最多 60 只
                </span>
              </div>
            </div>
            <div className="overflow-auto px-4 py-3">
              {testMut.isPending && <p className="text-xs text-muted">计算中…</p>}
              {!testMut.isPending && testResult && (
                <>
                  {testResult.rows.length > 0 ? (
                    <table className="w-full text-xs">
                      <thead className="sticky top-0 bg-surface">
                        <tr className="text-[0.6875rem] text-muted">
                          <th className="px-2 py-1 text-left font-medium">标的</th>
                          <th className="px-2 py-1 text-left font-medium">名称</th>
                          <th className="px-2 py-1 text-right font-medium">收盘</th>
                          <th className="px-2 py-1 text-left font-medium">日期</th>
                          {testResult.outputs.map(o => (
                            <th key={o} className="px-2 py-1 text-right font-medium font-mono">{o}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {testResult.rows.map(r => (
                          <tr key={r.symbol} className="border-t border-border/60 hover:bg-elevated/50">
                            <td className="px-2 py-1 font-mono text-secondary">{r.symbol}</td>
                            <td className="px-2 py-1 text-foreground">{r.name ?? '--'}</td>
                            <td className="px-2 py-1 text-right font-mono text-secondary">{r.close == null ? '--' : Number(r.close).toFixed(2)}</td>
                            <td className="px-2 py-1 font-mono text-[0.6875rem] text-muted">{r.date ?? '--'}</td>
                            {testResult.outputs.map(o => {
                              const v = r.outputs[o]
                              const hit = v != null && v > 0
                              return (
                                <td key={o} className={cn('px-2 py-1 text-right font-mono', hit ? 'font-semibold text-danger' : 'text-muted')}>
                                  {v == null ? 'null' : Number(v).toFixed(4)}
                                </td>
                              )
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <p className="text-xs text-warning">没有拿到任何标的的结果，检查代码是否正确。</p>
                  )}
                  {testResult.outputs.length === 0 && testResult.rows.length > 0 && (
                    <p className="mt-2 text-xs text-warning">公式没有输出线（末行用 : 而不是 := 才会输出）</p>
                  )}
                  {testResult.errors.length > 0 && (
                    <div className="mt-3 rounded-btn border border-warning/30 bg-warning/5 px-2.5 py-2">
                      <p className="text-[0.6875rem] font-medium text-warning">失败的标的</p>
                      <ul className="mt-1 space-y-0.5 text-[0.6875rem] text-secondary">
                        {testResult.errors.slice(0, 8).map((e, i) => <li key={i}>· {e.symbol}: {e.error}</li>)}
                      </ul>
                    </div>
                  )}
                  {testResult.rows.some(r => r.warnings.length > 0) && (
                    <div className="mt-3 rounded-btn border border-border bg-base px-2.5 py-2">
                      <p className="text-[0.6875rem] font-medium text-secondary">不支持的写法（部分标的）</p>
                      <ul className="mt-1 space-y-0.5 text-[0.6875rem] text-muted">
                        {Array.from(new Set(testResult.rows.flatMap(r => r.warnings))).slice(0, 6).map((w, i) => <li key={i}>· {w}</li>)}
                      </ul>
                    </div>
                  )}
                </>
              )}
              {!testMut.isPending && !testResult && (
                <p className="text-xs text-muted">填一批标的，点「批量试算」，同一公式横向对比各输出线最新值。</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 历史版本 */}
      {versionsFor && (
        <div className="fixed inset-0 z-[9995] grid place-items-center bg-black/55 p-4 backdrop-blur-sm" onClick={() => setVersionsFor(null)}>
          <div
            className="flex max-h-[78vh] w-full max-w-2xl flex-col overflow-hidden rounded-card border border-border bg-surface shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
              <h2 className="text-sm font-semibold text-foreground">
                历史版本 · {versionsFor.name}
                <span className="ml-2 text-[0.6875rem] font-normal text-muted">保存时自动留底，最多 20 个</span>
              </h2>
              <button type="button" onClick={() => setVersionsFor(null)} className="rounded p-1 text-muted hover:bg-elevated hover:text-foreground">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="overflow-y-auto px-4 py-3">
              {versionsQuery.isLoading && <p className="text-xs text-muted">加载中…</p>}
              {!versionsQuery.isLoading && (versionsQuery.data?.items?.length ?? 0) === 0 && (
                <p className="text-xs text-muted">还没有历史版本。修改正文或参数并保存后，旧内容会自动归档到这里。</p>
              )}
              <div className="space-y-2">
                {versionsQuery.data?.items?.map(v => (
                  <div key={v.id} className="rounded-btn border border-border bg-base">
                    <div className="flex items-center justify-between border-b border-border/60 px-2.5 py-1.5">
                      <span className="font-mono text-[0.6875rem] text-muted">
                        {v.savedAt ? new Date(v.savedAt).toLocaleString('zh-CN') : '--'}
                        {v.params ? ` · 参数 ${v.params}` : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() => restoreMut.mutate({ id: versionsFor.id, versionId: v.id })}
                        disabled={restoreMut.isPending}
                        className="inline-flex items-center gap-1 rounded-btn border border-border px-2 py-0.5 text-[0.6875rem] text-secondary transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-60"
                      >
                        <RotateCcw className="h-3 w-3" /> 回滚到此版本
                      </button>
                    </div>
                    <pre className="max-h-40 overflow-auto px-2.5 py-2 font-mono text-[0.6875rem] leading-relaxed text-secondary whitespace-pre-wrap">
                      {v.text}
                    </pre>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      <FormulaScreenerDialog
        open={!!screenFor}
        onClose={() => setScreenFor(null)}
        pool={[]}
        asOf={''}
        assetType={'stock'}
        initialText={screenFor?.text ?? ''}
        initialName={screenFor?.name ?? ''}
        onPick={(symbol, name) => {
          void navigator.clipboard?.writeText(symbol).catch(() => {})
          toast(`已复制 ${symbol}${name ? ' ' + name : ''}`, 'success')
        }}
      />
    </div>
  )
}


/** 新增参数时给个不重名的名字：P1、P2… */
function nextParamName(spec: { name: string }[]): string {
  const used = new Set(spec.map(p => p.name))
  for (let i = 1; i < 100; i++) {
    const name = `P${i}`
    if (!used.has(name)) return name
  }
  return 'P'
}
