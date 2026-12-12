import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { X, Play, Star } from 'lucide-react'
import { api, type WatchlistGroupColor } from '@/lib/api'
import { QK } from '@/lib/queryKeys'
import { toast } from '@/components/Toast'
import {
  extractParamSpec, parseParams, listFormulas, listRecent, paramsToSpec,
  saveFormula, pushRecent, specToParams, type FormulaParamSpec,
} from '@/lib/formulaLib'

type Row = {
  symbol: string
  name?: string | null
  date?: string | null
  close?: number | null
  score: number
  outputs: Record<string, number | null>
}

const PRESETS: { name: string; formula: string }[] = [
  { name: '均线多头', formula: 'XG:MA(C,5)>MA(C,10) AND MA(C,10)>MA(C,20) AND C>MA(C,5);' },
  { name: '放量突破', formula: 'XG:C>REF(HHV(H,20),1) AND V>MA(V,20)*1.8 AND C>O;' },
  { name: '涨停回踩', formula: 'ZT:=C/REF(C,1)>1.095;XG:COUNT(ZT,10)>=1 AND C<MA(C,5) AND C>MA(C,20);' },
  { name: 'MACD 金叉', formula: 'DIF:=EMA(C,12)-EMA(C,26);DEA:=EMA(DIF,9);XG:CROSS(DIF,DEA) AND DIF<0;' },
]

