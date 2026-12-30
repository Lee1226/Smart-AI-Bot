import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'

type View = 'pending' | 'history'
type Page<T> = { items: T[]; total: number; page: number; page_size: number }
type Overview = { pending: number; running: number; completed: number; failed: number }
type PendingResult = { test_result_id: string; test_case_name: string; suite_name: string; execution_status: string; capture_count: number; actual_output_preview: string; can_evaluate: boolean; ineligible_reasons: string[]; eligibility_warnings: string[] }
type EvaluationMaterial = { id: string; type: 'image' | 'text'; label: string; step: number | null; content?: string; content_base64?: string; mime_type?: string }

type EvaluationRow = { id: string; test_result_id: string; test_case_name: string; suite_name: string; status: string; total_score: number | null; model_name: string; created_at: string | null; finished_at: string | null; error_message: string }
type Detail = {
  id: string; status: string; test_result_id: string; run_id: string; test_case_name: string
  total_score: number | null; evaluation_summary: string; error_message: string
  created_at: string | null; finished_at: string | null
  indicator_snapshot: any; model_snapshot: any; input_snapshot: any
  reference_answer_snapshot: any; actual_output_snapshot: any
  dimensions: any[]; evidence: any[]
}
const labels: Record<string, string> = { pending: '排队中', running: '评测中', completed: '已完成', partial: '部分完成', failed: '评测失败' }
const styles: Record<string, string> = {
  pending: 'bg-slate-100 text-slate-600', running: 'bg-blue-50 text-blue-700',
  completed: 'bg-emerald-50 text-emerald-700', partial: 'bg-amber-50 text-amber-700',
  failed: 'bg-rose-50 text-rose-700',
}
const timeText = (v?: string | null) => v ? new Date(v).toLocaleString() : '—'
const elapsedText = (createdAt: string | null | undefined, now: number) => {
  if (!createdAt) return '—'
  const seconds = Math.max(0, Math.floor((now - new Date(createdAt).getTime()) / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const remaining = seconds % 60
  return [hours, minutes, remaining].map(value => String(value).padStart(2, '0')).join(':')
}
const executionStatusText = (status: string) => {
  const statusLabels: Record<string, string> = {
    pass: '执行通过', success: '执行通过', fail: '执行未通过',
    failed: '执行未通过', error: '执行异常', skipped: '已跳过',
  }
  return statusLabels[status] || status || '—'
}
function StatusPill({ status }: { status: string }) {
  return <span className={'inline-flex rounded-full px-2.5 py-1 text-xs font-medium ' + (styles[status] || 'bg-slate-100 text-slate-600')}>{labels[status] || status || '未知'}</span>
}

export default function AIRatingEvaluation({ evaluationId }: { evaluationId?: string }) {
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()
  const [view, setView] = useState<View>(() => location.search.includes('view=history') ? 'history' : 'pending')
  const [search, setSearch] = useState('')
  const [pendingPage, setPendingPage] = useState(1)
  const [historyPage, setHistoryPage] = useState(1)
  const [materialResultId, setMaterialResultId] = useState('')
  const [selectedDelete, setSelectedDelete] = useState<EvaluationRow | null>(null)
  const [previewImageIndex, setPreviewImageIndex] = useState<number | null>(null)
  const [previewZoom, setPreviewZoom] = useState(100)
  const [clockNow, setClockNow] = useState(() => Date.now())
  useEffect(() => {
    setView(location.search.includes('view=history') ? 'history' : 'pending')
  }, [location.search])

  const overview = useQuery({
    queryKey: ['ai-evaluation-overview'],
    queryFn: () => api.get<Overview>('/ratings/evaluations/overview').then(r => r.data),
    enabled: !evaluationId,
    refetchInterval: evaluationId ? false : 10000,
  })
  const pending = useQuery({
    queryKey: ['ai-evaluation-pending', search, pendingPage],
    queryFn: () => api.get<Page<PendingResult>>('/ratings/evaluations/eligible-results', { params: { q: search, page: pendingPage, page_size: 20 } }).then(r => r.data),
    enabled: !evaluationId && view === 'pending',
  })
  const history = useQuery({
    queryKey: ['ai-evaluation-history', search, historyPage],
    queryFn: () => api.get<Page<EvaluationRow>>('/ratings/evaluations', { params: { q: search, page: historyPage, page_size: 20 } }).then(r => r.data),
    enabled: !evaluationId && view === 'history',
    refetchInterval: !evaluationId && view === 'history' ? 10000 : false,
  })
  const detail = useQuery({
    queryKey: ['ai-evaluation-detail', evaluationId],
    queryFn: () => api.get<Detail>('/ratings/evaluations/' + evaluationId).then(r => r.data),
    enabled: !!evaluationId,
    refetchInterval: query => {
      const status = query.state.data?.status
      return status === 'pending' || status === 'running' ? 2500 : false
    },
  })
  useEffect(() => {
    if (!['pending', 'running'].includes(detail.data?.status || '')) return
    const timer = window.setInterval(() => setClockNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [detail.data?.status])
  const capturedImages = (detail.data?.actual_output_snapshot?.items || []).flatMap((capture: any) =>
    (capture.items || [])
      .filter((output: any) => output.type === 'image' && output.content_base64)
      .map((output: any) => ({
        src: 'data:' + (output.mime_type || 'image/png') + ';base64,' + output.content_base64,
        alt: output.label || '实际输出截图',
        step: capture.step ?? capture.plan_step ?? '—',
      }))
  )
  useEffect(() => {
    if (previewImageIndex === null) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreviewImageIndex(null)
      if (event.key === 'ArrowLeft') setPreviewImageIndex(index => index === null ? null : Math.max(0, index - 1))
      if (event.key === 'ArrowRight') setPreviewImageIndex(index => index === null ? null : Math.min(capturedImages.length - 1, index + 1))
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [previewImageIndex, capturedImages.length])
  const start = useMutation({
    mutationFn: (payload: { resultId: string; selectedMaterialIds: string[]; supplementalText: string }) =>
      api.post('/ratings/evaluations/test-results/' + payload.resultId, {
        selected_material_ids: payload.selectedMaterialIds, supplemental_text: payload.supplementalText,
      }),
    onSuccess: async response => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['ai-evaluation-overview'] }),
        queryClient.invalidateQueries({ queryKey: ['ai-evaluation-pending'] }),
        queryClient.invalidateQueries({ queryKey: ['ai-evaluation-history'] }),
      ])
      const id = response.data?.id
      if (id) navigate('/ratings/evaluations/' + id + '?view=history')
    },
  })

  const deleteEvaluation = useMutation({
    mutationFn: (id: string) => api.delete('/ratings/evaluations/' + id),
    onSuccess: async () => {
      if ((history.data?.items.length || 0) === 1 && historyPage > 1) {
        setHistoryPage(page => Math.max(1, page - 1))
      }
      setSelectedDelete(null)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['ai-evaluation-overview'] }),
        queryClient.invalidateQueries({ queryKey: ['ai-evaluation-pending'] }),
        queryClient.invalidateQueries({ queryKey: ['ai-evaluation-history'] }),
        queryClient.invalidateQueries({ queryKey: ['ai-evaluation-detail'] }),
      ])
    },
  })

  if (evaluationId) {
    if (detail.isLoading) return <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-500">正在加载评分详情…</div>
    if (detail.isError || !detail.data) return <div className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-sm text-rose-700">评分详情加载失败，请返回评测记录重试。</div>
    const item = detail.data
    const input = item.input_snapshot || {}
    const captures = Array.isArray(item.actual_output_snapshot?.items) ? item.actual_output_snapshot.items : []
    const dimensions = Array.isArray(item.dimensions) ? item.dimensions : []
    return (
      <>
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <button type="button" onClick={() => navigate('/ratings/evaluations?view=history')} className="mb-2 text-xs font-medium text-blue-700 hover:text-blue-800">← 返回评测记录</button>
            <h1 className="text-xl font-semibold text-slate-900">AI评分详情</h1>
            <p className="mt-1 text-sm text-slate-500">{item.test_case_name} · 评测编号 {item.id.slice(0, 8)}</p>
          </div>
          <div className="flex items-center gap-2">
            <StatusPill status={item.status}/>
            <button type="button" disabled={start.isPending || ['pending', 'running'].includes(item.status)} onClick={() => setMaterialResultId(item.test_result_id)} className="rounded-lg border border-blue-200 bg-white px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-40">{start.isPending ? '发起中…' : '重新评分'}</button>
          </div>
        </div>
        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <div className="grid gap-0 lg:grid-cols-[minmax(190px,0.72fr)_minmax(0,2.28fr)]">
            <div className="flex items-center gap-4 border-b border-slate-100 bg-slate-50/70 px-5 py-4 lg:border-b-0 lg:border-r">
              <div className="min-w-0">
                <div className="text-xs font-medium text-slate-500">加权总分</div>
                <div className="mt-1 text-4xl font-semibold leading-none tracking-tight tabular-nums text-slate-900">{item.total_score === null ? '—' : Number(item.total_score).toFixed(2)}</div>
              </div>
              <div className="h-10 w-px shrink-0 bg-slate-200"/>
              <div className="min-w-0">
                <div className="text-xs text-slate-500">评测状态</div>
                <div className="mt-1"><StatusPill status={item.status}/></div>
              </div>
            </div>
            <div className="grid gap-x-6 gap-y-3 px-5 py-4 sm:grid-cols-3">
              <div className="min-w-0"><div className="text-[11px] font-medium tracking-wide text-slate-400">评分指标</div><div className="mt-1 truncate text-sm font-semibold text-slate-800" title={item.indicator_snapshot?.indicator_name || '—'}>{item.indicator_snapshot?.indicator_name || '—'}</div><div className="mt-0.5 truncate text-xs text-slate-500">{item.indicator_snapshot?.function_name || '未指定功能'}{item.indicator_snapshot?.level_code ? ' · ' + item.indicator_snapshot.level_code : ''}</div></div>
              <div className="min-w-0"><div className="text-[11px] font-medium tracking-wide text-slate-400">实际评分模型</div><div className="mt-1 truncate text-sm font-semibold text-slate-800" title={item.model_snapshot?.actual_model || item.model_snapshot?.selected_model_id || '—'}>{item.model_snapshot?.actual_model || item.model_snapshot?.selected_model_id || '—'}</div><div className="mt-0.5 text-xs text-slate-500">{item.model_snapshot?.used_fallback ? '已使用备用模型' : '主模型'}</div></div>
              <div className="min-w-0"><div className="text-[11px] font-medium tracking-wide text-slate-400">评测时间</div><div className="mt-1 text-sm font-semibold text-slate-800">{timeText(item.finished_at || item.created_at)}</div><div className="mt-0.5 text-xs text-slate-500">评测记录概览</div></div>
            </div>
          </div>
          {item.evaluation_summary && <div className="border-t border-slate-100 px-5 py-3"><div className="mb-1 text-[11px] font-semibold tracking-wide text-slate-400">评测摘要</div><p className="whitespace-pre-wrap text-sm leading-6 text-slate-600">{item.evaluation_summary}</p></div>}
        </section>
        {item.error_message && <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{item.error_message}</div>}
        {['pending', 'running'].includes(item.status) && <section aria-live="polite" className={'overflow-hidden rounded-xl border px-4 py-3.5 ' + (item.status === 'running' ? 'border-blue-200 bg-gradient-to-r from-blue-50/90 to-slate-50' : 'border-slate-200 bg-slate-50/80')}>
          <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className={'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ' + (item.status === 'running' ? 'bg-blue-100 text-blue-600' : 'bg-slate-200/80 text-slate-600')}>
                {item.status === 'running' ? <span className="h-4 w-4 animate-spin rounded-full border-2 border-blue-200 border-t-blue-600"/> : <span className="h-2.5 w-2.5 rounded-full bg-slate-500 animate-pulse"/>}
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-slate-800">{item.status === 'running' ? 'AI 正在分析评测材料' : '评测任务正在排队'}</div>
                <p className="mt-0.5 text-xs text-slate-500">{item.status === 'running' ? '正在生成评分结果，完成后将自动更新本页面。' : '任务已创建，系统将在开始处理后自动更新状态。'}</p>
              </div>
            </div>
            <div className="ml-12 flex shrink-0 items-center gap-2 sm:ml-0">
              <span className="text-xs text-slate-400">已耗时</span>
              <span className="font-mono text-base font-semibold tabular-nums text-slate-700">{elapsedText(item.created_at, clockNow)}</span>
            </div>
          </div>
          {item.status === 'running' && <div className="mt-3 h-1 overflow-hidden rounded-full bg-blue-100"><div className="h-full w-1/3 animate-pulse rounded-full bg-blue-500"/></div>}
        </section>}
        <section className="grid items-stretch gap-4 xl:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]">
          <div className="h-full rounded-xl border border-slate-200 bg-white p-5">
            <div className="mb-4 flex items-center justify-between border-b border-slate-100 pb-3"><h2 className="text-base font-semibold text-slate-800">测试输入与参考信息</h2><span className="text-[11px] text-slate-400">INPUT</span></div>
            {input.instruction_text && <div className="mt-3"><div className="text-sm font-medium text-slate-500">指令文本</div><p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-slate-700">{input.instruction_text}</p></div>}
            <div className="mt-3"><div className="text-sm font-medium text-slate-500">输入素材</div>{Array.isArray(input.items) && input.items.length ? <div className="mt-2 space-y-2">{input.items.map((asset: any, i: number) => <div key={i} className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">{asset.name || asset.asset_id} · {asset.media_type} · {asset.role === 'task_instruction' ? '指令' : '处理内容'}</div>)}</div> : <p className="mt-1 text-sm text-slate-400">未配置独立语料素材</p>}</div>
            {Array.isArray(input.resolved_materials) && input.resolved_materials.length > 0 && <div className="mt-3 space-y-2"><div className="text-sm font-medium text-slate-500">本次评测使用的输入快照</div>{input.resolved_materials.map((material: any, i: number) => <div key={material.evidence_id || i} className="rounded-lg border border-slate-100 p-3"><div className="text-sm font-medium text-slate-700">{material.name || material.evidence_id}</div>{material.content_snapshot && <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-600">{material.content_snapshot}</p>}{(material.evidence_type === 'image' || material.evidence_type === 'video_frame') && material.metadata?.content_base64 && <img src={'data:' + (material.metadata.mime_type || 'image/png') + ';base64,' + material.metadata.content_base64} alt="输入图片快照" className="mt-2 max-h-48 w-auto max-w-full rounded-lg border border-slate-200 object-contain"/>}</div>)}</div>}
            {item.reference_answer_snapshot?.content && <div className="mt-4 border-t border-slate-100 pt-3"><div className="text-sm font-medium text-slate-500">参考答案（可选）</div><p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-slate-700">{item.reference_answer_snapshot.content}</p></div>}
          </div>
          <div className="h-full rounded-xl border border-slate-200 bg-white p-5">
            <div className="mb-4 flex items-center justify-between border-b border-slate-100 pb-3"><h2 className="text-base font-semibold text-slate-800">实际输出与采集证据</h2><span className="text-[11px] text-slate-400">OUTPUT</span></div>
            {!captures.length && <p className="mt-3 text-sm text-slate-400">没有实际输出采集记录。</p>}
            <div className="mt-3 space-y-3">{captures.map((capture: any, i: number) => <div key={i} className="rounded-lg border border-slate-100 p-3"><div className="mb-2 text-sm font-medium text-slate-500">采集步骤 {capture.step ?? capture.plan_step ?? '—'}{capture.note ? ' · ' + capture.note : ''}</div><div className="space-y-2">{(capture.items || []).map((output: any, j: number) => output.type === 'text' ? <p key={j} className="whitespace-pre-wrap text-sm leading-6 text-slate-700">{output.content}</p> : output.type === 'image' ? <img key={j} src={'data:' + (output.mime_type || 'image/png') + ';base64,' + output.content_base64} alt="实际输出截图" onClick={() => { const imageIndex = capturedImages.findIndex((image: any) => image.src === 'data:' + (output.mime_type || 'image/png') + ';base64,' + output.content_base64); setPreviewImageIndex(imageIndex >= 0 ? imageIndex : 0); setPreviewZoom(100) }} className="mt-1 max-h-[min(72vh,720px)] w-full cursor-zoom-in rounded-lg border border-slate-200 bg-slate-50 object-contain p-1 transition hover:border-blue-400 hover:shadow-sm" title="点击在右侧查看大图"/> : null)}</div></div>)}</div>
          </div>
        </section>
        {start.isError && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">{(start.error as any)?.response?.data?.detail || '重新评分发起失败，请检查评分模型和评测配置。'}</div>}
        <section className="overflow-hidden rounded-xl border border-[#E8EDF3] bg-white">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EEF2F6] px-5 py-4">
            <div><h2 className="text-sm font-semibold text-[#263445]">各维度评分</h2><p className="mt-1 text-xs text-[#7B8796]">各项指标的得分与评价依据</p></div>
            <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium tabular-nums text-slate-600">{dimensions.filter((d: any) => d.status === 'completed').length} / {dimensions.length} 已完成</span>
          </div>
          <div className="grid gap-3 p-4 sm:grid-cols-2">{dimensions.map((d: any) => {
            const rubric = d.dimension_snapshot || {}
            const gradeTone: Record<string, string> = { A: "bg-emerald-50 text-emerald-700", B: "bg-blue-50 text-blue-700", C: "bg-amber-50 text-amber-700", D: "bg-rose-50 text-rose-700" }
            return <div key={d.dimension_id || d.id} className="flex min-w-0 flex-col rounded-xl border border-[#E8EDF3] bg-white p-4 transition-shadow hover:shadow-sm">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold leading-5 text-[#263445]">{rubric.name || '评分维度'}</div>
                  <p className="mt-1 text-xs leading-5 text-[#7B8796]">{rubric.description || '—'}</p>
                  <div className="mt-2 text-[11px] text-[#98A2B3]">权重 {d.weight_percent}%</div>
                </div>
                <div className="flex shrink-0 items-center gap-2 rounded-lg bg-[#F4F7FB] px-3 py-2">
                  <div className="text-right">
                    <div className="text-xl font-semibold leading-none tabular-nums text-[#2563EB]">{d.score === null ? '—' : Number(d.score).toFixed(2)}</div>
                    <div className="mt-1 text-[10px] text-[#98A2B3]">维度得分</div>
                  </div>
                  {d.grade_code && <span className={"rounded-md px-2 py-1 text-xs font-semibold " + (gradeTone[d.grade_code] || "bg-slate-100 text-slate-600")}>{d.grade_code}</span>}
                </div>
              </div>
              {d.reasoning && <p className="mt-3 rounded-lg bg-[#F7F9FC] px-3 py-2.5 text-sm leading-6 text-[#475569]">{d.reasoning}</p>}
              {d.grade_code && Array.isArray(rubric.grades) && rubric.grades.filter((grade: any) => grade.code === d.grade_code).map((grade: any) => <p key={grade.code} className="mt-2 text-xs leading-5 text-[#98A2B3]">等级标准：{grade.min_score}–{grade.max_score} 分 · {grade.criteria}</p>)}
              
            </div>
          })}</div>
        </section>
      </div>
      {previewImageIndex !== null && capturedImages[previewImageIndex] && <div className="fixed inset-0 z-[95] flex items-center justify-center bg-slate-950/80 p-4 sm:p-6" role="dialog" aria-modal="true" aria-label="截图大图预览" onMouseDown={event => { if (event.target === event.currentTarget) setPreviewImageIndex(null) }}>
        <section className="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl">
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 sm:px-5">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-slate-900">截图预览</h2>
              <p className="mt-0.5 text-xs text-slate-500">采集步骤 {capturedImages[previewImageIndex].step} · {previewImageIndex + 1} / {capturedImages.length}</p>
            </div>
            <div className="flex items-center gap-1.5">
              <button type="button" onClick={() => setPreviewZoom(value => Math.max(25, value - 25))} className="rounded-md border border-slate-200 px-2.5 py-1.5 text-sm text-slate-600 hover:bg-slate-50" aria-label="缩小">−</button>
              <span className="min-w-12 text-center text-xs tabular-nums text-slate-600">{previewZoom === 0 ? '适应' : previewZoom + '%'}</span>
              <button type="button" onClick={() => setPreviewZoom(value => Math.min(300, value + 25))} className="rounded-md border border-slate-200 px-2.5 py-1.5 text-sm text-slate-600 hover:bg-slate-50" aria-label="放大">＋</button>
              <button type="button" onClick={() => setPreviewZoom(100)} className="hidden rounded-md border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 sm:inline-flex">100%</button>
              <button type="button" onClick={() => setPreviewZoom(0)} className="hidden rounded-md border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 sm:inline-flex">适应窗口</button>
              <button type="button" onClick={() => setPreviewImageIndex(null)} className="ml-1 rounded-md p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900" aria-label="关闭预览">✕</button>
            </div>
          </header>
          <div className="relative flex min-h-[280px] flex-1 items-center justify-center overflow-auto bg-slate-100 p-4 sm:p-6">
            {previewImageIndex > 0 && <button type="button" onClick={() => { setPreviewImageIndex(index => index === null ? null : index - 1); setPreviewZoom(0) }} className="absolute left-3 top-1/2 z-10 -translate-y-1/2 rounded-full bg-white/95 p-3 text-xl text-slate-700 shadow-md hover:bg-white" aria-label="上一张">‹</button>}
            <img src={capturedImages[previewImageIndex].src} alt={capturedImages[previewImageIndex].alt} style={previewZoom === 0 ? { maxWidth: '100%', maxHeight: '66vh', width: 'auto', height: 'auto' } : { width: `${previewZoom}%`, maxWidth: 'none', maxHeight: 'none', height: 'auto' }} className="rounded-sm object-contain shadow-sm"/>
            {previewImageIndex < capturedImages.length - 1 && <button type="button" onClick={() => { setPreviewImageIndex(index => index === null ? null : index + 1); setPreviewZoom(0) }} className="absolute right-3 top-1/2 z-10 -translate-y-1/2 rounded-full bg-white/95 p-3 text-xl text-slate-700 shadow-md hover:bg-white" aria-label="下一张">›</button>}
          </div>
          <footer className="shrink-0 border-t border-slate-200 bg-white px-4 py-3">
            <div className="flex items-center justify-center gap-2 overflow-x-auto pb-1">
              {capturedImages.map((image: any, index: number) => <button key={index} type="button" onClick={() => { setPreviewImageIndex(index); setPreviewZoom(0) }} aria-label={`查看第 ${index + 1} 张截图`} aria-current={index === previewImageIndex ? 'true' : undefined} className={'h-16 w-20 shrink-0 overflow-hidden rounded-md border-2 bg-slate-50 p-0.5 transition ' + (index === previewImageIndex ? 'border-blue-600' : 'border-transparent opacity-70 hover:opacity-100')}>
                <img src={image.src} alt="" className="h-full w-full object-contain"/>
              </button>)}
            </div>
            <p className="mt-1 text-center text-[11px] text-slate-400">点击缩略图切换 · 使用键盘 ← → 切换 · ESC 关闭</p>
          </footer>
        </section>
      </div>}
      {materialResultId && <EvaluationMaterialDialog
        testResultId={materialResultId}
        onClose={() => setMaterialResultId('')}
        onSubmit={(selectedMaterialIds, supplementalText) => {
          start.mutate({ resultId: materialResultId, selectedMaterialIds, supplementalText })
          setMaterialResultId('')
        }}
        submitting={start.isPending}
      />}
      </>
    )
  }

  const stats = overview.data
  const pendingItems = pending.data?.items || []
  const historyItems = history.data?.items || []
  return (
    <>
    <div className="space-y-5">
      <div><h1 className="text-xl font-semibold text-slate-900">AI评测</h1><p className="mt-1 text-sm text-slate-500">对测试用例的实际执行结果进行独立质量评测，查看维度得分、评分依据和历史记录。</p></div>
      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[
          { label: '待评测', value: stats?.pending, desc: '已完成执行且具备评分条件' },
          { label: '排队 / 评测中', value: stats?.running, desc: '已创建并正在处理的评分任务' },
          { label: '已完成', value: stats?.completed, desc: '已生成完整评分结果' },
          { label: '失败 / 部分完成', value: stats?.failed, desc: '需要检查或重新评测' },
        ].map(card => <div key={card.label} className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm"><div className="text-xs font-medium text-slate-500">{card.label}</div><div className="mt-2 text-2xl font-semibold leading-none tabular-nums text-slate-900">{card.value ?? '—'}</div><div className="mt-2 text-[11px] text-slate-400">{card.desc}</div></div>)}
      </section>
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 pt-4">
          <div className="flex items-center gap-5" role="tablist" aria-label="AI评测列表">
            <button type="button" role="tab" aria-selected={view === 'pending'} onClick={() => setView('pending')} className={'border-b-2 px-1 pb-3 text-sm font-semibold ' + (view === 'pending' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-800')}>待评测</button>
            <button type="button" role="tab" aria-selected={view === 'history'} onClick={() => setView('history')} className={'border-b-2 px-1 pb-3 text-sm font-semibold ' + (view === 'history' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-800')}>评测记录</button>
          </div>
          <input value={search} onChange={e => { setSearch(e.target.value); setPendingPage(1); setHistoryPage(1) }} placeholder="搜索测试用例或套件…" className="mb-3 w-full max-w-xs rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-blue-400"/>
        </div>
        {view === 'pending' ? <div>
          {pending.isLoading && <div className="p-10 text-center text-sm text-slate-400">正在加载待评测结果…</div>}
          {pending.isError && <div className="p-10 text-center text-sm text-rose-600">待评测列表加载失败，请刷新重试。</div>}
          {!pending.isLoading && !pending.isError && !pendingItems.length && <div className="px-5 py-12 text-center"><div className="text-sm font-semibold text-slate-800">暂无执行结果</div><p className="mt-2 text-xs text-slate-500">当前账户下的测试用例执行结果会显示在这里。</p></div>}
          {!!pendingItems.length && <div className="overflow-x-auto"><table className="w-full min-w-[980px] text-left text-sm"><thead className="bg-slate-50 text-xs text-slate-500"><tr><th className="px-5 py-3 font-medium">测试用例</th><th className="px-4 py-3 font-medium">所属套件</th><th className="px-4 py-3 font-medium">执行状态</th><th className="px-4 py-3 font-medium">采集证据</th><th className="px-4 py-3 font-medium">评测资格 / 暂不可评测原因</th><th className="px-5 py-3 text-right font-medium">操作</th></tr></thead><tbody>{pendingItems.map(row => <tr key={row.test_result_id} className="border-t border-slate-100"><td className="px-5 py-3"><div className="font-medium text-slate-800">{row.test_case_name}</div>{row.actual_output_preview && <div className="mt-1 max-w-[320px] truncate text-xs font-normal text-slate-400">{row.actual_output_preview}</div>}</td><td className="px-4 py-3 text-slate-600">{row.suite_name}</td><td className="px-4 py-3 text-slate-600">{executionStatusText(row.execution_status)}</td><td className="px-4 py-3 text-slate-600">{row.capture_count} 组</td><td className="px-4 py-3"><div className={'text-xs font-semibold ' + (row.can_evaluate ? 'text-emerald-700' : 'text-amber-700')}>{row.can_evaluate ? '可评测' : '暂不可评测'}</div>{row.ineligible_reasons?.length > 0 && <ul className="mt-1 space-y-1 text-xs leading-5 text-amber-700">{row.ineligible_reasons.map((reason, index) => <li key={index}>· {reason}</li>)}</ul>}{row.eligibility_warnings?.map((warning, index) => <div key={index} className="mt-1 text-xs leading-5 text-slate-500">提示：{warning}</div>)}</td><td className="px-5 py-3 text-right"><button type="button" disabled={start.isPending || !row.can_evaluate} onClick={() => setMaterialResultId(row.test_result_id)} className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40">{row.can_evaluate ? '选择材料并评测' : '暂不可评测'}</button></td></tr>)}</tbody></table></div>}
          {(pending.data?.total || 0) > 20 && <div className="flex items-center justify-between border-t border-slate-100 px-5 py-3 text-xs text-slate-500"><span>共 {pending.data?.total} 条，第 {pendingPage} / {Math.ceil((pending.data?.total || 0) / 20)} 页</span><div className="flex gap-2"><button type="button" disabled={pendingPage <= 1} onClick={() => setPendingPage(p => Math.max(1, p - 1))} className="rounded-md border border-slate-200 px-3 py-1.5 disabled:opacity-40">上一页</button><button type="button" disabled={pendingPage >= Math.ceil((pending.data?.total || 0) / 20)} onClick={() => setPendingPage(p => p + 1)} className="rounded-md border border-slate-200 px-3 py-1.5 disabled:opacity-40">下一页</button></div></div>}
        </div> : <div>
          {history.isLoading && <div className="p-10 text-center text-sm text-slate-400">正在加载评测记录…</div>}
          {history.isError && <div className="p-10 text-center text-sm text-rose-600">评测记录加载失败，请刷新重试。</div>}
          {!history.isLoading && !history.isError && !historyItems.length && <div className="px-5 py-12 text-center"><div className="text-sm font-semibold text-slate-800">暂无评测记录</div><p className="mt-2 text-xs text-slate-500">发起 AI 评测后，每一次评分都会在这里保留独立记录。</p></div>}
          {deleteEvaluation.isError && <div role="alert" className="mx-5 mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">{(deleteEvaluation.error as any)?.response?.data?.detail || '删除评测记录失败，请刷新后重试。'}</div>}
          {!!historyItems.length && <div className="overflow-x-auto"><table className="w-full min-w-[900px] text-left text-sm"><thead className="bg-slate-50 text-xs text-slate-500"><tr><th className="px-5 py-3 font-medium">测试用例</th><th className="px-4 py-3 font-medium">评测状态</th><th className="px-4 py-3 font-medium">加权总分</th><th className="px-4 py-3 font-medium">评分模型</th><th className="px-4 py-3 font-medium">评测时间</th><th className="px-5 py-3 text-right font-medium">操作</th></tr></thead><tbody>{historyItems.map(row => <tr key={row.id} className="border-t border-slate-100"><td className="px-5 py-3"><div className="font-medium text-slate-800">{row.test_case_name}</div><div className="mt-0.5 text-xs text-slate-400">{row.suite_name}</div></td><td className="px-4 py-3"><StatusPill status={row.status}/></td><td className="px-4 py-3 font-semibold tabular-nums text-slate-800">{row.total_score === null ? '—' : Number(row.total_score).toFixed(2)}</td><td className="px-4 py-3 text-xs text-slate-600">{row.model_name || '—'}</td><td className="px-4 py-3 text-xs text-slate-500">{timeText(row.finished_at || row.created_at)}</td><td className="px-5 py-3 text-right"><div className="inline-flex items-center gap-1"><button type="button" onClick={() => navigate('/ratings/evaluations/' + row.id + '?view=history')} className="rounded-md px-2.5 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-50">查看详情</button>{!['pending', 'running'].includes(row.status) ? <button type="button" onClick={() => { setSelectedDelete(row); deleteEvaluation.reset() }} className="rounded-md px-2.5 py-1.5 text-xs font-semibold text-rose-600 hover:bg-rose-50">删除</button> : <span className="px-2.5 py-1.5 text-xs text-slate-400" title="排队中或评测中的记录不能删除">处理中</span>}</div></td></tr>)}</tbody></table></div>}
          {(history.data?.total || 0) > 20 && <div className="flex items-center justify-between border-t border-slate-100 px-5 py-3 text-xs text-slate-500"><span>共 {history.data?.total} 条，第 {historyPage} / {Math.ceil((history.data?.total || 0) / 20)} 页</span><div className="flex gap-2"><button type="button" disabled={historyPage <= 1} onClick={() => setHistoryPage(p => Math.max(1, p - 1))} className="rounded-md border border-slate-200 px-3 py-1.5 disabled:opacity-40">上一页</button><button type="button" disabled={historyPage >= Math.ceil((history.data?.total || 0) / 20)} onClick={() => setHistoryPage(p => p + 1)} className="rounded-md border border-slate-200 px-3 py-1.5 disabled:opacity-40">下一页</button></div></div>}
        </div>}
      </section>
      {start.isError && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">{(start.error as any)?.response?.data?.detail || '发起 AI 评测失败，请检查评分模型和评测配置。'}</div>}
      <div className="rounded-lg border border-blue-100 bg-blue-50/60 px-4 py-3 text-xs leading-5 text-blue-800"><span className="font-semibold">评测对象：</span>AI评测以单条测试用例执行结果为单位。重复评测会创建新的历史记录，不覆盖已有评分。</div>
      {materialResultId && <EvaluationMaterialDialog
        testResultId={materialResultId}
        onClose={() => setMaterialResultId('')}
        onSubmit={(selectedMaterialIds, supplementalText) => {
          start.mutate({ resultId: materialResultId, selectedMaterialIds, supplementalText })
          setMaterialResultId('')
        }}
        submitting={start.isPending}
      />}
    </div>
      {selectedDelete && <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/45 p-4" role="dialog" aria-modal="true" aria-labelledby="delete-evaluation-title">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl">
          <h2 id="delete-evaluation-title" className="text-base font-semibold text-slate-900">删除 AI 评测记录</h2>
          <p className="mt-3 text-sm leading-6 text-slate-600">确定删除测试用例「<span className="font-semibold text-slate-800">{selectedDelete.test_case_name}</span>」的这条评测记录吗？</p>
          <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">记录编号：{selectedDelete.id.slice(0, 8)} · 状态：{labels[selectedDelete.status] || selectedDelete.status}</div>
          <p className="mt-3 text-xs leading-5 text-rose-600">删除后无法恢复。本操作只删除本条评测记录及其评分明细、证据，不会删除原始测试任务、执行结果、测试用例或原始截图。</p>
          {deleteEvaluation.isError && <p role="alert" className="mt-3 text-xs text-rose-700">{(deleteEvaluation.error as any)?.response?.data?.detail || '删除失败，请稍后重试。'}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" disabled={deleteEvaluation.isPending} onClick={() => { setSelectedDelete(null); deleteEvaluation.reset() }} className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50">取消</button>
            <button type="button" disabled={deleteEvaluation.isPending} onClick={() => deleteEvaluation.mutate(selectedDelete.id)} className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50">{deleteEvaluation.isPending ? '正在删除…' : '确认删除'}</button>
          </div>
        </div>
      </div>}
    </>
  )
}


function EvaluationMaterialDialog({
  testResultId, onClose, onSubmit, submitting,
}: {
  testResultId: string
  onClose: () => void
  onSubmit: (selectedMaterialIds: string[], supplementalText: string) => void
  submitting: boolean
}) {
  const [selected, setSelected] = useState<string[]>([])
  const [supplementalText, setSupplementalText] = useState('')
  const materials = useQuery({
    queryKey: ['ai-evaluation-materials', testResultId],
    queryFn: () => api.get<{
      test_case_name: string
      input_snapshot: any
      reference_answer_snapshot: any
      materials: EvaluationMaterial[]
    }>(`/ratings/evaluations/test-results/${testResultId}/materials`).then(r => r.data),
  })
  useEffect(() => {
    if (materials.data) setSelected(materials.data.materials
      .filter(item => item.id === 'result:screenshot' || item.id.startsWith('capture:'))
      .map(item => item.id))
  }, [materials.data])
  const rows = materials.data?.materials || []
  const input = materials.data?.input_snapshot || {}
  const referenceAnswer = materials.data?.reference_answer_snapshot?.content || ''
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/45 p-4" role="dialog" aria-modal="true" aria-label="确认评测材料">
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-start justify-between border-b border-slate-100 px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">确认评测材料</h2>
            <p className="mt-1 text-xs text-slate-500">{materials.data?.test_case_name || '正在读取测试用例…'} · 选择本次评分要使用的实际输出证据</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-md px-2 py-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700">关闭</button>
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-6">
          {materials.isLoading && <div className="py-10 text-center text-sm text-slate-400">正在读取执行截图和文本记录…</div>}
          {materials.isError && <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">读取执行材料失败，请关闭后重试。</div>}
          {materials.data && <>
            <section>
              <div className="mb-2 text-sm font-semibold text-slate-800">测试输入与参考信息</div>
              {input.instruction_text && <p className="whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-sm text-slate-700">{input.instruction_text}</p>}
              <div className="mt-2 flex flex-wrap gap-2 text-xs text-slate-500">
                <span className="rounded-md bg-slate-100 px-2 py-1">输入素材 {Array.isArray(input.items) ? input.items.length : 0} 项</span>
              </div>
              {Array.isArray(input.items) && input.items.length > 0 && <div className="mt-2 space-y-1">{input.items.map((asset: any, index: number) => <div key={asset.asset_id || index} className="flex items-center justify-between gap-2 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600"><span className="truncate">{asset.name || asset.asset_id || '输入素材'}</span><span className="shrink-0 text-slate-400">{asset.media_type || asset.type || '素材'} · {asset.role === 'task_instruction' ? '指令' : '处理内容'}</span></div>)}</div>}
              {referenceAnswer && <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3"><div className="text-xs font-semibold text-slate-600">参考答案（可选）</div><p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-slate-600">{referenceAnswer}</p></div>}
              {input.snapshot_warning && <p className="mt-2 text-xs text-amber-700">输入快照提示：{input.snapshot_warning}。仍可继续选择已保存的输入素材与执行证据。</p>}
            </section>
            <section>
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="text-sm font-semibold text-slate-800">选择实际输出材料</div>
                <div className="flex gap-2 text-xs">
                  <button type="button" onClick={() => setSelected(rows.map(item => item.id))} className="font-medium text-blue-700">全选</button>
                  <button type="button" onClick={() => setSelected([])} className="font-medium text-slate-500">清空</button>
                </div>
              </div>
              {!rows.length && <p className="rounded-lg border border-dashed border-slate-300 p-5 text-center text-sm text-slate-500">本次执行没有可直接选择的截图或文本，可以在下方补充实际回答。</p>}
              <div className="grid gap-3 sm:grid-cols-2">
                {rows.map(item => {
                  const checked = selected.includes(item.id)
                  return <label key={item.id} className={'cursor-pointer overflow-hidden rounded-xl border p-3 transition ' + (checked ? 'border-blue-400 bg-blue-50/50' : 'border-slate-200 hover:border-slate-300')}>
                    <div className="flex items-center gap-2">
                      <input type="checkbox" checked={checked} onChange={event => setSelected(current => event.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))}/>
                      <span className="text-xs font-semibold text-slate-700">{item.label}</span>
                    </div>
                    {item.type === 'image' && item.content_base64
                      ? <img src={'data:' + (item.mime_type || 'image/png') + ';base64,' + item.content_base64} alt={item.label} className="mt-3 max-h-64 w-full rounded-lg border border-slate-200 bg-white object-contain"/>
                      : <p className="mt-3 max-h-36 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-5 text-slate-600">{item.content}</p>}
                  </label>
                })}
              </div>
            </section>
            <section>
              <label className="mb-2 block text-sm font-semibold text-slate-800" htmlFor="evaluation-supplemental-output">补充或修正实际回答内容</label>
              <textarea id="evaluation-supplemental-output" value={supplementalText} onChange={event => setSupplementalText(event.target.value)} rows={5} maxLength={20000} placeholder="如果终端实际回答没有被自动记录，可以在这里粘贴或整理回答内容；此内容只作为本次评分快照，不会修改原始执行记录。" className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"/>
            </section>
          </>}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-6 py-4">
          <span className="text-xs text-slate-500">已选择 {selected.length} 项 · 本次评分材料将独立保存</span>
          <div className="flex gap-2">
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50">取消</button>
            <button type="button" disabled={submitting || materials.isLoading || materials.isError || (!selected.length && !supplementalText.trim())} onClick={() => onSubmit(selected, supplementalText)} className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-40">{submitting ? '正在发起…' : '确认材料并开始评测'}</button>
          </div>
        </div>
      </div>
    </div>
  )
}
