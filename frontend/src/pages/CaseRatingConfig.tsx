import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'

type RuleSet = { id: string; name: string; status: string; content_id: string | null }
type CaseRow = {
  id: string; suite_id: string; suite_name: string; name: string; path: string; expected: string
  rule_content_id: string | null; rule_set_id: string | null; rule_set_name: string | null
  rule_set_status: string | null; indicator_id: string | null; scenario_name: string | null
  function_name: string | null; level_code: string | null; indicator_name: string | null; enabled: boolean
}
type Grade = { code: string; min_score: number; max_score: number; criteria: string }
type Dimension = { id: string; name: string; description: string; weight_percent: number; score_min: number; score_max: number; grades: Grade[] }
type Indicator = { id: string; level_code: string; name: string; description: string; dimensions: Dimension[] }
type RuleContent = { id: string; functions: { id: string; name: string; scenario_name: string; indicators: Indicator[] }[] }
type IndicatorDetail = Indicator & { function_name: string; scenario_name: string; weight_total: number }
const PAGE_SIZE = 20

function RuleDetail({ contentId, indicatorId, heading, onClose }: { contentId: string; indicatorId: string; heading: string; onClose: () => void }) {
  const query = useQuery({
    queryKey: ['case-rating-indicator-detail', contentId, indicatorId],
    queryFn: () => api.get<IndicatorDetail>(`/ratings/content/${contentId}/indicators/${indicatorId}`).then(r => r.data),
  })
  const data = query.data
  return <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/35 p-4" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
      <header className="flex items-start justify-between border-b border-slate-100 px-6 py-4"><div><p className="text-xs text-slate-400">{heading}</p><h3 className="mt-1 text-lg font-semibold text-slate-900">评分规则详情</h3></div><button onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm text-slate-500 hover:bg-slate-100">关闭</button></header>
      <div className="overflow-y-auto p-6">
        {query.isLoading && <p className="text-sm text-slate-500">正在读取规则详情…</p>}
        {query.isError && <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">无法读取评分规则详情。</p>}
        {data && <div className="space-y-5">
          <div className="rounded-xl border border-blue-100 bg-blue-50/50 p-4"><p className="text-xs text-slate-500">{data.scenario_name} / {data.function_name} / {data.level_code}</p><h4 className="mt-1 font-semibold text-slate-900">{data.name}</h4>{data.description && <p className="mt-2 whitespace-pre-wrap text-sm text-slate-600">{data.description}</p>}<p className="mt-2 text-xs text-slate-500">{data.dimensions.length} 个评分维度 · 权重合计 {data.weight_total}%</p></div>
          {data.dimensions.map((dim, index) => <section key={dim.id} className="rounded-xl border border-slate-200 p-4"><div className="flex items-center justify-between gap-2"><h5 className="font-semibold text-slate-800">{index + 1}. {dim.name}</h5><span className="rounded-md bg-slate-100 px-2.5 py-1 text-xs text-slate-600">权重 {dim.weight_percent}%</span></div>{dim.description && <p className="mt-2 whitespace-pre-wrap text-sm text-slate-600">{dim.description}</p>}<div className="mt-3 overflow-hidden rounded-lg border border-slate-200"><div className="grid grid-cols-[90px_100px_1fr] gap-3 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-500"><span>等级</span><span>分数区间</span><span>评分标准</span></div>{dim.grades.map(g => <div key={g.code} className="grid grid-cols-[90px_100px_1fr] gap-3 border-t border-slate-100 px-3 py-3 text-sm"><span className="font-medium text-slate-800">{g.code}</span><span className="tabular-nums text-slate-600">{g.min_score}-{g.max_score}</span><span className="whitespace-pre-wrap text-slate-600">{g.criteria}</span></div>)}</div></section>)}
        </div>}
      </div>
    </div>
  </div>
}

function ConfigDrawer({ item, ruleSets, onClose, onSaved }: { item: CaseRow; ruleSets: RuleSet[]; onClose: () => void; onSaved: () => void }) {
  const qc = useQueryClient()
  const [ruleSetId, setRuleSetId] = useState(item.rule_set_id || '')
  const [indicatorId, setIndicatorId] = useState(item.indicator_id || '')
  const [detail, setDetail] = useState<{ contentId: string; indicatorId: string; heading: string } | null>(null)
  const { data: existing = [], isLoading: bindingLoading } = useQuery({
    queryKey: ['case-rating-binding', item.id],
    queryFn: () => api.get<any[]>(`/ratings/test-cases/${item.id}/bindings`).then(r => r.data),
  })
  useEffect(() => {
    if (existing.length) { setRuleSetId(item.rule_set_id || ''); setIndicatorId(existing[0].indicator_id) }
  }, [existing, item.rule_set_id])
  const currentRule = ruleSets.find(r => r.id === ruleSetId) || (item.rule_set_id === ruleSetId && item.rule_content_id ? { id: ruleSetId, name: item.rule_set_name || '当前关联规则集', status: item.rule_set_status || 'inactive', content_id: item.rule_content_id } : undefined)
  const { data: content, isLoading: contentLoading } = useQuery({
    queryKey: ['case-rating-rule-content', currentRule?.content_id],
    queryFn: () => api.get<RuleContent>(`/ratings/content/${currentRule!.content_id}`).then(r => r.data),
    enabled: !!currentRule?.content_id,
  })
  const save = useMutation({
    mutationFn: () => api.put(`/ratings/test-cases/${item.id}/bindings`, indicatorId && currentRule?.content_id ? [{ rule_content_id: currentRule.content_id, indicator_id: indicatorId, enabled: true, is_primary: false }] : []),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['case-rating-config-list'] }); await qc.invalidateQueries({ queryKey: ['case-rating-binding', item.id] }); onSaved() },
  })
  const canEdit = currentRule?.status === 'active'
  const functions = content?.functions || []
  const chosen = functions.flatMap(fn => fn.indicators.map(ind => ({ fn, ind }))).find(x => x.ind.id === indicatorId)
  return <>
    <div className="fixed inset-0 z-50 bg-slate-950/30" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }} />
    <aside className="fixed inset-y-0 right-0 z-[60] flex w-full max-w-[660px] flex-col border-l border-slate-200 bg-white shadow-2xl">
      <header className="flex items-start justify-between border-b border-slate-200/80 bg-slate-50/60 px-6 py-5"><div className="min-w-0"><p className="text-xs font-medium tracking-wide text-slate-500">测试用例评分配置</p><h2 className="mt-1.5 truncate text-xl font-semibold tracking-tight text-slate-900">{item.name}</h2><div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500"><span className="truncate">所属套件：{item.suite_name}</span><span className="truncate">执行目标：{item.path}</span></div></div><button onClick={onClose} aria-label="关闭配置" className="ml-4 rounded-lg p-2 text-slate-400 transition-colors hover:bg-slate-200/70 hover:text-slate-700">✕</button></header>
      <div className="flex-1 space-y-6 overflow-y-auto bg-slate-50/40 px-6 py-5">
        <section className="rounded-xl border border-slate-200/90 bg-white p-4 shadow-sm shadow-slate-200/30"><div className="mb-3 flex items-center gap-2.5"><span className="flex h-6 w-6 items-center justify-center rounded-md bg-blue-50 text-xs font-semibold text-blue-700">01</span><label className="text-sm font-semibold text-slate-800">评分规则集</label></div><select value={ruleSetId} onChange={e => { setRuleSetId(e.target.value); setIndicatorId('') }} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-100"><option value="">不配置 AI 评分</option>{ruleSets.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}{item.rule_set_id && !ruleSets.some(r => r.id === item.rule_set_id) && <option value={item.rule_set_id}>{item.rule_set_name || '当前关联规则集'}（已停用）</option>}</select>{currentRule?.status === 'inactive' && <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">该规则集已停用，当前配置仅供查看；重新启用后才能修改。</p>}</section>
        {ruleSetId && canEdit && <section className="space-y-3"><div className="flex items-center justify-between"><div className="flex items-center gap-2.5"><span className="flex h-6 w-6 items-center justify-center rounded-md bg-blue-50 text-xs font-semibold text-blue-700">02</span><h3 className="text-sm font-semibold text-slate-800">选择评分指标</h3></div><span className="text-xs text-slate-400">L2 / L3 选择其一</span></div><p className="text-xs leading-5 text-slate-500">按场景和功能选择对应的智能等级。</p>{contentLoading && <p className="text-sm text-slate-400">正在读取评分规则…</p>}{!contentLoading && functions.length === 0 && <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-700">该规则集尚未配置评分指标。</p>}<div className="space-y-3">{functions.map(fn => <div key={fn.id} className="overflow-hidden rounded-xl border border-slate-200/90 bg-white shadow-sm shadow-slate-200/20"><div className="border-b border-slate-100 bg-slate-50/70 px-4 py-3"><div className="text-xs text-slate-500">{fn.scenario_name}</div><div className="mt-0.5 text-sm font-semibold text-slate-800">{fn.name}</div></div><div className="space-y-2 p-3">{fn.indicators.map(ind => <div key={ind.id} className={`flex items-center justify-between gap-3 rounded-lg border px-3.5 py-3 transition-colors ${indicatorId === ind.id ? 'border-blue-300 bg-blue-50/70 shadow-sm shadow-blue-100/60' : 'border-slate-200/80 bg-white hover:border-slate-300 hover:bg-slate-50/70'}`}><label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3"><input type="radio" name="case-rating-indicator" checked={indicatorId === ind.id} onChange={() => setIndicatorId(ind.id)} className="h-4 w-4 accent-blue-600" /><span className="min-w-0"><span className="block text-sm font-semibold text-slate-800">{ind.level_code}</span><span className="mt-0.5 block text-xs text-slate-500">{ind.name} · {ind.dimensions.length} 个评分维度</span></span></label><button onClick={() => setDetail({ contentId: content!.id, indicatorId: ind.id, heading: `${fn.name} ${ind.level_code}` })} className="shrink-0 rounded-md px-2.5 py-1.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-50 hover:text-blue-900">查看规则</button></div>)}</div></div>)}</div></section>}
        {ruleSetId && !canEdit && content && <section className="space-y-2"><h3 className="text-sm font-semibold text-slate-800">当前关联规则（只读）</h3>{functions.flatMap(fn => fn.indicators.map(ind => ({ fn, ind }))).map(({ fn, ind }) => <div key={ind.id} className="flex items-center justify-between rounded-lg border border-slate-200 p-3"><span className="text-sm">{fn.name} {ind.level_code}</span><button onClick={() => setDetail({ contentId: content.id, indicatorId: ind.id, heading: `${fn.name} ${ind.level_code}` })} className="text-xs text-blue-700">查看规则</button></div>)}</section>}
        {chosen && <div className="flex items-center justify-between gap-3 rounded-lg border border-blue-100 bg-blue-50/70 px-3.5 py-2.5"><div className="flex min-w-0 items-center gap-2"><span className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue-600" /><span className="truncate text-xs font-medium text-blue-900">已选择：{chosen.fn.name} · {chosen.ind.level_code}</span></div><span className="shrink-0 text-xs text-blue-700">{chosen.ind.dimensions.length} 个评分维度</span></div>}
        {save.isError && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{(save.error as any)?.response?.data?.detail || '保存失败，请稍后重试。'}</p>}
        {bindingLoading && <p className="text-xs text-slate-400">正在读取当前配置…</p>}
      </div>
      <footer className="flex items-center justify-between border-t border-slate-200/80 bg-white px-6 py-4 shadow-[0_-4px_16px_rgba(15,23,42,0.035)]"><button onClick={() => { setRuleSetId(''); setIndicatorId('') }} className="text-sm text-slate-500 hover:text-rose-600">清除配置</button><div className="flex gap-2"><button onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm text-slate-600">取消</button><button onClick={() => save.mutate()} disabled={save.isPending || (!!ruleSetId && (!indicatorId || !currentRule?.content_id || !canEdit))} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50">{save.isPending ? '保存中…' : '保存配置'}</button></div></footer>
    </aside>
    {detail && <RuleDetail {...detail} onClose={() => setDetail(null)} />}
  </>
}

