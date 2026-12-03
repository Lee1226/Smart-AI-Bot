import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'

type RuleSet = { id: string; name: string; status: string; content_id: string | null }
type CaseRow = {
  id: string; suite_id: string; suite_name: string; name: string; path: string; expected: string
  rule_content_id: string | null; rule_set_id: string | null; rule_set_name: string | null
  rule_set_status: string | null; indicator_id: string | null; scenario_name: string | null
  function_name: string | null; level_code: string | null; indicator_name: string | null
  rating_selections?: string[]; enabled: boolean
}
const PAGE_SIZE = 20

type FunctionRow = {
  id: string; name: string; scenario_code: string; scenario_name: string;
  description: string; sort_order: number;
  levels: { level_code: string; indicator_count: number }[];
}
type FunctionPage = {
  items: FunctionRow[];
  scenario_counts: Record<string, number>;
  all_count: number;
  page: number; page_size: number; total: number;
}
const SCENARIOS = [
  { code: 'ai_learning', label: 'AI学习' },
  { code: 'ai_office', label: 'AI办公' },
  { code: 'ai_life', label: 'AI生活' },
  { code: 'ai_imaging', label: 'AI影像' },
  { code: 'ai_social', label: 'AI社交' },
]

function ConfigDrawer({ item, ruleSets, onClose, onSaved }: { item: CaseRow; ruleSets: RuleSet[]; onClose: () => void; onSaved: () => void }) {
  const qc = useQueryClient()
  const [ruleSetId, setRuleSetId] = useState(item.rule_set_id || '')
  const [selectedLevels, setSelectedLevels] = useState<Record<string, string>>({})
  const [selectedFunctionNames, setSelectedFunctionNames] = useState<Record<string, string>>({})
  const [search, setSearch] = useState('')
  const [scenario, setScenario] = useState('')
  const [page, setPage] = useState(1)
  const [expanded, setExpanded] = useState<string[]>([])
  const { data: existing = [], isLoading: bindingLoading } = useQuery({
    queryKey: ['case-rating-binding', item.id],
    queryFn: () => api.get<any[]>(`/ratings/test-cases/${item.id}/bindings`).then(r => r.data),
  })
  useEffect(() => {
    if (existing.length) {
      const grouped: Record<string, string> = {}
      const names: Record<string, string> = {}
      existing.forEach((binding: any) => {
        grouped[binding.function_id] = binding.level_code
        names[binding.function_id] = binding.function_name
      })
      setSelectedLevels(grouped)
      setSelectedFunctionNames(names)
    }
  }, [existing])
  const currentRule = ruleSets.find(r => r.id === ruleSetId) || (item.rule_set_id === ruleSetId && item.rule_content_id ? { id: ruleSetId, name: item.rule_set_name || '当前关联规则集', status: item.rule_set_status || 'inactive', content_id: item.rule_content_id } : undefined)
  const canEdit = currentRule?.status === 'active'
  const functionQuery = useQuery({
    queryKey: ['case-rating-functions', currentRule?.content_id, search, scenario, page],
    queryFn: () => api.get<FunctionPage>(`/ratings/content/${currentRule!.content_id}/functions`, {
      params: { q: search, scenario_code: scenario, page, page_size: 10 },
    }).then(r => r.data),
    enabled: !!currentRule?.content_id,
    placeholderData: previousData => previousData,
  })
  const functionPage = functionQuery.data
  const functions = functionPage?.items || []
  const totalPages = Math.max(1, Math.ceil((functionPage?.total || 0) / 10))
  const save = useMutation({
    mutationFn: () => api.put(`/ratings/test-cases/${item.id}/bindings`,
      Object.entries(selectedLevels).map(([function_id, level_code]) => ({
        rule_content_id: currentRule!.content_id!, function_id, level_code, enabled: true,
      }))),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['case-rating-config-list'] })
      await qc.invalidateQueries({ queryKey: ['case-rating-binding', item.id] })
      onSaved()
    },
  })
  const toggleLevel = (functionId: string, levelCode: string) => {
    const alreadySelected = selectedLevels[functionId] === levelCode
    const hasLegacyMultiple = Object.keys(selectedLevels).length > 1
    if (alreadySelected && !hasLegacyMultiple) {
      setSelectedLevels({})
      setSelectedFunctionNames({})
      return
    }
    // If older data contains multiple functions, choosing any one explicitly
    // normalizes the draft to that single function/level.
    setSelectedLevels({ [functionId]: levelCode })
    const functionName = functions.find(fn => fn.id === functionId)?.name
    const knownName = functionName || selectedFunctionNames[functionId]
    setSelectedFunctionNames(knownName ? { [functionId]: knownName } : {})
  }
  const toggleExpanded = (functionId: string) => setExpanded(current =>
    current.includes(functionId) ? current.filter(id => id !== functionId) : [...current, functionId]
  )
  const chosenCount = Object.keys(selectedLevels).length
  const selectedDraftCount = chosenCount
  const savedGroups = Object.entries(existing.reduce((acc: Record<string, any>, binding: any) => {
    const key = binding.function_id
    if (!acc[key]) acc[key] = { function_id: key, function_name: binding.function_name, scenario_name: binding.scenario_name, level_code: binding.level_code, count: 0 }
    acc[key].count += 1
    return acc
  }, {}))
  const savedSelectionMap = Object.fromEntries(savedGroups.map(([key, group]: any) => [key, group.level_code]))
  const normalizedSaved = Object.entries(savedSelectionMap).sort(([a], [b]) => a.localeCompare(b))
  const normalizedDraft = Object.entries(selectedLevels).sort(([a], [b]) => a.localeCompare(b))
  const hasPendingChanges = JSON.stringify(normalizedSaved) !== JSON.stringify(normalizedDraft)
  const draftSelection = Object.entries(selectedLevels).map(([functionId, levelCode]) => ({
    function_id: functionId,
    function_name: selectedFunctionNames[functionId] || functions.find(fn => fn.id === functionId)?.name || '已选功能',
    level_code: levelCode,
  }))
  return <>
    <div className="fixed inset-0 z-50 bg-slate-950/30" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }} />
    <aside className="fixed inset-y-0 right-0 z-[60] flex w-full max-w-[700px] flex-col border-l border-slate-200 bg-white shadow-2xl">
      <header className="flex items-center justify-between border-b border-slate-200/80 bg-slate-50/60 px-6 py-4"><div className="min-w-0 space-y-1.5 text-sm"><div className="truncate text-slate-500"><span className="font-medium text-slate-700">所属套件：</span>{item.suite_name}</div><div className="truncate text-slate-500"><span className="font-medium text-slate-700">用例名称：</span>{item.name}</div></div><button onClick={onClose} aria-label="关闭配置" className="ml-4 rounded-lg p-2 text-slate-400 transition-colors hover:bg-slate-200/70 hover:text-slate-700">✕</button></header>
      <div className="flex-1 space-y-6 overflow-y-auto bg-slate-50/40 px-6 py-5">
        <section className="rounded-xl border border-slate-200/90 bg-white p-4 shadow-sm shadow-slate-200/30"><div className="mb-3 flex items-center gap-2.5"><span className="flex h-6 w-6 items-center justify-center rounded-md bg-blue-50 text-xs font-semibold text-blue-700">01</span><label className="text-sm font-semibold text-slate-800">评分规则集</label></div><select value={ruleSetId} onChange={e => { setRuleSetId(e.target.value); setSelectedLevels({}); setSelectedFunctionNames({}); setPage(1); setScenario(''); setSearch('') }} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-100"><option value="">不配置 AI 评分</option>{ruleSets.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}{item.rule_set_id && !ruleSets.some(r => r.id === item.rule_set_id) && <option value={item.rule_set_id}>{item.rule_set_name || '当前关联规则集'}（已停用）</option>}</select>{currentRule?.status === 'inactive' && <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">该规则集已停用，当前配置仅供查看；重新启用后才能修改。</p>}</section>
        {ruleSetId && canEdit && <section className="space-y-3">
          <div className="flex items-center justify-between"><div className="flex items-center gap-2.5"><span className="flex h-6 w-6 items-center justify-center rounded-md bg-blue-50 text-xs font-semibold text-blue-700">02</span><h3 className="text-sm font-semibold text-slate-800">选择评分指标</h3></div><span className="text-xs text-slate-400">先选功能，再选 L2 / L3</span></div>
          <input value={search} onChange={e => { setSearch(e.target.value); setPage(1) }} placeholder="搜索功能名称…" className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100"/>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => { setScenario(''); setPage(1) }} className={`rounded-full border px-3 py-1.5 text-xs font-medium ${!scenario ? 'border-blue-200 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}>全部 ({functionPage?.all_count ?? '—'})</button>
            {SCENARIOS.map(s => <button key={s.code} onClick={() => { setScenario(s.code); setPage(1) }} className={`rounded-full border px-3 py-1.5 text-xs font-medium ${scenario === s.code ? 'border-blue-200 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}>{s.label} ({functionPage?.scenario_counts?.[s.code] ?? 0})</button>)}
          </div>
          <div className="flex items-center justify-between"><h4 className="text-sm font-semibold text-slate-800">功能列表</h4><span className="text-xs text-slate-400">共 {functionPage?.total ?? 0} 个功能</span></div>
          {functionQuery.isLoading && <p className="py-8 text-center text-sm text-slate-400">正在加载功能…</p>}
          {functionQuery.isError && <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">功能列表加载失败，请重试。</p>}
          {!functionQuery.isLoading && !functions.length && <p className="rounded-lg border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-400">没有找到符合条件的功能。</p>}
          <div className="space-y-2">
            {functions.map(fn => {
              const selectedLevel = selectedLevels[fn.id]
              const isExpanded = expanded.includes(fn.id)
              return <div key={fn.id} className={`overflow-hidden rounded-xl border bg-white ${selectedLevel ? 'border-blue-200 shadow-sm shadow-blue-100/50' : 'border-slate-200'}`}>
                <button onClick={() => toggleExpanded(fn.id)} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-slate-50/70">
                  <span className="flex min-w-0 items-center gap-2.5"><span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${selectedLevel ? 'bg-blue-600 text-white' : 'border border-slate-300 text-transparent'}`}>{selectedLevel ? '✓' : ''}</span><span className="min-w-0"><span className="block text-sm font-semibold text-slate-800">{fn.name}</span><span className="mt-0.5 block text-xs text-slate-500">{fn.scenario_name}{selectedLevel ? ` · 已选 ${selectedLevel}` : ' · 尚未选择等级'}</span></span></span>
                  <span className="flex shrink-0 items-center gap-2"><span className="text-xs text-slate-400">{fn.levels.reduce((n, l) => n + l.indicator_count, 0)} 个指标</span><span className="text-slate-400">{isExpanded ? '⌃' : '⌄'}</span></span>
                </button>
                {isExpanded && <div className="border-t border-slate-100 bg-slate-50/50 p-3"><p className="mb-2 text-xs font-medium text-slate-500">选择该功能的智能等级</p><div className="grid grid-cols-2 gap-2">
                  {fn.levels.map(level => <button key={level.level_code} onClick={() => toggleLevel(fn.id, level.level_code)} className={`rounded-lg border px-3 py-3 text-left transition-colors ${selectedLevel === level.level_code ? 'border-blue-300 bg-blue-50 text-blue-800 ring-1 ring-blue-100' : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'}`}><span className="flex items-center justify-between"><span className="text-sm font-semibold">{level.level_code}</span>{selectedLevel === level.level_code && <span className="text-xs font-semibold text-blue-700">已选择</span>}</span><span className="mt-1 block text-xs text-slate-500">{level.indicator_count} 个评分指标 · 整体绑定</span></button>)}
                </div></div>}
              </div>
            })}
          </div>
          <div className="flex items-center justify-between border-t border-slate-200 pt-3"><span className="text-xs text-slate-500">显示第 {functionPage?.total ? (page - 1) * 10 + 1 : 0}–{Math.min(page * 10, functionPage?.total || 0)} 项，共 {functionPage?.total || 0} 项</span><div className="flex items-center gap-2"><button disabled={page <= 1} onClick={() => setPage(v => v - 1)} className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-600 disabled:opacity-40">上一页</button><span className="text-xs tabular-nums text-slate-500">{page} / {totalPages}</span><button disabled={page >= totalPages} onClick={() => setPage(v => v + 1)} className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-600 disabled:opacity-40">下一页</button></div></div>
        </section>}
        {ruleSetId && !canEdit && <section className="space-y-2"><h3 className="text-sm font-semibold text-slate-800">当前关联规则（只读）</h3>{bindingLoading && <p className="text-xs text-slate-400">正在读取当前配置…</p>}{savedGroups.map(([key, group]: any) => <div key={key} className="flex items-center justify-between rounded-lg border border-slate-200 bg-white p-3"><span className="text-sm">{group.function_name} · {group.level_code}</span><span className="text-xs text-slate-500">{group.count} 个指标</span></div>)}</section>}
        {ruleSetId && canEdit && !bindingLoading && <div className="rounded-lg border border-slate-200 bg-white px-3.5 py-3">
          {hasPendingChanges ? <>
            <div className="mb-3 flex items-center justify-between"><span className="text-xs font-semibold text-slate-800">配置变更</span><span className="rounded-full bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-700">尚未保存</span></div>
            <div className="space-y-2">
              <div className="rounded-md bg-slate-50 px-3 py-2"><p className="mb-1 text-[11px] text-slate-500">原有配置 · 当前生效</p>{savedGroups.length ? savedGroups.map(([key, group]: any) => <p key={key} className="text-sm font-medium text-slate-800">{group.function_name} · {group.level_code}</p>) : <p className="text-sm text-slate-400">暂无已保存配置</p>}</div>
              <div className="flex justify-center text-slate-400">↓</div>
              <div className="rounded-md border border-amber-200 bg-amber-50/40 px-3 py-2"><p className="mb-1 text-[11px] text-slate-500">本次修改 · 保存后生效</p>{draftSelection.length ? draftSelection.map(item => <p key={item.function_id} className="text-sm font-medium text-slate-800">{item.function_name} · {item.level_code}</p>) : <p className="text-sm text-slate-400">未选择功能（保存后将清除原配置）</p>}</div>
            </div>
          </> : <>
            <div className="mb-2 flex items-center justify-between"><span className="text-xs font-semibold text-slate-800">已选择 {savedGroups.length} 个功能</span><span className="rounded-full bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700">已保存</span></div>
            {savedGroups.length ? <div className="flex flex-wrap gap-1.5">{savedGroups.map(([key, group]: any) => <span key={key} className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-700">{group.function_name} · {group.level_code}</span>)}</div> : <p className="text-xs text-slate-400">尚未选择功能</p>}
          </>}
        </div>}
        {save.isError && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{(save.error as any)?.response?.data?.detail || '保存失败，请稍后重试。'}</p>}
        {bindingLoading && <p className="text-xs text-slate-400">正在读取当前配置…</p>}
      </div>
      <footer className="flex items-center justify-between border-t border-slate-200/80 bg-white px-6 py-4 shadow-[0_-4px_16px_rgba(15,23,42,0.035)]"><button onClick={() => { setRuleSetId(''); setSelectedLevels({}); setSelectedFunctionNames({}) }} className="text-sm text-slate-500 hover:text-rose-600">清除配置</button><div className="flex gap-2"><button onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm text-slate-600">取消</button><button onClick={() => save.mutate()} disabled={save.isPending || (!!ruleSetId && (!currentRule?.content_id || !canEdit)) || selectedDraftCount > 1} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50">{save.isPending ? '保存中…' : '保存配置'}</button></div></footer>
    </aside>
  </>
}

export default function CaseRatingConfig() {
  const qc = useQueryClient()
  const [q, setQ] = useState('')
  const [status, setStatus] = useState('all')
  const [page, setPage] = useState(1)
  const [active, setActive] = useState<CaseRow | null>(null)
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
    <div><h1 className="text-xl font-semibold tracking-tight text-slate-900">AI 评分配置</h1><p className="text-sm leading-6 text-slate-500">集中管理测试用例的评分规则。每个用例选择一个功能及智能等级，自动关联该等级下的完整评分指标。</p></div>
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200/90 bg-white p-3 shadow-sm shadow-slate-200/40"><input value={q} onChange={e => { setQ(e.target.value); setPage(1) }} placeholder="搜索用例名称或所属套件…" className="min-w-[220px] flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-blue-400" /><select value={status} onChange={e => { setStatus(e.target.value); setPage(1) }} className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"><option value="all">全部状态</option><option value="configured">已配置</option><option value="unconfigured">未配置</option></select></div>
    <div className="overflow-hidden rounded-xl border border-slate-200/90 bg-white shadow-sm shadow-slate-200/50"><div className="grid grid-cols-[minmax(160px,0.85fr)_minmax(180px,1fr)_minmax(260px,1.4fr)_100px_88px] items-center gap-4 border-b border-slate-200/80 bg-slate-50/80 px-5 py-3.5 text-xs font-semibold tracking-wide text-slate-500"><span>所属套件</span><span>测试用例名称</span><span>当前评分规则</span><span>状态</span><span className="text-right">操作</span></div>{isLoading && <div className="p-8 text-center text-sm text-slate-400">正在加载用例…</div>}{isError && <div className="p-8 text-center text-sm text-rose-600">读取用例评分配置失败。</div>}{!isLoading && !isError && !items.length && <div className="p-10 text-center text-sm text-slate-400">暂无符合条件的测试用例。</div>}
      {items.map(item => <div key={item.id} className="grid min-h-[60px] grid-cols-[minmax(160px,0.85fr)_minmax(180px,1fr)_minmax(260px,1.4fr)_100px_88px] items-center gap-4 border-b border-slate-100/90 px-5 py-3 last:border-0 transition-colors duration-150 hover:bg-slate-50/70"><div className="truncate text-sm font-medium text-slate-700" title={item.suite_name}>{item.suite_name}</div><div className="truncate text-sm font-medium text-slate-800" title={item.name}>{item.name || '未命名用例'}</div><div className="min-w-0">{item.rating_selections?.length ? <div className="flex flex-wrap gap-1.5">{item.rating_selections.map(label => <span key={label} className="rounded-md bg-blue-50 px-2 py-1 text-xs font-medium text-blue-800">{label}</span>)}</div> : <span className="text-sm text-slate-400">尚未配置</span>}</div><div>{item.enabled ? <span className="inline-flex min-w-[64px] justify-center rounded-full bg-emerald-50/90 px-2.5 py-1 text-xs font-medium text-emerald-700 ring-1 ring-inset ring-emerald-100">已配置</span> : <span className="inline-flex min-w-[64px] justify-center rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-500 ring-1 ring-inset ring-slate-200/70">未配置</span>}</div><div className="flex justify-end"><button onClick={() => setActive(item)} className="rounded-md px-3 py-1.5 text-xs font-semibold text-blue-700 transition-colors hover:bg-blue-50 hover:text-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2">配置</button></div></div>)}
    </div>
    <div className="flex items-center justify-between text-sm text-slate-500"><span>共 {total} 条用例</span><div className="flex items-center gap-2"><button disabled={page <= 1} onClick={() => setPage(v => v - 1)} className="rounded-lg border border-slate-200 px-3 py-1.5 disabled:opacity-40">上一页</button><span>第 {page} / {totalPages} 页</span><button disabled={page >= totalPages} onClick={() => setPage(v => v + 1)} className="rounded-lg border border-slate-200 px-3 py-1.5 disabled:opacity-40">下一页</button></div></div>
    {active && <ConfigDrawer item={active} ruleSets={rules} onClose={() => setActive(null)} onSaved={() => { setActive(null); refresh() }} />}
  </div>
}
