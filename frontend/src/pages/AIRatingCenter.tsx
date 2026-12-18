import { useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import AIRatingEvaluation from './AIRatingEvaluation'
import { useToast } from '../components/ToastProvider'

type RatingContent = { id: string; source_type: string; source_filename: string; created_at: string; functions?: any[] }
type RatingRuleSet = { id: string; name: string; description: string; status: string; created_at?: string; updated_at?: string; content_id: string | null }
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
    grades: Array<{ code: string; min_score: number; max_score: number; criteria: string }>
  }>
}
type Preview = {
  filename: string; sheet_names: string[]
  scenario_summary: Array<{ scenario_code: string; scenario_name: string; source_rows: number; function_count: number; indicator_count: number; dimension_count: number }>
  source_rows: number; function_count: number; level_count: number; indicator_count: number; dimension_count: number
  weight_errors: string[]; can_import: boolean; preview_limit: number
  indicators_preview: Array<{ scenario_code: string; scenario_name: string; function_name: string; level_code: string; name: string; dimension_count: number; weight_total: number }>
}
const PAGE_SIZE = 20
const PAGE_SIZE_OPTIONS = [10, 20, 50]

function validateGradeBands(grades: any[]): string {
  if (!grades.length) return '至少需要配置一个评分等级'
  const names = grades.map(grade => String(grade.code || '').trim().toLocaleLowerCase())
  if (names.some(name => !name)) return '等级名称不能为空'
  if (new Set(names).size !== names.length) return '等级名称不能重复'
  const ordered = [...grades].sort((a, b) => Number(a.min_score) - Number(b.min_score))
  for (const grade of ordered) {
    const min = Number(grade.min_score), max = Number(grade.max_score)
    if (grade.min_score === '' || grade.max_score === '' ||
        !Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max > 100) {
      return '分数必须是 0-100 之间的整数'
    }
    if (min > max) return `等级「${grade.code}」的最低分不能大于最高分`
    if (!String(grade.criteria || '').trim()) return `等级「${grade.code}」的评分标准不能为空`
  }
  if (Number(ordered[0].min_score) !== 0) return '第一个等级的最低分必须为 0'
  if (Number(ordered[ordered.length - 1].max_score) !== 100) return '最后一个等级的最高分必须为 100'
  for (let index = 1; index < ordered.length; index++) {
    const previousMax = Number(ordered[index - 1].max_score)
    const currentMin = Number(ordered[index].min_score)
    if (currentMin <= previousMax) return `等级「${ordered[index - 1].code}」与「${ordered[index].code}」的分数区间重叠`
    if (currentMin !== previousMax + 1) return `等级「${ordered[index - 1].code}」与「${ordered[index].code}」之间存在分数空档`
  }
  return ''
}