export default function CaseRatingConfig() {
  const qc = useQueryClient()
  const [q, setQ] = useState('')
  const [status, setStatus] = useState('all')
  const [page, setPage] = useState(1)
  const [active, setActive] = useState<CaseRow | null>(null)
  const [detail, setDetail] = useState<{ contentId: string; indicatorId: string; heading: string } | null>(null)
  const { data: rulePage } = useQuery({ queryKey: ['case-rating-active-rule-sets'], queryFn: () => api.get<{ items: RuleSet[] }>('/ratings/rule-sets', { params: { status: 'active', page: 1, page_size: 50 } }).then(r => r.data) })
  const rules = rulePage?.items || []
  const { data, isLoading, isError } = useQuery({
    queryKey: ['case-rating-config-list', q, status, page],
    queryFn: () => api.get<{ items: CaseRow[]; total: number }>('/ratings/test-cases', { params: { q, status: status === 'all' ? '' : status, page, page_size: PAGE_SIZE } }).then(r => r.data),
  })
  const items = data?.items || []
  const total = data?.total || 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const refresh = () => qc.invalidateQueries({ queryKey: ['case-rating-config-list'] })
  return <div className="mx-auto max-w-[1500px] space-y-5">
    <div><h1 className="text-xl font-semibold tracking-tight text-slate-900">AI 评分配置</h1><p className="text-sm leading-6 text-slate-500">集中管理测试用例的评分规则。每个用例只能关联一个明确的评分指标。</p></div>
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200/90 bg-white p-3 shadow-sm shadow-slate-200/40"><input value={q} onChange={e => { setQ(e.target.value); setPage(1) }} placeholder="搜索用例名称或所属套件…" className="min-w-[220px] flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-blue-400" /><select value={status} onChange={e => { setStatus(e.target.value); setPage(1) }} className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"><option value="all">全部状态</option><option value="configured">已配置</option><option value="unconfigured">未配置</option></select></div>
    <div className="overflow-hidden rounded-xl border border-slate-200/90 bg-white shadow-sm shadow-slate-200/50"><div className="grid grid-cols-[minmax(180px,0.95fr)_minmax(280px,1.4fr)_100px_88px] items-center gap-4 border-b border-slate-200/80 bg-slate-50/80 px-5 py-3.5 text-xs font-semibold tracking-wide text-slate-500"><span>所属套件</span><span>当前评分规则</span><span>状态</span><span className="text-right">操作</span></div>{isLoading && <div className="p-8 text-center text-sm text-slate-400">正在加载用例…</div>}{isError && <div className="p-8 text-center text-sm text-rose-600">读取用例评分配置失败。</div>}{!isLoading && !isError && !items.length && <div className="p-10 text-center text-sm text-slate-400">暂无符合条件的测试用例。</div>}
      {items.map(item => <div key={item.id} className="grid min-h-[60px] grid-cols-[minmax(180px,0.95fr)_minmax(280px,1.4fr)_100px_88px] items-center gap-4 border-b border-slate-100/90 px-5 py-3 last:border-0 transition-colors duration-150 hover:bg-slate-50/70"><div className="truncate text-sm font-medium text-slate-700" title={item.suite_name}>{item.suite_name}</div><div className="min-w-0">{item.indicator_id ? <><div className="truncate text-sm font-semibold text-slate-800">{item.indicator_name || item.function_name}</div><div className="mt-1 truncate text-xs leading-4 text-slate-500">{item.scenario_name} <span className="px-1 text-slate-300">·</span> {item.function_name} <span className="px-1 text-slate-300">·</span> {item.level_code}</div></> : <span className="text-sm text-slate-400">尚未配置</span>}</div><div>{item.enabled ? <span className="inline-flex min-w-[64px] justify-center rounded-full bg-emerald-50/90 px-2.5 py-1 text-xs font-medium text-emerald-700 ring-1 ring-inset ring-emerald-100">已配置</span> : <span className="inline-flex min-w-[64px] justify-center rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-500 ring-1 ring-inset ring-slate-200/70">未配置</span>}</div><div className="flex justify-end"><button onClick={() => setActive(item)} className="rounded-md px-3 py-1.5 text-xs font-semibold text-blue-700 transition-colors hover:bg-blue-50 hover:text-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2">配置</button></div></div>)}
    </div>
    <div className="flex items-center justify-between text-sm text-slate-500"><span>共 {total} 条用例</span><div className="flex items-center gap-2"><button disabled={page <= 1} onClick={() => setPage(v => v - 1)} className="rounded-lg border border-slate-200 px-3 py-1.5 disabled:opacity-40">上一页</button><span>第 {page} / {totalPages} 页</span><button disabled={page >= totalPages} onClick={() => setPage(v => v + 1)} className="rounded-lg border border-slate-200 px-3 py-1.5 disabled:opacity-40">下一页</button></div></div>
    {active && <ConfigDrawer item={active} ruleSets={rules} onClose={() => setActive(null)} onSaved={() => { setActive(null); refresh() }} />}
    {detail && <RuleDetail {...detail} onClose={() => setDetail(null)} />}
  </div>
}
