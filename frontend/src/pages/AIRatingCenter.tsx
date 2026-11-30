import { useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'

type RatingVersion = {
  id: string; version: number; status: 'draft' | 'published' | 'withdrawn'
  source_type: string; source_filename: string; created_at: string; published_at?: string | null
}
type RatingRuleSet = { id: string; name: string; description: string; status: string; created_at?: string; updated_at?: string; latest_version: RatingVersion | null }
type RuleSetPage = { items: RatingRuleSet[]; page: number; page_size: number; total: number }
type IndicatorRow = {
  id: string; function_id: string; function_name: string; scenario_code: string; scenario_name: string
  level_code: string; name: string; description: string
  dimension_count: number; weight_total: number; weight_valid: boolean
}
type IndicatorPage = {
  items: IndicatorRow[]; page: number; page_size: number; total: number
  summary: { function_count: number; level_count: number; indicator_count: number; dimension_count: number }
}
type IndicatorDetail = {
  id: string; function_id: string; function_name: string; scenario_code: string; scenario_name: string
  level_code: string; name: string; description: string
  weight_total: number
  dimensions: Array<{
    id: string; name: string; description: string; weight_percent: number
    score_min: number; score_max: number
    grades: Array<{ code: string; min_score: number; criteria: string }>
  }>
}
type Preview = {
  filename: string; sheet_names: string[]
  scenario_summary: Array<{ scenario_code: string; scenario_name: string; source_rows: number; function_count: number; indicator_count: number; dimension_count: number }>
  source_rows: number; function_count: number; level_count: number; indicator_count: number; dimension_count: number
  weight_errors: string[]; can_import: boolean; preview_limit: number
  indicators_preview: Array<{ scenario_code: string; scenario_name: string; function_name: string; level_code: string; name: string; dimension_count: number; weight_total: number }>
}
const statusLabel: Record<string, string> = { draft: '草稿', published: '已发布', withdrawn: '旧版已撤回' }
const PAGE_SIZE = 20

export default function AIRatingCenter() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const location = useLocation()
  const ruleSetId = location.pathname.match(/^\/ratings\/([^/]+)$/)?.[1] || ''
  const isRuleSetDetail = !!ruleSetId
  const [file, setFile] = useState<File | null>(null)
  const [ruleName, setRuleName] = useState('')
  const [description, setDescription] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [message, setMessage] = useState('')
  const [selectedVersionId, setSelectedVersionId] = useState('')
  const [ruleSetPage, setRuleSetPage] = useState(1)
  const [ruleSetSearch, setRuleSetSearch] = useState('')
  const [debouncedRuleSetSearch, setDebouncedRuleSetSearch] = useState('')
  const [ruleSetStatus, setRuleSetStatus] = useState('')
  const [ruleSetSort, setRuleSetSort] = useState('updated_at')
  const [ruleSetSortOrder, setRuleSetSortOrder] = useState('desc')
  const [selectedRuleSetId, setSelectedRuleSetId] = useState('')
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [newRuleSetName, setNewRuleSetName] = useState('')
  const [newRuleSetDescription, setNewRuleSetDescription] = useState('')
  const [selectedIndicatorId, setSelectedIndicatorId] = useState('')
  const [query, setQuery] = useState('')
  const [scenarioFilter, setScenarioFilter] = useState('')
  const [functionFilter, setFunctionFilter] = useState('')
  const [functionSearch, setFunctionSearch] = useState('')
  const [debouncedFunctionSearch, setDebouncedFunctionSearch] = useState('')
  const [functionPage, setFunctionPage] = useState(1)
  const [levelFilter, setLevelFilter] = useState('')
  const [page, setPage] = useState(1)
  const [compareMode, setCompareMode] = useState(false)
  const [editor, setEditor] = useState<{ kind: 'function' | 'indicator' | 'dimension'; mode: 'create' | 'edit'; id?: string } | null>(null)
  const [editForm, setEditForm] = useState<any>({})

  const rulesQuery = useQuery({
    queryKey: ['ai-rating-rule-sets', debouncedRuleSetSearch, ruleSetStatus, ruleSetSort, ruleSetSortOrder, ruleSetPage],
    queryFn: () => api.get<RuleSetPage>('/ratings/rule-sets', { params: {
      q: debouncedRuleSetSearch || undefined, status: ruleSetStatus || undefined,
      sort_by: ruleSetSort, sort_order: ruleSetSortOrder, page: ruleSetPage, page_size: 20,
    } }).then(r => r.data),
    enabled: !isRuleSetDetail,
  })
  const ruleSetDetailQuery = useQuery({
    queryKey: ['ai-rating-rule-set', ruleSetId],
    queryFn: () => api.get<RatingRuleSet>(`/ratings/rule-sets/${ruleSetId}`).then(r => r.data),
    enabled: isRuleSetDetail,
  })
  const versionsQuery = useQuery({
    queryKey: ['ai-rating-versions', selectedRuleSetId],
    queryFn: () => api.get<{ items: RatingVersion[] }>('/ratings/rule-sets/' + selectedRuleSetId + '/versions').then(r => r.data),
    enabled: !!selectedRuleSetId,
  })
  const versionQuery = useQuery({
    queryKey: ['ai-rating-version', selectedVersionId],
    queryFn: () => api.get<RatingVersion>(`/ratings/versions/${selectedVersionId}/summary`).then(r => r.data),
    enabled: !!selectedVersionId,
  })
  const functionsQuery = useQuery({
    queryKey: ['ai-rating-functions', selectedVersionId, scenarioFilter, functionSearch, functionPage],
    queryFn: () => api.get<{ items: Array<{ id: string; name: string; scenario_name: string; description: string; sort_order: number }>; total: number }>(
      `/ratings/versions/${selectedVersionId}/functions`,
      { params: { q: debouncedFunctionSearch.trim() || undefined, scenario_code: scenarioFilter || undefined, page: functionPage, page_size: 20 } }
    ).then(r => r.data),
    enabled: !!selectedVersionId,
  })
  const indicatorsQuery = useQuery({
    queryKey: ['ai-rating-indicators', selectedVersionId, query, scenarioFilter, functionFilter, levelFilter, page],
    queryFn: () => api.get<IndicatorPage>(`/ratings/versions/${selectedVersionId}/indicators`, {
      params: { q: query.trim() || undefined, scenario_code: scenarioFilter || undefined,
        function_id: functionFilter || undefined, level_code: levelFilter || undefined, page, page_size: PAGE_SIZE },
    }).then(r => r.data),
    enabled: !!selectedVersionId,
    placeholderData: previous => previous,
  })
  const detailQuery = useQuery({
    queryKey: ['ai-rating-indicator', selectedVersionId, selectedIndicatorId],
    queryFn: () => api.get<IndicatorDetail>(
      `/ratings/versions/${selectedVersionId}/indicators/${selectedIndicatorId}`
    ).then(r => r.data),
    enabled: !!selectedVersionId && !!selectedIndicatorId,
  })
  const compareQuery = useQuery({
    queryKey: ['ai-rating-indicator-compare', selectedVersionId, detailQuery.data?.function_id, detailQuery.data?.name],
    queryFn: () => api.get<{ levels: IndicatorDetail[] }>(`/ratings/versions/${selectedVersionId}/compare`, {
      params: { function_id: detailQuery.data!.function_id, indicator_name: detailQuery.data!.name },
    }).then(r => r.data),
    enabled: compareMode && !!detailQuery.data,
  })

  useEffect(() => {
    setSelectedRuleSetId(ruleSetId)
    setSelectedVersionId('')
    setSelectedIndicatorId('')
    setCompareMode(false)
  }, [ruleSetId])
  useEffect(() => {
    const latest = ruleSetDetailQuery.data?.latest_version
    if (!ruleSetId || ruleSetDetailQuery.data?.id !== ruleSetId) return
    setSelectedVersionId(latest?.id || '')
  }, [ruleSetId, ruleSetDetailQuery.data])

  useEffect(() => {
    const timer = window.setTimeout(() => { setDebouncedRuleSetSearch(ruleSetSearch.trim()); setRuleSetPage(1) }, 250)
    return () => window.clearTimeout(timer)
  }, [ruleSetSearch])
  useEffect(() => {
    setScenarioFilter('')
    setFunctionFilter('')
    setFunctionSearch('')
    setLevelFilter('')
    setQuery('')
    setSelectedIndicatorId('')
    setFunctionPage(1)
    setPage(1)
  }, [selectedVersionId])
  useEffect(() => { setPage(1) }, [query, scenarioFilter, functionFilter, levelFilter])
  useEffect(() => {
    const timer = window.setTimeout(() => { setDebouncedFunctionSearch(functionSearch.trim()); setFunctionPage(1) }, 250)
    return () => window.clearTimeout(timer)
  }, [functionSearch])
  useEffect(() => { setFunctionPage(1) }, [scenarioFilter])
  useEffect(() => {
    if (indicatorsQuery.data?.items.length && !indicatorsQuery.data.items.some(item => item.id === selectedIndicatorId)) {
      setSelectedIndicatorId(indicatorsQuery.data.items[0].id)
    }
    if (!indicatorsQuery.data?.items.length) setSelectedIndicatorId('')
  }, [indicatorsQuery.data, selectedIndicatorId])

  const refreshRuleData = () => {
    queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] })
    queryClient.invalidateQueries({ queryKey: ['ai-rating-version', selectedVersionId] })
    queryClient.invalidateQueries({ queryKey: ['ai-rating-indicators', selectedVersionId] })
  }
  const withdrawMutation = useMutation({
    mutationFn: (versionId: string) => api.patch(`/ratings/versions/${versionId}/withdraw`).then(r => r.data),
    onSuccess: (_data: any, versionId: string) => {
      queryClient.invalidateQueries({ queryKey: ['ai-rating-versions', selectedRuleSetId] })
      queryClient.invalidateQueries({ queryKey: ['ai-rating-version', versionId] })
      queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] })
      queryClient.invalidateQueries({ queryKey: ['ai-rating-version', versionId] })
      setMessage('该版本已恢复为草稿，可以继续编辑。')
    },
    onError: (error: any) => { const detail = error?.response?.data?.detail; setMessage(typeof detail === 'string' ? detail : detail?.message || '撤回或恢复草稿失败') },
  })
  const publishMutation = useMutation({
    mutationFn: () => api.post(`/ratings/versions/${selectedVersionId}/publish`).then(r => r.data),
    onSuccess: () => { refreshRuleData(); setMessage('规则版本已发布，可以关联到测试用例。') },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '发布失败，请检查规则完整性和权重合计'),
  })
  const createRuleSetMutation = useMutation({
    mutationFn: () => api.post('/ratings/rule-sets', {
      name: newRuleSetName.trim(), description: newRuleSetDescription.trim(),
    }).then(r => r.data),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] })
      setShowCreateDialog(false)
      setNewRuleSetName('')
      setNewRuleSetDescription('')
      const id = data?.rule_set?.id
      const versionId = data?.version?.id
      if (id && versionId) {
        setSelectedRuleSetId(id)
        setSelectedVersionId(versionId)
        navigate(`/ratings/${id}`)
      } else setMessage('规则集已创建，但未能读取新版本信息，请从列表重新打开。')
    },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '创建规则集失败'),
  })
  const createVersionMutation = useMutation({
    mutationFn: (ruleSetId: string) => api.post(`/ratings/rule-sets/${ruleSetId}/versions`).then(r => r.data),
    onSuccess: (version: RatingVersion, ruleSetId: string) => {
      queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] })
      queryClient.invalidateQueries({ queryKey: ['ai-rating-versions', ruleSetId] })
      setSelectedRuleSetId(ruleSetId); setSelectedVersionId(version.id); setSelectedIndicatorId(''); setMessage('已创建新的评分规则草稿版本。')
      navigate(`/ratings/${ruleSetId}`)
    },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '创建新版本失败'),
  })
  const updateRuleMutation = useMutation({
    mutationFn: (input: { id: string; name: string; description: string }) =>
      api.patch(`/ratings/rule-sets/${input.id}`, { name: input.name, description: input.description }).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setMessage('规则集信息已更新。') },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '更新规则集失败'),
  })
  const disableMutation = useMutation({
    mutationFn: (id: string) => api.patch(`/ratings/rule-sets/${id}/disable`).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setMessage('规则集已停用，历史版本和记录保留。') },
    onError: (error: any) => { const detail = error?.response?.data?.detail; setMessage(typeof detail === 'string' ? detail : detail?.message || '停用失败') },
  })
  const enableMutation = useMutation({
    mutationFn: (id: string) => api.patch(`/ratings/rule-sets/${id}/enable`).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setMessage('规则集已重新启用，已发布版本可以继续使用。') },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '启用失败'),
  })
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.delete(`/ratings/rule-sets/${id}`).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setSelectedVersionId(''); setMessage('规则集已删除。') },
    onError: (error: any) => {
      const detail = error?.response?.data?.detail
      setMessage(typeof detail === 'string' ? detail : detail?.message || '规则集已被引用，不能删除。')
    },
  })
  const previewMutation = useMutation({
    mutationFn: (selected: File) => {
      const form = new FormData(); form.append('file', selected)
      return api.post<Preview>('/ratings/excel/preview', form).then(r => r.data)
    },
    onSuccess: data => { setPreview(data); setMessage(''); if (!ruleName.trim()) setRuleName(data.filename.replace(/\.(xlsx|xlsm)$/i, '')) },
    onError: (error: any) => { setPreview(null); setMessage(error?.response?.data?.detail || 'Excel 预览失败，请检查文件格式和内容') },
  })
  const importMutation = useMutation({
    mutationFn: () => {
      if (!file) throw new Error('请先选择 Excel 文件')
      const form = new FormData(); form.append('file', file); form.append('name', ruleName.trim()); form.append('description', description.trim())
      return api.post('/ratings/excel/import', form).then(r => r.data)
    },
    onSuccess: (data: any) => {
      setMessage('评分规则已导入为草稿版本。检查规则内容后即可发布。')
      setFile(null); setPreview(null); setDescription('')
      queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] })
      if (data?.rule_set?.id && data?.version?.id) {
        setSelectedRuleSetId(data.rule_set.id)
        setSelectedVersionId(data.version.id)
        navigate(`/ratings/${data.rule_set.id}`)
      }
    },
    onError: (error: any) => {
      const detail = error?.response?.data?.detail
      setMessage(typeof detail === 'string' ? detail : detail?.message || '导入失败，请检查评分规则')
    },
  })

  const totals = useMemo(() => preview ? [
    ['场景工作表', preview.sheet_names.length], ['功能', preview.function_count], ['智能等级', preview.level_count],
    ['评分指标', preview.indicator_count], ['评分维度', preview.dimension_count],
  ] : [], [preview])
  const previewRows = preview?.indicators_preview || []
  const totalRuleSetPages = Math.max(1, Math.ceil((rulesQuery.data?.total || 0) / 20))
  const isDraft = ruleSetDetailQuery.data?.status === 'active' && versionQuery.data?.status === 'draft'
  const selectedFunction = functionsQuery.data?.items.find(item => item.id === functionFilter)
  const closeEditor = () => { setEditor(null); setEditForm({}) }
  const openEditor = (kind: 'function' | 'indicator' | 'dimension', mode: 'create' | 'edit', initial: any = {}, id?: string) => {
    setEditor({ kind, mode, id }); setEditForm(initial)
  }
  const refreshWorkbench = () => {
    queryClient.invalidateQueries({ queryKey: ['ai-rating-functions', selectedVersionId] })
    queryClient.invalidateQueries({ queryKey: ['ai-rating-indicators', selectedVersionId] })
    queryClient.invalidateQueries({ queryKey: ['ai-rating-indicator', selectedVersionId] })
    queryClient.invalidateQueries({ queryKey: ['ai-rating-indicator-compare', selectedVersionId] })
  }
  const gradeDefaults = () => [
    { code: 'S', min_score: 90, criteria: '' }, { code: 'A', min_score: 80, criteria: '' },
    { code: 'B', min_score: 60, criteria: '' }, { code: 'C', min_score: 30, criteria: '' },
    { code: 'D', min_score: 0, criteria: '' },
  ]
  const saveRuleMutation = useMutation({
    mutationFn: async () => {
      if (!editor || !selectedVersionId) throw new Error('请先选择评分规则版本')
      const base = `/ratings/versions/${selectedVersionId}`
      if (editor.kind === 'function') {
        const payload = { scenario_code: editForm.scenario_code || scenarioFilter || 'ai_learning',
          name: String(editForm.name || '').trim(), description: String(editForm.description || '').trim(),
          sort_order: Number(editForm.sort_order || 0) }
        return editor.mode === 'create'
          ? api.post(`${base}/functions`, payload).then(r => r.data)
          : api.patch(`${base}/functions/${editor.id}`, payload).then(r => r.data)
      }
      if (editor.kind === 'indicator') {
        const payload = { level_code: String(editForm.level_code || '').trim(), name: String(editForm.name || '').trim(),
          description: String(editForm.description || '').trim(), sort_order: Number(editForm.sort_order || 0) }
        return editor.mode === 'create'
          ? api.post(`${base}/functions/${functionFilter}/indicators`, payload).then(r => r.data)
          : api.patch(`${base}/indicators/${editor.id}`, payload).then(r => r.data)
      }
      const payload = { name: String(editForm.name || '').trim(), description: String(editForm.description || '').trim(),
        weight_percent: Number(editForm.weight_percent), score_min: Number(editForm.score_min ?? 0),
        score_max: Number(editForm.score_max ?? 100), sort_order: Number(editForm.sort_order || 0),
        grades: (editForm.grades || gradeDefaults()).map((g: any, index: number) => ({
          code: g.code, min_score: Number(g.min_score), criteria: String(g.criteria || '').trim(), sort_order: index,
        })) }
      return editor.mode === 'create'
        ? api.post(`${base}/indicators/${selectedIndicatorId}/dimensions`, payload).then(r => r.data)
        : api.put(`${base}/dimensions/${editor.id}`, payload).then(r => r.data)
    },
    onSuccess: (data: any) => {
      const kind = editor?.kind, mode = editor?.mode
      closeEditor(); refreshWorkbench()
      if (kind === 'function' && mode === 'create' && data?.id) setFunctionFilter(data.id)
      if (kind === 'indicator' && mode === 'create' && data?.id) setSelectedIndicatorId(data.id)
      setMessage('评分规则已保存到当前草稿。')
    },
    onError: (error: any) => setMessage(error?.response?.data?.detail || error?.message || '保存失败'),
  })
  const deleteRuleMutation = useMutation({
    mutationFn: (target: { kind: 'function' | 'indicator' | 'dimension'; id: string }) => {
      const segment = target.kind === 'function' ? 'functions' : target.kind === 'indicator' ? 'indicators' : 'dimensions'
      return api.delete(`/ratings/versions/${selectedVersionId}/${segment}/${target.id}`).then(r => r.data)
    },
    onSuccess: (_: any, target) => {
      if (target.kind === 'function') { setFunctionFilter(''); setSelectedIndicatorId('') }
      if (target.kind === 'indicator') setSelectedIndicatorId('')
      refreshWorkbench(); setMessage('所选规则已删除。')
    },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '删除失败'),
  })

  return (
    <div className="space-y-5">
      {isRuleSetDetail ? (
        <div className="space-y-3">
          <button type="button" onClick={() => navigate('/ratings' + location.search)} className="inline-flex items-center gap-2 text-xs font-medium text-slate-500 hover:text-blue-700"><span aria-hidden="true">←</span> 返回评分规则集</button>
          <div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0">
            <h1 className="truncate text-xl font-semibold text-slate-900">{ruleSetDetailQuery.data?.name || '评分规则集'}</h1>
            <p className="mt-1 text-sm text-slate-500">{ruleSetDetailQuery.data?.description || '维护当前规则集的场景、功能、指标和评分标准。'}</p>
          </div>{ruleSetDetailQuery.data?.status === 'inactive' && <span className="rounded-md bg-slate-100 px-2.5 py-1.5 text-xs text-slate-600">已停用</span>}</div>
          {ruleSetDetailQuery.isLoading && <div className="text-xs text-slate-400">正在加载规则集…</div>}
          {ruleSetDetailQuery.isError && <div className="rounded-lg border border-rose-200 bg-white p-3 text-sm text-rose-600">无法读取该规则集，请确认它存在且当前账户有访问权限。</div>}
        </div>
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-3"><div>
          <h1 className="text-xl font-semibold text-slate-900">评分规则中心</h1>
          <p className="mt-1 text-sm text-slate-500">集中管理 AI 学习、办公、生活、影像和社交场景的评分规则集。</p>
        </div><button type="button" onClick={() => { setNewRuleSetName(''); setNewRuleSetDescription(''); setShowCreateDialog(true) }} className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700">+ 新建规则集</button></div>
      )}

      {!isRuleSetDetail && (
      <details className="rounded-xl border border-slate-200 bg-white shadow-sm"><summary className="cursor-pointer list-none px-4 py-3 text-sm font-semibold text-slate-700">Excel 批量导入与模板 <span className="ml-2 text-xs font-normal text-slate-400">按需展开</span></summary><div className="border-t border-slate-100 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><h2 className="text-base font-semibold text-slate-800">导入 Excel 评分标准</h2>
            <p className="mt-1 text-xs text-slate-500">支持合并单元格、智能等级、维度权重及 S/A/B/C/D 分档规则。</p></div>
          <button type="button" onClick={async () => {
            try {
              const response = await api.get('/ratings/excel/template', { responseType: 'blob' })
              const url = window.URL.createObjectURL(response.data); const link = document.createElement('a')
              link.href = url; link.download = 'ai_rating_rule_template.xlsx'; document.body.appendChild(link)
              link.click(); link.remove(); window.URL.revokeObjectURL(url)
            } catch { setMessage('评分规则模板下载失败，请稍后重试') }
          }} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50">下载 Excel 模板</button>
        </div>
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <label className="block"><span className="mb-1.5 block text-xs font-medium text-slate-600">评分规则集名称</span>
            <input value={ruleName} onChange={e => setRuleName(e.target.value)} maxLength={160} placeholder="例如：日程管理 AI 质量评分标准"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100" /></label>
          <label className="block"><span className="mb-1.5 block text-xs font-medium text-slate-600">说明（可选）</span>
            <input value={description} onChange={e => setDescription(e.target.value)} placeholder="评分标准适用范围或版本说明"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100" /></label>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
            <span>选择 Excel 文件</span><input type="file" accept=".xlsx,.xlsm" className="sr-only" onChange={e => {
              const selected = e.target.files?.[0] || null; setFile(selected); setPreview(null); setMessage('')
              if (selected) previewMutation.mutate(selected)
            }} /></label>
          <span className="min-w-0 truncate text-xs text-slate-500">{file?.name || '尚未选择文件'}</span>
          {previewMutation.isPending && <span className="text-xs text-blue-600">正在解析并校验…</span>}
          {file && <button type="button" onClick={() => { setFile(null); setPreview(null); setMessage('') }} className="text-xs text-slate-500 hover:text-slate-800">清除</button>}
        </div>
        {preview && <>
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
            {totals.map(([label, value]) => <div key={label} className="rounded-lg bg-slate-50 px-3 py-2">
              <div className="text-[11px] text-slate-500">{label}</div><div className="mt-1 truncate text-sm font-semibold text-slate-800">{value}</div></div>)}
          </div>
          <p className="mt-3 text-xs text-slate-500">识别 {preview.source_rows} 条评分维度记录；每个场景工作表独立归类，最终合并为同一规则版本。</p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">{preview.scenario_summary.map(scene => <div key={scene.scenario_code} className="rounded-lg border border-slate-200 px-3 py-2">
            <div className="text-xs font-semibold text-slate-700">{scene.scenario_name}</div>
            <div className="mt-1 text-[11px] text-slate-500">{scene.function_count} 个功能 · {scene.indicator_count} 个指标 · {scene.dimension_count} 个维度</div>
          </div>)}</div>
          {preview.weight_errors.length > 0 && <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
            <div className="text-sm font-semibold text-amber-800">权重校验未通过</div>
            <ul className="mt-1 list-disc pl-5 text-xs text-amber-800">{preview.weight_errors.map(error => <li key={error}>{error}</li>)}</ul></div>}
          <div className="mt-4 overflow-hidden rounded-lg border border-slate-200">
            <div className="bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">指标预览 · {previewRows.length} 条</div>
            <div className="max-h-72 overflow-auto divide-y divide-slate-100">
              {previewRows.slice(0, 100).map((item, index) => <div key={index} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                <div className="min-w-0"><span className="text-slate-500">{item.scenario_name} / {item.function_name} / {item.level_code}</span><span className="ml-2 font-medium text-slate-800">{item.name}</span></div>
                <span className={item.weight_total === 100 ? 'text-emerald-700' : 'text-amber-700'}>{item.dimension_count} 个维度 · 权重 {item.weight_total}%</span>
              </div>)}
              {preview.indicator_count > previewRows.length && <div className="px-3 py-2 text-xs text-slate-500">当前仅返回前 {preview.preview_limit} 条预览记录以控制响应体积；完整规则将在导入后通过分页工作台检索。</div>}
            </div>
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
            <p className="text-xs text-slate-500">导入后生成第 1 版草稿，不会自动发布或绑定用例。</p>
            <button type="button" disabled={!preview.can_import || !ruleName.trim() || importMutation.isPending}
              onClick={() => importMutation.mutate()} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300">
              {importMutation.isPending ? '正在导入…' : '确认导入为草稿'}</button>
          </div>
        </>}
      </div></details>
      )}

      {message && <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700">{message}</div>}

      {!isRuleSetDetail && (
      <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="border-b border-slate-100 px-5 py-4">
          <h2 className="text-base font-semibold text-slate-800">规则集列表</h2>
          <p className="mt-1 text-xs text-slate-500">选择规则集进入独立工作台，管理其场景规则与版本。</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input value={ruleSetSearch} onChange={e => setRuleSetSearch(e.target.value)} placeholder="搜索规则集名称或说明"
              className="min-w-[220px] flex-1 rounded-lg border border-slate-300 px-3 py-2 text-xs outline-none focus:border-blue-500" />
            <select value={ruleSetStatus} onChange={e => { setRuleSetStatus(e.target.value); setRuleSetPage(1) }}
              className="rounded-lg border border-slate-300 px-2.5 py-2 text-xs text-slate-700">
              <option value="">全部状态</option><option value="active">启用中</option><option value="inactive">已停用</option>
            </select>
            <select value={ruleSetSort} onChange={e => { setRuleSetSort(e.target.value); setRuleSetPage(1) }}
              className="rounded-lg border border-slate-300 px-2.5 py-2 text-xs text-slate-700">
              <option value="updated_at">按更新时间</option><option value="name">按名称</option>
            </select>
            <button type="button" onClick={() => setRuleSetSortOrder(v => v === 'desc' ? 'asc' : 'desc')}
              className="rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-700">{ruleSetSortOrder === 'desc' ? '降序' : '升序'}</button>
          </div>
        </div>
        {rulesQuery.isLoading ? <div className="p-5 text-sm text-slate-400">正在加载评分规则…</div>
          : rulesQuery.isError ? <div className="p-5 text-sm text-rose-600">评分规则加载失败</div>
          : !rulesQuery.data?.items.length ? <div className="p-8 text-center text-sm text-slate-400">尚无评分规则集，可新建规则集或通过 Excel 导入评分标准。</div>
          : <div className="divide-y divide-slate-100">{rulesQuery.data.items.map(rule => <div key={rule.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
            <div className="min-w-0 flex-1"><button type="button" onClick={() => navigate(`/ratings/${rule.id}`)} className="block max-w-full truncate text-left text-sm font-semibold text-slate-800 hover:text-blue-700">{rule.name}</button>
              <div className="mt-1 text-xs text-slate-500">{rule.description || '暂无说明'} · {rule.status === 'inactive' ? '已停用' : '正常使用'}{rule.updated_at ? ' · 更新于 ' + new Date(rule.updated_at).toLocaleDateString() : ''}</div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {rule.latest_version && <button type="button" onClick={() => navigate(`/ratings/${rule.id}`)}
                  className={`rounded-md px-2 py-1 text-[11px] ${rule.latest_version.status === 'published' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>
                  v{rule.latest_version.version} · {statusLabel[rule.latest_version.status] || rule.latest_version.status}
                </button>}
                {rule.status === 'active' && ['published','withdrawn'].includes(rule.latest_version?.status || '') && <button type="button" onClick={() => createVersionMutation.mutate(rule.id)}
                  disabled={createVersionMutation.isPending} className="rounded-md border border-slate-200 px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50">+ 新建草稿版本</button>}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" onClick={() => navigate(`/ratings/${rule.id}`)} className="text-[11px] font-semibold text-blue-700 hover:underline">打开工作台</button>
              {rule.status === 'active' && <button type="button" onClick={() => { const name = window.prompt('评分规则集名称', rule.name); if (name === null) return; const desc = window.prompt('评分规则集说明', rule.description || ''); if (desc !== null) updateRuleMutation.mutate({ id: rule.id, name, description: desc }) }} className="text-[11px] text-blue-700 hover:underline">编辑信息</button>}
              {rule.status === 'inactive'
                ? <button type="button" onClick={() => enableMutation.mutate(rule.id)} className="text-[11px] text-blue-700 hover:underline">重新启用</button>
                : <button type="button" onClick={() => { if (window.confirm('停用后不能创建新的AI评分任务，已有任务和历史记录不受影响。确认停用？')) disableMutation.mutate(rule.id) }} className="text-[11px] text-amber-700 hover:underline">停用</button>}
              <button type="button" onClick={() => { if (window.confirm('只有未被用例关联且没有评分记录的规则集才能删除。确认尝试删除？')) deleteMutation.mutate(rule.id) }} className="text-[11px] text-rose-700 hover:underline">删除</button>
            </div>
          </div>)}</div>}
        {rulesQuery.data && <div className="flex items-center justify-between border-t border-slate-100 px-5 py-2 text-[11px] text-slate-500">
          <span>共 {rulesQuery.data.total} 个规则集</span><div className="flex items-center gap-2">
            <button type="button" disabled={ruleSetPage <= 1} onClick={() => setRuleSetPage(p => p - 1)} className="rounded border border-slate-200 px-2 py-1 disabled:opacity-40">上一页</button>
            <span>{ruleSetPage} / {totalRuleSetPages}</span>
            <button type="button" disabled={ruleSetPage >= totalRuleSetPages} onClick={() => setRuleSetPage(p => p + 1)} className="rounded border border-slate-200 px-2 py-1 disabled:opacity-40">下一页</button>
          </div></div>}
      </section>
      )}

      {isRuleSetDetail && selectedVersionId && <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div><h2 className="text-base font-semibold text-slate-800">评分规则工作台</h2>
            <p className="mt-1 text-xs text-slate-500">指标列表负责定位，详情区按需加载评分维度和五级评分标准。</p></div>
          <div className="flex flex-wrap items-center gap-2">
            {selectedRuleSetId && <select value={selectedVersionId} onChange={e => { setSelectedVersionId(e.target.value); setSelectedIndicatorId(''); setCompareMode(false) }}
              className="max-w-[220px] rounded-md border border-slate-300 px-2 py-1.5 text-xs text-slate-700" aria-label="选择规则版本">
              {(versionsQuery.data?.items || []).map(v => <option key={v.id} value={v.id}>v{v.version} · {statusLabel[v.status] || v.status}</option>)}
            </select>}
            <button type="button" disabled={!selectedVersionId} onClick={async () => {
              try {
                const response = await api.get('/ratings/versions/' + selectedVersionId + '/export', { responseType: 'blob' })
                const url = window.URL.createObjectURL(response.data)
                const link = document.createElement('a'); link.href = url
                const version = versionsQuery.data?.items.find(v => v.id === selectedVersionId) || versionQuery.data
                const ruleSetName = ruleSetDetailQuery.data?.name || 'AI评分规则'
                link.download = ruleSetName.replace(/[\\/:*?"<>|]/g, '_') + '_v' + (version?.version || 'unknown') + '_' + (version?.status || 'version') + '.xlsx'
                document.body.appendChild(link); link.click(); link.remove()
                window.setTimeout(() => window.URL.revokeObjectURL(url), 1000)
              } catch (error: any) { setMessage(error?.response?.data?.detail || '评分规则导出失败，请稍后重试') }
            }} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40">导出当前版本</button>
            <span className={`rounded-md px-2 py-1 text-xs ${versionQuery.data?.status === 'published' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>{versionQuery.data?.status ? (statusLabel[versionQuery.data.status] || versionQuery.data.status) : '加载版本…'}</span>
            {ruleSetDetailQuery.data?.status === 'active' && ['published','withdrawn'].includes(versionQuery.data?.status || '') && versionsQuery.data?.items[0]?.id === selectedVersionId && <button type="button" disabled={withdrawMutation.isPending}
              onClick={() => { const isLegacyWithdrawn = versionQuery.data?.status === 'withdrawn'; if (window.confirm(isLegacyWithdrawn ? '该版本是旧版撤回状态。恢复后将变成草稿，可以继续编辑；如果已有测试用例关联或评分记录，则需要新建版本。确认恢复？' : '撤回后该版本将恢复为草稿，可以继续编辑；如果已被测试用例关联或已有评分记录，则不能直接撤回修改。确认撤回？')) withdrawMutation.mutate(selectedVersionId) }}
              className="rounded-lg border border-amber-300 px-3 py-2 text-xs font-semibold text-amber-700 hover:bg-amber-50 disabled:opacity-50">{withdrawMutation.isPending ? '处理中…' : versionQuery.data?.status === 'withdrawn' ? '恢复为草稿' : '撤回发布'}</button>}
            {ruleSetDetailQuery.data?.status === 'active' && versionQuery.data?.status === 'draft' && <button type="button" disabled={publishMutation.isPending}
              onClick={() => { if (window.confirm('发布后该版本将不可直接修改。确认发布？')) publishMutation.mutate() }}
              className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">{publishMutation.isPending ? '发布中…' : '校验并发布'}</button>}
          </div>
        </div>
        {versionQuery.isLoading ? <div className="p-5 text-sm text-slate-400">正在读取版本信息…</div>
          : versionQuery.isError ? <div className="p-5 text-sm text-rose-600">无法读取评分规则版本</div>
          : versionQuery.data && <div className="p-5">
            <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>版本 v{versionQuery.data.version}</span><span>·</span><span>{versionQuery.data.source_filename || '手工配置'}</span>
            </div>
            <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                ['功能', indicatorsQuery.data?.summary.function_count],
                ['智能等级', indicatorsQuery.data?.summary.level_count],
                ['评分指标', indicatorsQuery.data?.summary.indicator_count],
                ['评分维度', indicatorsQuery.data?.summary.dimension_count],
              ].map(([label, value]) => <div key={label} className="rounded-lg bg-slate-50 px-3 py-2">
                <div className="text-[11px] text-slate-500">{label}</div><div className="mt-1 text-lg font-semibold tabular-nums text-slate-800">{value ?? '—'}</div>
              </div>)}
            </div>
            <div className="grid gap-0 lg:grid-cols-[230px_minmax(280px,0.9fr)_minmax(360px,1.35fr)] lg:divide-x lg:divide-slate-100">
              <div className="min-w-0 border-b border-slate-100 p-3 lg:border-b-0">
                <div className="mb-2 flex items-center justify-between"><span className="text-xs font-semibold text-slate-700">场景与功能</span>
                  {isDraft && <button type="button" onClick={() => openEditor('function','create',{scenario_code: scenarioFilter || 'ai_learning',name:'',description:'',sort_order:0})} className="text-[11px] font-medium text-blue-700">+ 新增</button>}</div>
                <div className="mb-3 flex flex-wrap gap-1">
                  {[
                    ['ai_learning','AI学习'],['ai_office','AI办公'],['ai_life','AI生活'],['ai_imaging','AI影像'],['ai_social','AI社交']
                  ].map(([code,label]) => <button key={code} type="button" onClick={() => { setScenarioFilter(code); setFunctionFilter(''); setSelectedIndicatorId(''); setFunctionPage(1) }}
                    className={`rounded-md px-2 py-1.5 text-[11px] ${scenarioFilter === code ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{label}</button>)}
                </div>
                <input value={functionSearch} onChange={e => { setFunctionSearch(e.target.value); setFunctionFilter(''); setSelectedIndicatorId('') }}
                  placeholder="搜索功能" className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-xs outline-none focus:border-blue-500"/>
                <div className="mt-2 max-h-[520px] overflow-auto">
                  {functionsQuery.isLoading ? <p className="p-3 text-xs text-slate-400">正在加载功能…</p> :
                    functionsQuery.data?.items.map(item => <button key={item.id} type="button" onClick={() => { setFunctionFilter(item.id); setSelectedIndicatorId(''); setPage(1) }}
                      className={`mb-1 w-full rounded-md px-2.5 py-2 text-left ${functionFilter === item.id ? 'bg-blue-50 ring-1 ring-blue-200' : 'hover:bg-slate-50'}`}>
                      <span className="block truncate text-xs font-medium text-slate-800">{item.name}</span>
                      {item.description && <span className="mt-0.5 block truncate text-[10px] text-slate-400">{item.description}</span>}
                    </button>)}
                  {!functionsQuery.isLoading && !functionsQuery.data?.items.length && <p className="p-3 text-xs text-slate-400">没有匹配的功能</p>}
                </div>
                {isDraft && selectedFunction && <div className="mt-2 flex justify-end gap-3 text-[11px]">
                  <button type="button" className="text-blue-700" onClick={() => openEditor('function','edit',selectedFunction,selectedFunction.id)}>编辑功能</button>
                  <button type="button" className="text-rose-600" onClick={() => { if (window.confirm(`删除功能「${selectedFunction.name}」及其全部指标和维度？`)) deleteRuleMutation.mutate({kind:'function',id:selectedFunction.id}) }}>删除功能</button>
                </div>}
                <div className="mt-2 flex items-center justify-between border-t border-slate-100 pt-2 text-[10px] text-slate-500">
                  <span>{functionsQuery.data?.total ?? 0} 个功能</span>
                  <div className="flex items-center gap-1">
                    <button type="button" disabled={functionPage <= 1} onClick={() => setFunctionPage(p => Math.max(1,p-1))} className="rounded border px-2 py-1 disabled:opacity-40">‹</button>
                    <span>{functionPage}/{Math.max(1,Math.ceil((functionsQuery.data?.total || 0)/20))}</span>
                    <button type="button" disabled={functionPage >= Math.ceil((functionsQuery.data?.total || 0)/20)} onClick={() => setFunctionPage(p => p+1)} className="rounded border px-2 py-1 disabled:opacity-40">›</button>
                  </div>
                </div>
              </div>
              <div className="min-w-0 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-700">{selectedFunction?.name || '评分指标'}</span>
                  {isDraft && functionFilter && <button type="button" onClick={() => openEditor('indicator','create',{level_code:'L2',name:'',description:'',sort_order:0})} className="text-[11px] font-medium text-blue-700">+ 新增指标</button>}
                </div>
                <div className="mb-3 flex flex-wrap gap-2">
                  <input value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索指标名称"
                    className="min-w-[150px] flex-1 rounded-lg border border-slate-300 px-3 py-2 text-xs outline-none focus:border-blue-500" />
                  <input value={levelFilter} onChange={e => setLevelFilter(e.target.value)} placeholder="等级 L2"
                    className="w-24 rounded-lg border border-slate-300 px-2 py-2 text-xs outline-none focus:border-blue-500" />
                </div>
                <div className="overflow-hidden rounded-lg border border-slate-200">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 bg-slate-50 px-3 py-2 text-[11px] font-semibold text-slate-500">
                    <span>评分指标 / 归属</span><span>维度 / 权重</span></div>
                  {indicatorsQuery.isLoading ? <div className="p-5 text-xs text-slate-400">正在加载指标…</div>
                    : indicatorsQuery.isError ? <div className="p-5 text-xs text-rose-600">指标列表加载失败</div>
                    : !indicatorsQuery.data?.items.length ? <div className="p-8 text-center text-xs text-slate-400">没有符合条件的评分指标</div>
                    : <div className="max-h-[620px] divide-y divide-slate-100 overflow-auto">{indicatorsQuery.data.items.map(item => <div key={item.id} className={selectedIndicatorId === item.id ? 'bg-blue-50/70' : 'bg-white hover:bg-slate-50'}>
                      <button type="button" onClick={() => { setSelectedIndicatorId(item.id); setCompareMode(false) }}
                        className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-3 py-3 text-left">
                        <span className="min-w-0"><span className="block truncate text-sm font-medium text-slate-800">{item.name}</span>
                          <span className="mt-1 block truncate text-[11px] text-slate-500">{item.scenario_name} / {item.function_name} <span className="mx-1">/</span>{item.level_code}</span></span>
                        <span className="text-right"><span className="block text-xs tabular-nums text-slate-700">{item.dimension_count} 个维度</span>
                          <span className={`mt-1 block text-[11px] tabular-nums ${item.weight_valid ? 'text-emerald-700' : 'text-amber-700'}`}>权重 {item.weight_total}%</span></span>
                      </button>
                      {isDraft && selectedIndicatorId === item.id && <div className="flex justify-end gap-3 px-3 pb-2 text-[11px]">
                        <button type="button" className="text-blue-700" onClick={() => openEditor('indicator','edit',item,item.id)}>编辑指标</button>
                        <button type="button" className="text-rose-600" onClick={() => { if (window.confirm(`删除评分指标「${item.name}」及其全部维度？`)) deleteRuleMutation.mutate({kind:'indicator',id:item.id}) }}>删除指标</button>
                      </div>}
                    </div>)}</div>}
                  <div className="flex items-center justify-between border-t border-slate-100 px-3 py-2 text-[11px] text-slate-500">
                    <span>共 {indicatorsQuery.data?.total ?? 0} 条 · 每页 {PAGE_SIZE} 条</span>
                    <div className="flex items-center gap-2">
                      <button type="button" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))} className="rounded border border-slate-200 px-2 py-1 disabled:opacity-40">上一页</button>
                      <span>{page} / {Math.max(1, Math.ceil((indicatorsQuery.data?.total || 0) / PAGE_SIZE))}</span>
                      <button type="button" disabled={page >= Math.ceil((indicatorsQuery.data?.total || 0) / PAGE_SIZE)} onClick={() => setPage(p => p + 1)} className="rounded border border-slate-200 px-2 py-1 disabled:opacity-40">下一页</button>
                    </div>
                  </div>
                </div>
              </div>
              <div className="min-w-0 border-t border-slate-100 p-3 lg:border-t-0">
                {detailQuery.isLoading ? <div className="p-5 text-xs text-slate-400">正在加载指标详情…</div>
                  : detailQuery.isError ? <div className="p-5 text-xs text-rose-600">指标详情加载失败</div>
                  : detailQuery.data && <div className="p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div><h3 className="text-base font-semibold text-slate-900">{detailQuery.data.name}</h3>
                        <p className="mt-1 text-xs text-slate-500">{detailQuery.data.scenario_name} / {detailQuery.data.function_name} / {detailQuery.data.level_code} · {detailQuery.data.dimensions.length} 个评分维度</p></div>
                      <button type="button" onClick={() => setCompareMode(value => !value)} className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50">{compareMode ? '返回规则详情' : '跨等级对比'}</button>
                    </div>
                    {!compareMode ? <>
                      <div className="mt-3 flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2 text-xs">
                        <span className="text-slate-600">维度权重合计</span><span className={`font-semibold tabular-nums ${detailQuery.data.weight_total === 100 ? 'text-emerald-700' : 'text-amber-700'}`}>{detailQuery.data.weight_total}%</span></div>
                      <div className="mt-3 flex items-center justify-between"><span className="text-xs font-semibold text-slate-700">评分维度</span>
                        {isDraft && <button type="button" onClick={() => openEditor('dimension','create',{name:'',description:'',weight_percent:0,score_min:0,score_max:100,sort_order:detailQuery.data!.dimensions.length,grades:gradeDefaults()})} className="text-[11px] font-medium text-blue-700">+ 新增维度</button>}
                      </div>
                      <div className="mt-2 space-y-3">{detailQuery.data.dimensions.map(dim => <div key={dim.id} className="rounded-lg border border-slate-200 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2"><div className="text-sm font-semibold text-slate-800">{dim.name}</div>
                          <div className="flex items-center gap-2"><span className="text-xs font-semibold tabular-nums text-blue-700">{dim.weight_percent}%</span>
                            {isDraft && <><button type="button" className="text-[11px] text-blue-700" onClick={() => openEditor('dimension','edit',dim,dim.id)}>编辑</button>
                              <button type="button" className="text-[11px] text-rose-600" onClick={() => { if (window.confirm(`删除维度「${dim.name}」？`)) deleteRuleMutation.mutate({kind:'dimension',id:dim.id}) }}>删除</button></>}</div></div>
                        <div className="mt-3 space-y-2">{[...dim.grades].sort((a, b) => ['S','A','B','C','D'].indexOf(a.code) - ['S','A','B','C','D'].indexOf(b.code)).map(grade => <div key={grade.code} className="grid grid-cols-[24px_minmax(0,1fr)] gap-2 text-xs">
                          <span className={`font-bold ${grade.code === 'S' ? 'text-emerald-700' : 'text-slate-700'}`}>{grade.code}</span>
                          <div><div className="font-medium text-slate-700">≥ {grade.min_score} 分</div><p className="mt-0.5 whitespace-pre-wrap leading-5 text-slate-600">{grade.criteria}</p></div>
                        </div>)}</div>
                      </div>)}</div>
                    </> : compareQuery.isLoading ? <div className="py-6 text-xs text-slate-400">正在比较不同智能等级…</div>
                      : compareQuery.isError ? <div className="py-6 text-xs text-rose-600">等级对比加载失败</div>
                      : <div className="mt-4 space-y-3">{compareQuery.data?.levels.map(level => <div key={level.id} className="rounded-lg border border-slate-200 p-3">
                        <div className="mb-2 flex items-center justify-between"><span className="text-sm font-semibold text-slate-800">{level.level_code}</span><span className="text-xs text-slate-500">{level.dimensions.length} 个维度 · 权重 {level.weight_total}%</span></div>
                        {level.dimensions.map(dim => <div key={dim.id} className="border-t border-slate-100 py-2">
                          <div className="flex items-center justify-between gap-2 text-xs"><span className="font-medium text-slate-700">{dim.name}</span><span className="tabular-nums text-slate-500">{dim.weight_percent}%</span></div>
                          <div className="mt-2 space-y-1.5">{[...dim.grades].sort((a, b) => ['S','A','B','C','D'].indexOf(a.code) - ['S','A','B','C','D'].indexOf(b.code)).map(grade => <div key={grade.code} className="grid grid-cols-[18px_minmax(0,1fr)] gap-2 text-[11px]">
                            <span className="font-semibold text-slate-600">{grade.code}</span><span className="leading-5 text-slate-500">≥ {grade.min_score} 分 · {grade.criteria}</span>
                          </div>)}</div>
                        </div>)}
                      </div>)}</div>}
                  </div>}
                {!selectedIndicatorId && <div className="p-8 text-center text-xs text-slate-400">从左侧选择一个评分指标，查看完整评分标准。</div>}
              </div>
            </div>
          </div>}
      </section>}

      {showCreateDialog && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 p-3" onMouseDown={e => { if (e.target === e.currentTarget) setShowCreateDialog(false) }}>
        <form onSubmit={e => { e.preventDefault(); createRuleSetMutation.mutate() }} className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
          <div className="flex items-center justify-between"><h3 className="text-base font-semibold text-slate-900">新建评分规则集</h3><button type="button" onClick={() => setShowCreateDialog(false)} className="text-xl text-slate-400">×</button></div>
          <label className="mt-4 block text-xs font-medium text-slate-600">规则集名称<input autoFocus required maxLength={160} value={newRuleSetName} onChange={e => setNewRuleSetName(e.target.value)} placeholder="例如：手机 AI 能力评分标准" className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500"/></label>
          <label className="mt-3 block text-xs font-medium text-slate-600">说明（可选）<textarea rows={3} value={newRuleSetDescription} onChange={e => setNewRuleSetDescription(e.target.value)} placeholder="描述规则集的适用范围" className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500"/></label>
          <p className="mt-3 text-[11px] text-slate-500">创建后进入空白草稿，可在工作台逐项添加场景、功能和评分指标。</p>
          <div className="mt-5 flex justify-end gap-2"><button type="button" onClick={() => setShowCreateDialog(false)} className="rounded-md border border-slate-300 px-3 py-2 text-xs">取消</button><button type="submit" disabled={!newRuleSetName.trim() || createRuleSetMutation.isPending} className="rounded-md bg-blue-600 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">{createRuleSetMutation.isPending ? '创建中…' : '创建并进入工作台'}</button></div>
        </form>
      </div>}
      {editor && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 p-3" onMouseDown={e => { if (e.target === e.currentTarget) closeEditor() }}>
        <form onSubmit={e => { e.preventDefault(); saveRuleMutation.mutate() }} className="max-h-[92vh] w-full max-w-2xl overflow-auto rounded-xl bg-white p-5 shadow-2xl">
          <div className="flex items-center justify-between gap-3"><h3 className="text-base font-semibold text-slate-900">{editor.mode === 'create' ? '新增' : '编辑'}{editor.kind === 'function' ? '功能' : editor.kind === 'indicator' ? '评分指标' : '评分维度'}</h3>
            <button type="button" className="text-xl text-slate-400" onClick={closeEditor}>×</button></div>
          {editor.kind === 'function' && <div className="mt-4 space-y-3">
            <label className="block text-xs text-slate-600">所属场景<select className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" value={editForm.scenario_code || 'ai_learning'} onChange={e => setEditForm((v:any)=>({...v,scenario_code:e.target.value}))}>
              {['ai_learning','ai_office','ai_life','ai_imaging','ai_social'].map((code,i)=><option key={code} value={code}>{['AI学习','AI办公','AI生活','AI影像','AI社交'][i]}</option>)}</select></label>
            <label className="block text-xs text-slate-600">功能名称<input required maxLength={160} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" value={editForm.name || ''} onChange={e=>setEditForm((v:any)=>({...v,name:e.target.value}))}/></label>
            <label className="block text-xs text-slate-600">功能说明<textarea rows={3} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" value={editForm.description || ''} onChange={e=>setEditForm((v:any)=>({...v,description:e.target.value}))}/></label>
          </div>}
          {editor.kind === 'indicator' && <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <label className="block text-xs text-slate-600">智能等级<input required maxLength={32} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" value={editForm.level_code || ''} onChange={e=>setEditForm((v:any)=>({...v,level_code:e.target.value}))}/></label>
            <label className="block text-xs text-slate-600">指标名称<input required maxLength={160} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" value={editForm.name || ''} onChange={e=>setEditForm((v:any)=>({...v,name:e.target.value}))}/></label>
            <label className="block text-xs text-slate-600 sm:col-span-2">指标说明<textarea rows={3} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" value={editForm.description || ''} onChange={e=>setEditForm((v:any)=>({...v,description:e.target.value}))}/></label>
          </div>}
          {editor.kind === 'dimension' && <div className="mt-4 space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-xs text-slate-600">维度名称<input required maxLength={160} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" value={editForm.name || ''} onChange={e=>setEditForm((v:any)=>({...v,name:e.target.value}))}/></label>
              <label className="block text-xs text-slate-600">权重（%）<input required type="number" min="0" max="100" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" value={editForm.weight_percent ?? 0} onChange={e=>setEditForm((v:any)=>({...v,weight_percent:e.target.value}))}/></label>
              <label className="block text-xs text-slate-600 sm:col-span-2">维度说明<textarea rows={2} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" value={editForm.description || ''} onChange={e=>setEditForm((v:any)=>({...v,description:e.target.value}))}/></label>
            </div>
            <div className="border-b border-slate-100 pb-2 text-xs font-semibold text-slate-700">S / A / B / C / D 评分标准</div>
            <div className="space-y-2">{['S','A','B','C','D'].map(code => {
              const grades = editForm.grades || gradeDefaults()
              const grade = grades.find((g:any)=>g.code===code) || {code,min_score:0,criteria:''}
              return <div key={code} className="grid grid-cols-[24px_88px_minmax(0,1fr)] items-start gap-2">
                <span className="pt-2 text-xs font-bold">{code}</span>
                <label className="text-[10px] text-slate-500">最低分<input type="number" min="0" max="100" className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-xs" value={grade.min_score} onChange={e=>setEditForm((v:any)=>({...v,grades:(v.grades||gradeDefaults()).map((g:any)=>g.code===code?{...g,min_score:Number(e.target.value)}:g)}))}/></label>
                <label className="text-[10px] text-slate-500">判定条件<textarea required rows={2} className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-xs" value={grade.criteria} onChange={e=>setEditForm((v:any)=>({...v,grades:(v.grades||gradeDefaults()).map((g:any)=>g.code===code?{...g,criteria:e.target.value}:g)}))}/></label>
              </div>
            })}</div>
            <p className="text-[11px] text-slate-500">同一指标下所有维度权重合计必须为 100% 才能发布。</p>
          </div>}
          <div className="mt-5 flex justify-end gap-2 border-t border-slate-100 pt-3">
            <button type="button" onClick={closeEditor} className="rounded-md border border-slate-300 px-3 py-2 text-xs">取消</button>
            <button type="submit" disabled={saveRuleMutation.isPending} className="rounded-md bg-blue-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{saveRuleMutation.isPending ? '保存中…' : '保存到草稿'}</button>
          </div>
        </form>
      </div>}
    </div>
  )
}