export default function AIRatingCenter() {
  const queryClient = useQueryClient()
  const { notify } = useToast()
  const navigate = useNavigate()
  const location = useLocation()
  const evaluationId = location.pathname.match(/^\/ratings\/evaluations\/([^/]+)$/)?.[1] || ''
  const isEvaluationPage = location.pathname === '/ratings/evaluations' || !!evaluationId
  const ruleSetId = location.pathname.match(/^\/ratings\/([^/]+)$/)?.[1] || ''
  const isRuleSetDetail = !!ruleSetId && !isEvaluationPage
  const [file, setFile] = useState<File | null>(null)
  const [ruleName, setRuleName] = useState('')
  const [description, setDescription] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [message, setMessage] = useState('')
  const [selectedContentId, setSelectedContentId] = useState('')
  const [ruleSetPage, setRuleSetPage] = useState(1)
  const [ruleSetPageSize, setRuleSetPageSize] = useState(PAGE_SIZE)
  const [ruleSetSearch, setRuleSetSearch] = useState('')
  const [debouncedRuleSetSearch, setDebouncedRuleSetSearch] = useState('')
  const [ruleSetStatus, setRuleSetStatus] = useState('')
  const [ruleSetSort, setRuleSetSort] = useState('updated_at')
  const [ruleSetSortOrder, setRuleSetSortOrder] = useState('desc')
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [editingRuleSet, setEditingRuleSet] = useState<RatingRuleSet | null>(null)
  const [newRuleSetName, setNewRuleSetName] = useState('')
  const [newRuleSetDescription, setNewRuleSetDescription] = useState('')
  const [selectedIndicatorId, setSelectedIndicatorId] = useState('')
  const [query, setQuery] = useState('')
  const [scenarioFilter, setScenarioFilter] = useState('')
  const [functionFilter, setFunctionFilter] = useState('')
  const [functionSearch, setFunctionSearch] = useState('')
  const [debouncedFunctionSearch, setDebouncedFunctionSearch] = useState('')
  const [functionPage, setFunctionPage] = useState(1)
  const [functionPageSize, setFunctionPageSize] = useState(PAGE_SIZE)
  const [levelFilter, setLevelFilter] = useState('')
  const [page, setPage] = useState(1)
  const [indicatorPageSize, setIndicatorPageSize] = useState(PAGE_SIZE)
  const [compareMode, setCompareMode] = useState(false)
  const [editor, setEditor] = useState<{ kind: 'function' | 'indicator' | 'dimension'; mode: 'create' | 'edit'; id?: string } | null>(null)
  const [editForm, setEditForm] = useState<any>({})

  const rulesQuery = useQuery({
    queryKey: ['ai-rating-rule-sets', debouncedRuleSetSearch, ruleSetStatus, ruleSetSort, ruleSetSortOrder, ruleSetPage, ruleSetPageSize],
    queryFn: () => api.get<RuleSetPage>('/ratings/rule-sets', { params: {
      q: debouncedRuleSetSearch || undefined, status: ruleSetStatus || undefined,
      sort_by: ruleSetSort, sort_order: ruleSetSortOrder, page: ruleSetPage, page_size: ruleSetPageSize,
    } }).then(r => r.data),
    enabled: !isRuleSetDetail && !isEvaluationPage,
  })
  const ruleSetDetailQuery = useQuery({
    queryKey: ['ai-rating-rule-set', ruleSetId],
    queryFn: () => api.get<RatingRuleSet>(`/ratings/rule-sets/${ruleSetId}`).then(r => r.data),
    enabled: isRuleSetDetail && !isEvaluationPage,
  })
  const contentQuery = useQuery({
    queryKey: ['ai-rating-content', selectedContentId],
    queryFn: () => api.get<RatingContent>(`/ratings/content/${selectedContentId}`).then(r => r.data),
    enabled: !isEvaluationPage && !!selectedContentId,
  })
  const functionsQuery = useQuery({
    queryKey: ['ai-rating-functions', selectedContentId, scenarioFilter, debouncedFunctionSearch, functionPage, functionPageSize],
    queryFn: () => api.get<{ items: Array<{ id: string; name: string; scenario_name: string; description: string; sort_order: number }>; total: number }>(
      `/ratings/content/${selectedContentId}/functions`,
      { params: { q: debouncedFunctionSearch.trim() || undefined, scenario_code: scenarioFilter || undefined, page: functionPage, page_size: functionPageSize } }
    ).then(r => r.data),
    enabled: !isEvaluationPage && !!selectedContentId,
  })
  const indicatorsQuery = useQuery({
    queryKey: ['ai-rating-indicators', selectedContentId, query, scenarioFilter, functionFilter, levelFilter, page, indicatorPageSize],
    queryFn: () => api.get<IndicatorPage>(`/ratings/content/${selectedContentId}/indicators`, {
      params: { q: query.trim() || undefined, scenario_code: scenarioFilter || undefined,
        function_id: functionFilter || undefined, level_code: levelFilter || undefined, page, page_size: indicatorPageSize },
    }).then(r => r.data),
    enabled: !isEvaluationPage && !!selectedContentId,
    placeholderData: previous => previous,
  })
  const detailQuery = useQuery({
    queryKey: ['ai-rating-indicator', selectedContentId, selectedIndicatorId],
    queryFn: () => api.get<IndicatorDetail>(
      `/ratings/content/${selectedContentId}/indicators/${selectedIndicatorId}`
    ).then(r => r.data),
    enabled: !isEvaluationPage && !!selectedContentId && !!selectedIndicatorId,
  })
  const compareQuery = useQuery({
    queryKey: ['ai-rating-indicator-compare', selectedContentId, detailQuery.data?.function_id, detailQuery.data?.name],
    queryFn: () => api.get<{ levels: IndicatorDetail[] }>(`/ratings/content/${selectedContentId}/compare`, {
      params: { function_id: detailQuery.data!.function_id, indicator_name: detailQuery.data!.name },
    }).then(r => r.data),
    enabled: !isEvaluationPage && compareMode && !!detailQuery.data,
  })

  useEffect(() => {
    setSelectedContentId('')
    setSelectedIndicatorId('')
    setCompareMode(false)
  }, [ruleSetId])
  useEffect(() => {
    const contentId = ruleSetDetailQuery.data?.content_id
    if (!ruleSetId || ruleSetDetailQuery.data?.id !== ruleSetId) return
    setSelectedContentId(contentId || '')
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
  }, [selectedContentId])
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
      const contentId = data?.content_id
      if (id && contentId) {
        setSelectedContentId(contentId)
        navigate(`/ratings/${id}`)
      } else notify({ type: 'error', message: '规则集已创建，但未能读取规则内容信息，请从列表重新打开。' })
    },
    onError: (error: any) => notify({ type: 'error', message: error?.response?.data?.detail || '创建规则集失败' }),
  })
  const copyRuleSetMutation = useMutation({
    mutationFn: (input: { id: string; name: string }) =>
      api.post(`/ratings/rule-sets/${input.id}/copy`, { name: input.name }).then(r => r.data),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] })
      if (data?.rule_set?.id && data?.content_id) {
        setSelectedContentId(data.content_id)
        navigate(`/ratings/${data.rule_set.id}`)
      }
      notify({ type: 'success', message: '规则集已复制，副本与原规则集相互独立。' })
    },
    onError: (error: any) => notify({ type: 'error', message: error?.response?.data?.detail || '复制规则集失败' }),
  })
  const updateRuleMutation = useMutation({
    mutationFn: (input: { id: string; name: string; description: string }) =>
      api.patch(`/ratings/rule-sets/${input.id}`, { name: input.name, description: input.description }).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setEditingRuleSet(null); notify({ type: 'success', message: '规则集信息已更新。' }) },
    onError: (error: any) => notify({ type: 'error', message: error?.response?.data?.detail || '更新规则集失败' }),
  })
  const disableMutation = useMutation({
    mutationFn: (id: string) => api.patch(`/ratings/rule-sets/${id}/disable`).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); notify({ type: 'success', message: '规则集已停用，已有任务和历史评分记录不受影响。' }) },
    onError: (error: any) => { const detail = error?.response?.data?.detail; notify({ type: 'error', message: typeof detail === 'string' ? detail : detail?.message || '停用失败' }) },
  })
  const enableMutation = useMutation({
    mutationFn: (id: string) => api.patch(`/ratings/rule-sets/${id}/enable`).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); notify({ type: 'success', message: '规则集已重新启用，可以继续使用。' }) },
    onError: (error: any) => notify({ type: 'error', message: error?.response?.data?.detail || '启用失败' }),
  })
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.delete(`/ratings/rule-sets/${id}`).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setSelectedContentId(''); notify({ type: 'success', message: '规则集已删除。' }) },
    onError: (error: any) => {
      const detail = error?.response?.data?.detail
      notify({ type: 'error', message: typeof detail === 'string' ? detail : detail?.message || '规则集已被引用，不能删除。' })
    },
  })
  const previewMutation = useMutation({
    mutationFn: (selected: File) => {
      const form = new FormData(); form.append('file', selected)
      return api.post<Preview>('/ratings/excel/preview', form).then(r => r.data)
    },
    onMutate: () => notify({ type: 'info', message: '正在解析并校验 Excel 文件…' }),
    onSuccess: data => { setPreview(data); if (!ruleName.trim()) setRuleName(data.filename.replace(/\.(xlsx|xlsm)$/i, '')); notify({ type: 'success', message: 'Excel 文件解析完成，请核对预览内容。' }) },
    onError: (error: any) => { setPreview(null); setMessage(error?.response?.data?.detail || 'Excel 预览失败，请检查文件格式和内容') },
  })
  const importMutation = useMutation({
    onMutate: () => notify({ type: 'info', message: '正在导入评分规则集…' }),
    mutationFn: () => {
      if (!file) throw new Error('请先选择 Excel 文件')
      const form = new FormData(); form.append('file', file); form.append('name', ruleName.trim()); form.append('description', description.trim())
      return api.post('/ratings/excel/import', form).then(r => r.data)
    },
    onSuccess: (data: any) => {
      notify({ type: 'success', message: '评分规则已导入，可以直接编辑和使用。' })
      setFile(null); setPreview(null); setDescription(''); setMessage('')
      queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] })
      if (data?.rule_set?.id && data?.content_id) {
        setSelectedContentId(data.content_id)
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
  const totalRuleSetPages = Math.max(1, Math.ceil((rulesQuery.data?.total || 0) / ruleSetPageSize))
  const selectedFunction = functionsQuery.data?.items.find(item => item.id === functionFilter)
  const closeEditor = () => { setEditor(null); setEditForm({}) }
  const openEditor = (kind: 'function' | 'indicator' | 'dimension', mode: 'create' | 'edit', initial: any = {}, id?: string) => {
    setEditor({ kind, mode, id }); setEditForm(initial)
  }
  const refreshRuleConfiguration = () => {
    queryClient.invalidateQueries({ queryKey: ['ai-rating-functions', selectedContentId] })
    queryClient.invalidateQueries({ queryKey: ['ai-rating-indicators', selectedContentId] })
    queryClient.invalidateQueries({ queryKey: ['ai-rating-indicator', selectedContentId] })
    queryClient.invalidateQueries({ queryKey: ['ai-rating-indicator-compare', selectedContentId] })
  }
  const gradeDefaults = () => [
    { code: '一般', min_score: 0, max_score: 59, criteria: '' },
    { code: '良好', min_score: 60, max_score: 79, criteria: '' },
    { code: '优秀', min_score: 80, max_score: 100, criteria: '' },
  ]
  const addGrade = () => setEditForm((value: any) => {
    const grades = [...(value.grades || gradeDefaults())]
    const thresholds = grades.map((grade: any) => Number(grade.min_score)).sort((a, b) => a - b)
    let candidate = 50
    let largestGap = 0
    for (let index = 0; index < thresholds.length; index++) {
      const upper = index + 1 < thresholds.length ? thresholds[index + 1] : 101
      const gap = upper - thresholds[index]
      if (gap > largestGap && gap > 1) {
        largestGap = gap
        candidate = Math.floor((thresholds[index] + upper) / 2)
      }
    }
    grades.push({ code: '新等级', min_score: candidate, max_score: candidate, criteria: '' })
    return { ...value, grades }
  })
  const saveRuleMutation = useMutation({
    mutationFn: async () => {
      if (!editor || !selectedContentId) throw new Error('请先打开一个评分规则集')
      const base = `/ratings/content/${selectedContentId}`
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
          code: g.code, min_score: Number(g.min_score), max_score: Number(g.max_score),
          criteria: String(g.criteria || '').trim(), sort_order: index,
        })) }
      return editor.mode === 'create'
        ? api.post(`${base}/indicators/${selectedIndicatorId}/dimensions`, payload).then(r => r.data)
        : api.put(`${base}/dimensions/${editor.id}`, payload).then(r => r.data)
    },
    onSuccess: (data: any) => {
      const kind = editor?.kind, mode = editor?.mode
      closeEditor(); refreshRuleConfiguration()
      if (kind === 'function' && mode === 'create' && data?.id) setFunctionFilter(data.id)
      if (kind === 'indicator' && mode === 'create' && data?.id) setSelectedIndicatorId(data.id)
      notify({ type: 'success', message: '评分规则已保存。' })
    },
    onError: (error: any) => notify({ type: 'error', message: error?.response?.data?.detail || error?.message || '保存失败' }),
  })
  const deleteRuleMutation = useMutation({
    mutationFn: (target: { kind: 'function' | 'indicator' | 'dimension'; id: string }) => {
      const segment = target.kind === 'function' ? 'functions' : target.kind === 'indicator' ? 'indicators' : 'dimensions'
      return api.delete(`/ratings/content/${selectedContentId}/${segment}/${target.id}`).then(r => r.data)
    },
    onSuccess: (_: any, target) => {
      if (target.kind === 'function') { setFunctionFilter(''); setSelectedIndicatorId('') }
      if (target.kind === 'indicator') setSelectedIndicatorId('')
      refreshRuleConfiguration(); notify({ type: 'success', message: '所选规则已删除。' })
    },
    onError: (error: any) => notify({ type: 'error', message: error?.response?.data?.detail || '删除失败' }),
  })

  if (isEvaluationPage) return (
    <div className="space-y-5">
      <nav aria-label="AI评分中心页面" className="flex flex-wrap gap-1 border-b border-slate-200">
        <button type="button" onClick={() => navigate('/ratings')} aria-current="false"
          className="border-b-2 border-transparent px-4 py-2.5 text-sm text-slate-500 hover:text-slate-800">评分规则中心</button>
        <button type="button" aria-current="page"
          className="border-b-2 border-blue-600 px-4 py-2.5 text-sm font-semibold text-blue-700">AI评测</button>
      </nav>
      <AIRatingEvaluation evaluationId={evaluationId || undefined} />
    </div>
  )

  return (
    <div className="space-y-5">
      {!isRuleSetDetail && <nav aria-label="AI评分中心页面" className="flex flex-wrap gap-1 border-b border-slate-200">
        <button type="button" aria-current="page"
          className="border-b-2 border-blue-600 px-4 py-2.5 text-sm font-semibold text-blue-700">评分规则中心</button>
        <button type="button" onClick={() => navigate('/ratings/evaluations')} aria-current="false"
          className="border-b-2 border-transparent px-4 py-2.5 text-sm text-slate-500 hover:text-slate-800">AI评测</button>
      </nav>}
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
        {message && <div role="alert" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{message}</div>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><h2 className="text-base font-semibold text-slate-800">导入 Excel 评分标准</h2>
            <p className="mt-1 text-xs text-slate-500">支持合并单元格、智能等级、维度权重及自定义评分等级。</p></div>
          <button type="button" onClick={async () => {
            notify({ type: 'info', message: '正在下载 Excel 模板…' })
            try {
              const response = await api.get('/ratings/excel/template', { responseType: 'blob' })
              const url = window.URL.createObjectURL(response.data); const link = document.createElement('a')
              link.href = url; link.download = 'ai_rating_rule_template.xlsx'; document.body.appendChild(link)
              link.click(); link.remove(); window.URL.revokeObjectURL(url)
              notify({ type: 'success', message: 'Excel 模板已下载。' })
            } catch { notify({ type: 'error', message: '评分规则模板下载失败，请稍后重试' }) }
          }} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50">下载 Excel 模板</button>
        </div>
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <label className="block"><span className="mb-1.5 block text-xs font-medium text-slate-600">评分规则集名称</span>
            <input value={ruleName} onChange={e => setRuleName(e.target.value)} maxLength={160} placeholder="例如：日程管理 AI 质量评分标准"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100" /></label>
          <label className="block"><span className="mb-1.5 block text-xs font-medium text-slate-600">说明（可选）</span>
            <input value={description} onChange={e => setDescription(e.target.value)} placeholder="评分标准适用范围"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100" /></label>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
            <span>选择 Excel 文件</span><input type="file" accept=".xlsx,.xlsm" className="sr-only" onChange={e => {
              const selected = e.target.files?.[0] || null; setFile(selected); setPreview(null); setMessage('')
              if (selected) previewMutation.mutate(selected)
            }} /></label>
          <span className="min-w-0 truncate text-xs text-slate-500">{file?.name || '尚未选择文件'}</span>
          {file && <button type="button" onClick={() => { setFile(null); setPreview(null); setMessage('') }} className="text-xs text-slate-500 hover:text-slate-800">清除</button>}
        </div>
        {preview && <>
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
            {totals.map(([label, value]) => <div key={label} className="rounded-lg bg-slate-50 px-3 py-2">
              <div className="text-[11px] text-slate-500">{label}</div><div className="mt-1 truncate text-sm font-semibold text-slate-800">{value}</div></div>)}
          </div>
          <p className="mt-3 text-xs text-slate-500">识别 {preview.source_rows} 条评分维度记录；每个场景工作表独立归类，最终合并为同一规则集。</p>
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
              {preview.indicator_count > previewRows.length && <div className="px-3 py-2 text-xs text-slate-500">当前仅返回前 {preview.preview_limit} 条预览记录以控制响应体积；完整规则可在导入后通过分页列表查看。</div>}
            </div>
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
            <p className="text-xs text-slate-500">导入后直接生成一个可编辑的规则集。</p>
            <button type="button" disabled={!preview.can_import || !ruleName.trim() || importMutation.isPending}
              onClick={() => importMutation.mutate()} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300">
              {importMutation.isPending ? '正在导入…' : '确认导入规则集'}</button>
          </div>
        </>}
      </div></details>
      )}

      {!isRuleSetDetail && (
      <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="border-b border-slate-100 px-5 py-4">
          <h2 className="text-base font-semibold text-slate-800">规则集列表</h2>
          <p className="mt-1 text-xs text-slate-500">进入规则配置，维护场景、功能、指标和评分标准。</p>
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
          : <div className="divide-y divide-slate-100">{rulesQuery.data.items.map(rule => <div key={rule.id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => navigate(`/ratings/${rule.id}`)} className="max-w-full truncate text-left text-sm font-semibold text-slate-800 hover:text-blue-700">{rule.name}</button>
                <span className={rule.status === 'inactive' ? 'rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500' : 'rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700'}>{rule.status === 'inactive' ? '已停用' : '启用中'}</span>
              </div>
              <div className="mt-1.5 text-xs text-slate-500">{rule.description || '暂无说明'}{rule.updated_at ? <span className="ml-2 text-slate-400">· 更新于 {new Date(rule.updated_at).toLocaleDateString()}</span> : null}</div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" onClick={() => navigate(`/ratings/${rule.id}`)}
                className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700">配置规则</button>
              <button type="button" onClick={() => setEditingRuleSet(rule)}
                className="px-1 py-2 text-xs font-medium text-slate-600 hover:text-blue-700">编辑信息</button>
              <button type="button" onClick={() => {
                const name = window.prompt('复制后的规则集名称', rule.name + '（副本）')
                if (name?.trim()) copyRuleSetMutation.mutate({ id: rule.id, name: name.trim() })
              }} className="px-1 py-2 text-xs font-medium text-slate-600 hover:text-blue-700">复制</button>
              {rule.status === 'inactive'
                ? <button type="button" onClick={() => enableMutation.mutate(rule.id)} className="px-1 py-2 text-xs font-medium text-slate-600 hover:text-blue-700">重新启用</button>
                : <button type="button" onClick={() => { if (window.confirm('停用后不能创建新的AI评分任务，已有任务和历史记录不受影响。确认停用？')) disableMutation.mutate(rule.id) }} className="px-1 py-2 text-xs font-medium text-slate-600 hover:text-amber-700">停用</button>}
              <button type="button" onClick={() => { if (window.confirm('只有未被用例关联且没有评分记录的规则集才能删除。确认尝试删除？')) deleteMutation.mutate(rule.id) }}
                className="ml-1 border-l border-slate-200 pl-4 pr-1 py-2 text-xs font-medium text-rose-600 hover:text-rose-700">删除</button>
            </div>
          </div>)}</div>}
        {rulesQuery.data && <div className="flex items-center justify-between border-t border-slate-100 px-5 py-2 text-[11px] text-slate-500">
          <span>共 {rulesQuery.data.total} 个规则集</span><div className="flex items-center gap-2">
            <label className="flex items-center gap-1">每页<select value={ruleSetPageSize} onChange={e => { setRuleSetPageSize(Number(e.target.value)); setRuleSetPage(1) }} className="rounded border border-slate-200 bg-white px-1.5 py-1 text-[11px]">{PAGE_SIZE_OPTIONS.map(size => <option key={size} value={size}>{size}条</option>)}</select></label>
            <button type="button" disabled={ruleSetPage <= 1} onClick={() => setRuleSetPage(p => p - 1)} className="rounded border border-slate-200 px-2 py-1 disabled:opacity-40">上一页</button>
            <span>{ruleSetPage} / {totalRuleSetPages}</span>
            <button type="button" disabled={ruleSetPage >= totalRuleSetPages} onClick={() => setRuleSetPage(p => p + 1)} className="rounded border border-slate-200 px-2 py-1 disabled:opacity-40">下一页</button>
          </div></div>}
      </section>
      )}

      {isRuleSetDetail && selectedContentId && <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div><h2 className="text-base font-semibold text-slate-800">评分规则配置</h2>
            <p className="mt-1 text-xs text-slate-500">指标列表负责定位，详情区按需加载评分维度和自定义评分等级。</p></div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={!selectedContentId} onClick={async () => {
              try {
                const response = await api.get('/ratings/content/' + selectedContentId + '/export', { responseType: 'blob' })
                const url = window.URL.createObjectURL(response.data)
                const link = document.createElement('a'); link.href = url
                const ruleSetName = ruleSetDetailQuery.data?.name || 'AI评分规则'
                link.download = ruleSetName.replace(/[\\/:*?"<>|]/g, '_') + '.xlsx'
                document.body.appendChild(link); link.click(); link.remove()
                window.setTimeout(() => window.URL.revokeObjectURL(url), 1000)
              } catch (error: any) { notify({ type: 'error', message: error?.response?.data?.detail || '评分规则导出失败，请稍后重试' }) }
            }} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40">导出规则</button>
          </div>
        </div>
        {contentQuery.isLoading ? <div className="p-5 text-sm text-slate-400">正在读取规则信息…</div>
          : contentQuery.isError ? <div className="p-5 text-sm text-rose-600">无法读取评分规则</div>
          : contentQuery.data && <div className="p-5">
            <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>评分规则内容</span><span>·</span><span>{contentQuery.data.source_filename || '手工配置'}</span>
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
                  {<button type="button" onClick={() => openEditor('function','create',{scenario_code: scenarioFilter || 'ai_learning',name:'',description:'',sort_order:0})} className="text-[11px] font-medium text-blue-700">+ 新增</button>}</div>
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
                {selectedFunction && <div className="mt-2 flex justify-end gap-3 text-[11px]">
                  <button type="button" className="text-blue-700" onClick={() => openEditor('function','edit',selectedFunction,selectedFunction.id)}>编辑功能</button>
                  <button type="button" className="text-rose-600" onClick={() => { if (window.confirm(`删除功能「${selectedFunction.name}」及其全部指标和维度？`)) deleteRuleMutation.mutate({kind:'function',id:selectedFunction.id}) }}>删除功能</button>
                </div>}
                <div className="mt-2 flex items-center justify-between border-t border-slate-100 pt-2 text-[10px] text-slate-500">
                  <span>{functionsQuery.data?.total ?? 0} 个功能</span>
                  <div className="flex items-center gap-1">
                    <select aria-label="功能列表每页条数" value={functionPageSize} onChange={e => { setFunctionPageSize(Number(e.target.value)); setFunctionPage(1) }} className="rounded border border-slate-200 bg-white px-1 py-1 text-[10px]">{PAGE_SIZE_OPTIONS.map(size => <option key={size} value={size}>{size}条/页</option>)}</select>
                    <button type="button" disabled={functionPage <= 1} onClick={() => setFunctionPage(p => Math.max(1,p-1))} className="rounded border px-2 py-1 disabled:opacity-40">‹</button>
                    <span>{functionPage}/{Math.max(1,Math.ceil((functionsQuery.data?.total || 0)/functionPageSize))}</span>
                    <button type="button" disabled={functionPage >= Math.ceil((functionsQuery.data?.total || 0)/functionPageSize)} onClick={() => setFunctionPage(p => p+1)} className="rounded border px-2 py-1 disabled:opacity-40">›</button>
                  </div>
                </div>
              </div>
              <div className="min-w-0 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-700">{selectedFunction?.name || '评分指标'}</span>
                  {functionFilter && <button type="button" onClick={() => openEditor('indicator','create',{level_code:'L2',name:'',description:'',sort_order:0})} className="text-[11px] font-medium text-blue-700">+ 新增指标</button>}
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
                      {selectedIndicatorId === item.id && <div className="flex justify-end gap-3 px-3 pb-2 text-[11px]">
                        <button type="button" className="text-blue-700" onClick={() => openEditor('indicator','edit',item,item.id)}>编辑指标</button>
                        <button type="button" className="text-rose-600" onClick={() => { if (window.confirm(`删除评分指标「${item.name}」及其全部维度？`)) deleteRuleMutation.mutate({kind:'indicator',id:item.id}) }}>删除指标</button>
                      </div>}
                    </div>)}</div>}
                  <div className="flex items-center justify-between border-t border-slate-100 px-3 py-2 text-[11px] text-slate-500">
                    <span>共 {indicatorsQuery.data?.total ?? 0} 条</span>
                    <div className="flex items-center gap-2">
                      <select aria-label="评分指标列表每页条数" value={indicatorPageSize} onChange={e => { setIndicatorPageSize(Number(e.target.value)); setPage(1) }} className="rounded border border-slate-200 bg-white px-1.5 py-1 text-[11px]">{PAGE_SIZE_OPTIONS.map(size => <option key={size} value={size}>{size}条/页</option>)}</select>
                      <button type="button" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))} className="rounded border border-slate-200 px-2 py-1 disabled:opacity-40">上一页</button>
                      <span>{page} / {Math.max(1, Math.ceil((indicatorsQuery.data?.total || 0) / indicatorPageSize))}</span>
                      <button type="button" disabled={page >= Math.ceil((indicatorsQuery.data?.total || 0) / indicatorPageSize)} onClick={() => setPage(p => p + 1)} className="rounded border border-slate-200 px-2 py-1 disabled:opacity-40">下一页</button>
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
                        <button type="button" onClick={() => openEditor('dimension','create',{name:'',description:'',weight_percent:0,score_min:0,score_max:100,sort_order:detailQuery.data!.dimensions.length,grades:gradeDefaults()})} className="text-[11px] font-medium text-blue-700">+ 新增维度</button>
                      </div>
                      <div className="mt-2 space-y-3">{detailQuery.data.dimensions.map(dim => <div key={dim.id} className="rounded-lg border border-slate-200 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2"><div className="text-sm font-semibold text-slate-800">{dim.name}</div>
                          <div className="flex items-center gap-2"><span className="text-xs font-semibold tabular-nums text-blue-700">{dim.weight_percent}%</span>
                            <><button type="button" className="text-[11px] text-blue-700" onClick={() => openEditor('dimension','edit',dim,dim.id)}>编辑</button>
                              <button type="button" className="text-[11px] text-rose-600" onClick={() => { if (window.confirm(`删除维度「${dim.name}」？`)) deleteRuleMutation.mutate({kind:'dimension',id:dim.id}) }}>删除</button></></div></div>
                        <div className="mt-3 space-y-2">{[...dim.grades].sort((a, b) => a.min_score - b.min_score).map(grade => <div key={grade.code} className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 text-xs">
                          <span className="font-bold text-slate-700">{grade.code}</span>
                          <div><div className="font-medium text-slate-700">{grade.min_score}–{grade.max_score} 分</div><p className="mt-0.5 whitespace-pre-wrap leading-5 text-slate-600">{grade.criteria}</p></div>
                        </div>)}</div>
                      </div>)}</div>
                    </> : compareQuery.isLoading ? <div className="py-6 text-xs text-slate-400">正在比较不同智能等级…</div>
                      : compareQuery.isError ? <div className="py-6 text-xs text-rose-600">等级对比加载失败</div>
                      : <div className="mt-4 space-y-3">{compareQuery.data?.levels.map(level => <div key={level.id} className="rounded-lg border border-slate-200 p-3">
                        <div className="mb-2 flex items-center justify-between"><span className="text-sm font-semibold text-slate-800">{level.level_code}</span><span className="text-xs text-slate-500">{level.dimensions.length} 个维度 · 权重 {level.weight_total}%</span></div>
                        {level.dimensions.map(dim => <div key={dim.id} className="border-t border-slate-100 py-2">
                          <div className="flex items-center justify-between gap-2 text-xs"><span className="font-medium text-slate-700">{dim.name}</span><span className="tabular-nums text-slate-500">{dim.weight_percent}%</span></div>
                          <div className="mt-2 space-y-1.5">{[...dim.grades].sort((a, b) => a.min_score - b.min_score).map(grade => <div key={grade.code} className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 text-[11px]">
                            <span className="font-semibold text-slate-600">{grade.code}</span><span className="leading-5 text-slate-500">{grade.min_score}–{grade.max_score} 分 · {grade.criteria}</span>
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
          <p className="mt-3 text-[11px] text-slate-500">创建后进入规则配置页面，可逐项添加场景、功能和评分指标。</p>
          <div className="mt-5 flex justify-end gap-2"><button type="button" onClick={() => setShowCreateDialog(false)} className="rounded-md border border-slate-300 px-3 py-2 text-xs">取消</button><button type="submit" disabled={!newRuleSetName.trim() || createRuleSetMutation.isPending} className="rounded-md bg-blue-600 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">{createRuleSetMutation.isPending ? '创建中…' : '创建并配置规则'}</button></div>
        </form>
      </div>}
      {editingRuleSet && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 p-3" onMouseDown={e => { if (e.target === e.currentTarget) setEditingRuleSet(null) }}>
        <form onSubmit={e => { e.preventDefault(); updateRuleMutation.mutate({ id: editingRuleSet.id, name: editingRuleSet.name.trim(), description: editingRuleSet.description || '' }) }}
          className="w-full max-w-lg rounded-xl bg-white p-5 shadow-2xl">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-base font-semibold text-slate-900">编辑规则集信息</h3>
            <button type="button" onClick={() => setEditingRuleSet(null)} className="text-xl text-slate-400">×</button>
          </div>
          <p className="mt-1 text-xs text-slate-500">统一修改规则集名称和说明，不会修改其中的评分规则。</p>
          <label className="mt-4 block text-xs font-medium text-slate-600">规则集名称
            <input autoFocus required maxLength={160} value={editingRuleSet.name}
              onChange={e => setEditingRuleSet(v => v ? { ...v, name: e.target.value } : v)}
              className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500" />
          </label>
          <label className="mt-3 block text-xs font-medium text-slate-600">规则集说明
            <textarea rows={4} maxLength={2000} value={editingRuleSet.description || ''}
              onChange={e => setEditingRuleSet(v => v ? { ...v, description: e.target.value } : v)}
              placeholder="说明规则集的适用范围和用途"
              className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500" />
          </label>
          <div className="mt-5 flex justify-end gap-2 border-t border-slate-100 pt-3">
            <button type="button" onClick={() => setEditingRuleSet(null)} className="rounded-md border border-slate-300 px-3 py-2 text-xs">取消</button>
            <button type="submit" disabled={!editingRuleSet.name.trim() || updateRuleMutation.isPending}
              className="rounded-md bg-blue-600 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">
              {updateRuleMutation.isPending ? '保存中…' : '保存修改'}
            </button>
          </div>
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
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="text-xs font-semibold text-slate-700">自定义评分等级</span>
              <button type="button" onClick={addGrade} className="text-[11px] font-medium text-blue-700">+ 新增等级</button>
            </div>
            <div className="space-y-3">{(editForm.grades || gradeDefaults()).map((grade: any, originalIndex: number) => ({ ...grade, originalIndex })).sort((a: any, b: any) => Number(a.min_score) - Number(b.min_score)).map((grade: any, _index: number, grades: any[]) => <div key={grade.originalIndex} className="rounded-lg border border-slate-200 p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-slate-700">{grade.min_score}–{grade.max_score} 分</span>
                <button type="button" disabled={grades.length <= 1} onClick={() => setEditForm((v: any) => ({ ...v, grades: (v.grades || gradeDefaults()).filter((_: any, i: number) => i !== grade.originalIndex) }))} className="text-[11px] text-rose-600 disabled:opacity-40">删除等级</button>
              </div>
              <div className="grid gap-2 sm:grid-cols-[minmax(110px,0.7fr)_88px_88px_minmax(0,2fr)]">
                <label className="text-[10px] text-slate-500">等级名称<input required maxLength={64} value={grade.code} onChange={e => setEditForm((v: any) => ({ ...v, grades: (v.grades || gradeDefaults()).map((g: any, i: number) => i === grade.originalIndex ? { ...g, code: e.target.value } : g) }))} className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-xs"/></label>
                <label className="text-[10px] text-slate-500">最低分<input required type="number" min="0" max="100" step="1" value={grade.min_score} onChange={e => setEditForm((v: any) => ({ ...v, grades: (v.grades || gradeDefaults()).map((g: any, i: number) => i === grade.originalIndex ? { ...g, min_score: e.target.value === '' ? '' : Number(e.target.value) } : g) }))} className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-xs"/></label>
                <label className="text-[10px] text-slate-500">最高分<input required type="number" min="0" max="100" step="1" value={grade.max_score} onChange={e => setEditForm((v: any) => ({ ...v, grades: (v.grades || gradeDefaults()).map((g: any, i: number) => i === grade.originalIndex ? { ...g, max_score: e.target.value === '' ? '' : Number(e.target.value) } : g) }))} className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-xs"/></label>
                <label className="text-[10px] text-slate-500">评分标准<textarea required rows={2} value={grade.criteria} onChange={e => setEditForm((v: any) => ({ ...v, grades: (v.grades || gradeDefaults()).map((g: any, i: number) => i === grade.originalIndex ? { ...g, criteria: e.target.value } : g) }))} className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-xs"/></label>
              </div>
            </div>)}</div>
            {validateGradeBands(editForm.grades || gradeDefaults()) && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-[11px] text-rose-700">{validateGradeBands(editForm.grades || gradeDefaults())}</p>}
            <p className="text-[11px] text-slate-500">每档最低分和最高分均可编辑；所有等级必须连续覆盖 0-100，不允许重叠或空档。同一指标下所有维度权重合计必须为 100%。</p>
          </div>}
          <div className="mt-5 flex justify-end gap-2 border-t border-slate-100 pt-3">
            <button type="button" onClick={closeEditor} className="rounded-md border border-slate-300 px-3 py-2 text-xs">取消</button>
            <button type="submit" disabled={saveRuleMutation.isPending || (editor.kind === 'dimension' && !!validateGradeBands(editForm.grades || gradeDefaults()))} className="rounded-md bg-blue-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{saveRuleMutation.isPending ? '保存中…' : '保存规则'}</button>
          </div>
        </form>
      </div>}
    </div>
  )
}