export function FormulaScreenerDialog({
  open,
  onClose,
  pool,
  asOf,
  assetType,
  onPick,
  initialText,
  initialName,
}: {
  open: boolean
  onClose: () => void
  pool: string[]
  asOf: string
  assetType: 'stock' | 'etf'
  onPick: (symbol: string, name?: string) => void
  /** 从公式库带入的公式正文（打开时预填） */
  initialText?: string
  /** 公式名: 「加入自选」时作为自选分组名 */
  initialName?: string
}) {
  const [text, setText] = useState('')
  const [params, setParams] = useState('')
  const [spec, setSpec] = useState<FormulaParamSpec[]>([])
  const [specTouched, setSpecTouched] = useState(false)
  const [saveName, setSaveName] = useState('')
  const [libTick, setLibTick] = useState(0)
  const [scope, setScope] = useState<'pool' | 'all'>('all')
  const [limit, setLimit] = useState(60)
  const [running, setRunning] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [res, setRes] = useState<{ matched: number; errors: number; error_sample?: string | null; rows: Row[]; as_of: string } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  // 数据日: 留空=最新交易日; 填历史日期=按该日截面选股(历史上那天命中的票)
  const [asOfStr, setAsOfStr] = useState('')
  // 「加入自选」进行中: 批量写自选 + 可能新建分组, 需要串行
  const [addingWatch, setAddingWatch] = useState(false)
  const qc = useQueryClient()

  // 从公式库带入正文: 每次打开都按 initialText 覆盖, 手动改过 spec 的则保留现有参数表
  useEffect(() => {
    if (!open || !initialText) return
    setText(initialText)
    const sp = extractParamSpec(initialText)
    if (sp.length) { setSpec(sp); setParams(specToParams(sp)) }
  }, [open, initialText])

  // 打开时重置数据日为外部给定值(通常为空=最新)
  useEffect(() => {
    if (open) setAsOfStr(asOf && asOf !== '' ? asOf : '')
  }, [open, asOf])

  if (!open) return null

  const run = async () => {
    if (!text.trim()) { setErr('公式为空'); return }
    setErr(null); setRunning(true); setRes(null)
    const t0 = Date.now()
    const timer = setInterval(() => setElapsed(Math.round((Date.now() - t0) / 1000)), 1000)
    try {
      const effParams = spec.length ? specToParams(spec) : params
      const body = {
        formula: text,
        lookback: 120,
        limit,
        pool: scope === 'pool' && pool.length ? pool : undefined,
        as_of: asOfStr || undefined,
        asset_type: assetType,
        params: parseParams(effParams),
      }
      // 全市场选股要跑十几秒, 期间浏览器若因网络/代理切换掐断 socket, fetch 会直接
      // 报 "Failed to fetch"(服务端其实算完了, nginx 记 499)。选股是幂等计算, 自动重试一次。
      let r: Awaited<ReturnType<typeof api.screenFormula>>
      try {
        r = await api.screenFormula(body)
      } catch (e: any) {
        const msg = String(e?.message ?? '')
        const isNetwork = /failed to fetch|networkerror|network error|load failed/i.test(msg)
        if (!isNetwork) throw e
        setErr('网络中断，正在重试…')
        await new Promise((res2) => setTimeout(res2, 1500))
        r = await api.screenFormula(body)
      }
      pushRecent('screen', text, effParams)
      setRes({ matched: r.matched, errors: r.errors, error_sample: r.error_sample, rows: r.rows, as_of: r.as_of })
      if (r.errors > 0) toast(`${r.errors} 只计算失败：${r.error_sample ?? ''}`, 'error')
    } catch (e: any) {
      const msg = String(e?.message ?? '')
      const isNetwork = /failed to fetch|networkerror|network error|load failed/i.test(msg)
      setErr(isNetwork
        ? '与服务器的连接被中断（网络切换/代理波动），重试后仍未拿到结果，请再点一次「开始选股」'
        : msg || '选股失败')
    } finally {
      clearInterval(timer)
      setRunning(false)
    }
  }

  // 分组名: 公式名优先(公式页带入), 其次「保存为…」里填的名字, 都没有则按数据日兜底
  const watchGroupName = (initialName?.trim() || saveName.trim() || `公式选股 ${res?.as_of ?? ''}`).trim()

  /** 把命中结果写进自选, 分组名 = 公式名; 同名分组已存在则直接并入, 不重复建组 */
  const addToWatchlist = async () => {
    if (!res) return
    const symbols = res.rows.map(r => r.symbol)
    if (!symbols.length) { toast('没有可加入的标的', 'error'); return }
    const gname = watchGroupName
    setAddingWatch(true)
    try {
      const { groups } = await api.watchlistGroups()
      let group = groups.find(g => g.name === gname)
      if (!group) {
        const palette: WatchlistGroupColor[] = ['emerald', 'sky', 'indigo', 'violet', 'teal', 'amber', 'rose']
        const created = await api.watchlistGroupCreate(gname, palette[groups.length % palette.length])
        group = created.group
      }
      const r = await api.watchlistBatchAdd(symbols, '', group.id)
      qc.invalidateQueries({ queryKey: QK.watchlist })
      qc.invalidateQueries({ queryKey: QK.watchlistGroups })
      qc.invalidateQueries({ queryKey: ['watchlist-enriched'] })
      const dup = symbols.length - r.added
      toast(
        dup > 0
          ? `已并入自选分组「${gname}」：新增 ${r.added} 只，${dup} 只原本就在自选`
          : `已加入自选分组「${gname}」共 ${r.added} 只`,
        'success',
      )
    } catch (e: any) {
      toast(e?.message ?? '加入自选失败', 'error')
    } finally {
      setAddingWatch(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div
        className="w-[900px] max-w-[94vw] max-h-[86vh] flex flex-col rounded-xl border border-border bg-surface shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-border">
          <div>
            <div className="text-sm font-semibold text-foreground">公式选股 · 通达信语法</div>
            <div className="text-[0.6875rem] text-muted mt-0.5">
              支持 MA/EMA/SMA/REF/HHV/LLV/SUM/CROSS/COUNT/IF/STD/COST/WINNER/DRAWTEXT…　命中 = 第一个输出线最新值 &gt; 0
            </div>
          </div>
          <button onClick={onClose} className="h-7 w-7 flex items-center justify-center rounded hover:bg-elevated text-muted cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="px-5 py-3 space-y-2 overflow-y-auto">
          <textarea
            value={text}
            onChange={e => {
              const v = e.target.value
              setText(v)
              if (!specTouched) {
                const sp = extractParamSpec(v)
                if (sp.length) { setSpec(sp); setParams(specToParams(sp)) }
              }
            }}
            spellCheck={false}
            placeholder={'例如：MA(C,5)>MA(C,20) AND V>REF(MA(V,5),1) AND C>O;'}
            className="w-full h-28 px-3 py-2 rounded-btn bg-elevated border border-border font-mono text-xs text-foreground
              focus:outline-none focus:border-accent resize-y"
          />
          <div className="flex flex-wrap items-center gap-2">
            {spec.length === 0 && (
              <>
                <span className="text-[0.6875rem] text-muted">参数</span>
                <input
                  value={params}
                  onChange={e => setParams(e.target.value)}
                  placeholder="N=20,M=60（公式里直接写 MA(C,N)）"
                  className="h-6 w-56 px-2 rounded bg-elevated border border-border font-mono text-[0.6875rem] text-foreground
                    focus:outline-none focus:border-accent"
                />
              </>
            )}
            <span className="text-[0.6875rem] text-muted">名称</span>
            <input
              value={saveName}
              onChange={e => setSaveName(e.target.value)}
              placeholder="保存为…"
              className="h-6 w-32 px-2 rounded bg-elevated border border-border text-[0.6875rem] text-foreground
                focus:outline-none focus:border-accent"
            />
            <button
              onClick={() => {
                if (!text.trim()) return
                saveFormula('screen', saveName, text, spec.length ? specToParams(spec) : params, spec.length ? spec : undefined)
                setLibTick(v => v + 1)
                setSaveName('')
              }}
              className="h-6 px-2 rounded bg-elevated text-[0.625rem] text-secondary hover:text-accent transition-colors cursor-pointer"
            >
              保存到公式库
            </button>
          </div>
          {spec.length > 0 && (
            <div className="rounded-btn border border-border overflow-hidden">
              <table className="w-full text-[0.6875rem]">
                <thead className="bg-elevated text-muted">
                  <tr>
                    <th className="text-left px-2 py-1 font-medium">参数</th>
                    <th className="text-left px-2 py-1 font-medium w-20">默认值</th>
                    <th className="text-left px-2 py-1 font-medium w-20">最小值</th>
                    <th className="text-left px-2 py-1 font-medium w-20">最大值</th>
                  </tr>
                </thead>
                <tbody>
                  {spec.map((p, i) => (
                    <tr key={p.name} className="border-t border-border/60">
                      <td className="px-2 py-1 font-mono text-foreground">{p.name}</td>
                      {(['default', 'min', 'max'] as const).map(k => (
                        <td key={k} className="px-2 py-1">
                          <input
                            type="number"
                            value={p[k]}
                            onChange={e => {
                              const v = Number(e.target.value)
                              setSpecTouched(true)
                              setSpec(prev => {
                                const next = prev.map((q, j) => (j === i ? { ...q, [k]: Number.isFinite(v) ? v : 0 } : q))
                                setParams(specToParams(next))
                                return next
                              })
                            }}
                            className="w-full h-5 px-1 rounded bg-elevated border border-border text-foreground
                              focus:outline-none focus:border-accent"
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {(() => {
            void libTick
            const saved = listFormulas('screen')
            const recent = listRecent('screen')
            if (!saved.length && !recent.length) return null
            return (
              <div className="flex flex-wrap items-center gap-1">
                {saved.map(f => (
                  <button
                    key={f.id}
                    title={f.text}
                    onClick={() => {
                      setText(f.text)
                      const sp = paramsToSpec(f.params, f.paramSpec)
                      setSpec(sp); setSpecTouched(false)
                      setParams(f.params || specToParams(sp)); setSaveName(f.name)
                    }}
                    className="rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-[0.625rem] text-accent hover:bg-accent/20"
                  >
                    ★ {f.name}
                  </button>
                ))}
                {recent.slice(0, 4).map((f, i) => (
                  <button
                    key={f.id}
                    title={f.text}
                    onClick={() => { setText(f.text); setParams(f.params) }}
                    className="max-w-[220px] truncate rounded-full border border-border bg-elevated px-2 py-0.5 text-[0.625rem] text-muted hover:text-foreground"
                  >
                    最近 {i + 1}: {f.text.slice(0, 24)}
                  </button>
                ))}
              </div>
            )
          })()}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[0.6875rem] text-muted">示例</span>
            {PRESETS.map(p => (
              <button
                key={p.name}
                onClick={() => setText(p.formula)}
                className="h-6 px-2 rounded-full text-[0.6875rem] text-secondary border border-border bg-elevated hover:text-accent hover:border-accent/50 transition-colors cursor-pointer"
              >
                {p.name}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[0.6875rem] text-muted">数据日</span>
            <input
              type="date"
              value={asOfStr}
              max={new Date().toISOString().slice(0, 10)}
              onChange={e => setAsOfStr(e.target.value)}
              className="h-7 rounded-btn border border-border bg-base px-1.5 text-[0.6875rem] text-foreground focus:border-accent/50 focus:outline-none"
              title="留空=最新交易日；填历史日期=按那天收盘截面选股"
            />
            {asOfStr
              ? (
                <button
                  onClick={() => setAsOfStr('')}
                  className="h-7 px-2 rounded-btn text-[0.6875rem] text-muted border border-border bg-elevated hover:text-accent hover:border-accent/50 transition-colors cursor-pointer"
                >
                  回到最新
                </button>
              )
              : <span className="text-[0.625rem] text-muted">最新交易日</span>}
            <div className="inline-flex rounded-btn border border-border overflow-hidden">
              {(['all', 'pool'] as const).map(s => (
                <button
                  key={s}
                  disabled={s === 'pool' && pool.length === 0}
                  onClick={() => setScope(s)}
                  title={s === 'pool' && pool.length === 0 ? '当前没有选股结果' : undefined}
                  className={`h-7 px-2.5 text-[0.6875rem] transition-colors cursor-pointer ${scope === s ? 'bg-accent/10 text-accent' : 'text-muted hover:text-secondary hover:bg-elevated'}`}
                >
                  {s === 'all' ? '全市场' : `当前结果池（${pool.length}）`}
                </button>
              ))}
            </div>
            <div className="inline-flex rounded-btn border border-border overflow-hidden">
              {[20, 40, 60, 120].map(n => (
                <button
                  key={n}
                  onClick={() => setLimit(n)}
                  className={`h-7 px-2.5 text-[0.6875rem] transition-colors cursor-pointer ${limit === n ? 'bg-accent/10 text-accent' : 'text-muted hover:text-secondary hover:bg-elevated'}`}
                >
                  前 {n}
                </button>
              ))}
            </div>
            <div className="flex-1" />
            <button
              onClick={run}
              disabled={running}
              className="inline-flex items-center gap-1.5 h-7 px-3.5 rounded-btn text-xs font-medium
                text-accent border border-accent/30 bg-accent/10 hover:bg-accent/20 transition-colors
                disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
            >
              {running ? <span className="animate-spin">◔</span> : <Play className="h-3.5 w-3.5" />}
              {running ? `选股中 ${elapsed}s` : '开始选股'}
            </button>
          </div>

          {err && (
            <div className="text-xs text-danger bg-danger/10 border border-danger/30 rounded-btn px-3 py-2">{err}</div>
          )}

          {res && (
            <div className="pt-1">
              <div className="flex items-center gap-3 text-[0.6875rem] text-muted pb-2">
                <span>数据日 {res.as_of}</span>
                <span className="text-accent">命中 {res.matched} 只</span>
                {res.errors > 0 && <span className="text-danger">失败 {res.errors}</span>}
                <span className="flex-1" />
                <button
                  onClick={addToWatchlist}
                  disabled={addingWatch}
                  className="inline-flex items-center gap-1 h-6 px-2 rounded-btn text-[0.6875rem] text-warning border border-warning/40 bg-warning/10 hover:bg-warning/20 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                  title={`按公式名建自选分组：${watchGroupName}`}
                >
                  {addingWatch ? <span className="animate-spin">◔</span> : <Star className="h-3 w-3" />}
                  {addingWatch ? '加入中' : '加入自选'}
                </button>
                <button
                  onClick={() => {
                    const symbols = res.rows.map(r => r.symbol)
                    if (!symbols.length) { toast('没有可加入的标的', 'error'); return }
                    const names: Record<string, string> = {}
                    res.rows.forEach(r => { if (r.name) names[r.symbol] = r.name })
                    try {
                      localStorage.setItem('formula_screen_pool', JSON.stringify({
                        symbols, names, as_of: res.as_of, at: Date.now(),
                      }))
                    } catch { /* 忽略配额异常 */ }
                    toast(`已写入回测候选 ${symbols.length} 只（数据日 ${res.as_of}），去「回测」页点「导入选股结果」`, 'success')
                  }}
                  className="inline-flex items-center gap-1 h-6 px-2 rounded-btn text-[0.6875rem] text-accent border border-accent/40 bg-accent/10 hover:bg-accent/20 transition-colors cursor-pointer"
                  title="把命中结果写入回测页的股票池"
                >
                  <Play className="h-3 w-3" />
                  加入回测池
                </button>
              </div>
              <div className="max-h-[42vh] overflow-y-auto rounded-btn border border-border">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-elevated text-muted">
                    <tr>
                      <th className="text-left px-3 py-1.5 font-medium">#</th>
                      <th className="text-left px-3 py-1.5 font-medium">代码</th>
                      <th className="text-left px-3 py-1.5 font-medium">名称</th>
                      <th className="text-right px-3 py-1.5 font-medium">收盘</th>
                      <th className="text-left px-3 py-1.5 font-medium">输出</th>
                    </tr>
                  </thead>
                  <tbody>
                    {res.rows.map((r, i) => (
                      <tr
                        key={r.symbol}
                        onClick={() => onPick(r.symbol, r.name ?? undefined)}
                        className="border-t border-border/60 hover:bg-elevated cursor-pointer"
                      >
                        <td className="px-3 py-1.5 text-muted">{i + 1}</td>
                        <td className="px-3 py-1.5 font-mono text-foreground">{r.symbol}</td>
                        <td className="px-3 py-1.5 text-secondary">{r.name ?? '—'}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-foreground">
                          {r.close != null ? r.close.toFixed(2) : '—'}
                        </td>
                        <td className="px-3 py-1.5 text-muted font-mono truncate max-w-[380px]">
                          {Object.entries(r.outputs).map(([k, v]) => `${k}=${v ?? '—'}`).join('  ')}
                        </td>
                      </tr>
                    ))}
                    {res.rows.length === 0 && (
                      <tr><td colSpan={5} className="px-3 py-6 text-center text-muted">没有命中的股票，换个公式试试</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
              <div className="text-[0.625rem] text-muted pt-1.5">点击任意一行可打开该股日K</div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
