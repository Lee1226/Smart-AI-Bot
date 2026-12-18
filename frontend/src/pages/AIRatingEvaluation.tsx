import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'

type View = 'pending' | 'history'
type Page<T> = { items: T[]; total: number; page: number; page_size: number }
type Overview = { pending: number; running: number; completed: number; failed: number }
type PendingResult = { test_result_id: string; test_case_name: string; suite_name: string; execution_status: string; capture_count: number; actual_output_preview: string }
type EvaluationRow = { id: string; test_result_id: string; test_case_name: string; suite_name: string; status: string; total_score: number | null; model_name: string; created_at: string | null; finished_at: string | null; error_message: string }
type Detail = {
  id: string; status: string; test_result_id: string; run_id: string; test_case_name: string
  total_score: number | null; evaluation_summary: string; error_message: string
  created_at: string | null; finished_at: string | null
  indicator_snapshot: any; model_snapshot: any; input_snapshot: any
  expected_output_snapshot: any; actual_output_snapshot: any
  dimensions: any[]; evidence: any[]
}
const labels: Record<string, string> = { pending: '排队中', running: '评测中', completed: '已完成', partial: '部分完成', failed: '评测失败' }
const styles: Record<string, string> = {
  pending: 'bg-slate-100 text-slate-600', running: 'bg-blue-50 text-blue-700',
  completed: 'bg-emerald-50 text-emerald-700', partial: 'bg-amber-50 text-amber-700',
  failed: 'bg-rose-50 text-rose-700',
}
const timeText = (v?: string | null) => v ? new Date(v).toLocaleString() : '—'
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
    queryKey: ['ai-evaluation-pending', search],
    queryFn: () => api.get<Page<PendingResult>>('/ratings/evaluations/eligible-results', { params: { q: search, page: 1, page_size: 20 } }).then(r => r.data),
    enabled: !evaluationId && view === 'pending',
  })
  const history = useQuery({
    queryKey: ['ai-evaluation-history', search],
    queryFn: () => api.get<Page<EvaluationRow>>('/ratings/evaluations', { params: { q: search, page: 1, page_size: 20 } }).then(r => r.data),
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
  const start = useMutation({
    mutationFn: (resultId: string) => api.post('/ratings/evaluations/test-results/' + resultId),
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

  if (evaluationId) {
    if (detail.isLoading) return <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-500">正在加载评分详情…</div>
    if (detail.isError || !detail.data) return <div className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-sm text-rose-700">评分详情加载失败，请返回评测记录重试。</div>
    const item = detail.data
    const input = item.input_snapshot || {}
    const captures = Array.isArray(item.actual_output_snapshot?.items) ? item.actual_output_snapshot.items : []
    const dimensions = Array.isArray(item.dimensions) ? item.dimensions : []
    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <button type="button" onClick={() => navigate('/ratings/evaluations?view=history')} className="mb-2 text-xs font-medium text-blue-700 hover:text-blue-800">← 返回评测记录</button>
            <h1 className="text-xl font-semibold text-slate-900">AI评分详情</h1>
            <p className="mt-1 text-sm text-slate-500">{item.test_case_name} · 评测编号 {item.id.slice(0, 8)}</p>
          </div>
          <div className="flex items-center gap-2">
            <StatusPill status={item.status}/>
            <button type="button" disabled={start.isPending || ['pending', 'running'].includes(item.status)} onClick={() => start.mutate(item.test_result_id)} className="rounded-lg border border-blue-200 bg-white px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-40">{start.isPending ? '发起中…' : '重新评分'}</button>
          </div>
        </div>
        <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs text-slate-500">加权总分</div><div className="mt-2 text-3xl font-semibold tabular-nums text-slate-900">{item.total_score === null ? '—' : Number(item.total_score).toFixed(2)}</div></div>
          <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs text-slate-500">评分指标</div><div className="mt-2 text-base font-semibold text-slate-800">{item.indicator_snapshot?.indicator_name || '—'}</div><div className="mt-1 text-xs text-slate-500">{item.indicator_snapshot?.function_name || ''} · {item.indicator_snapshot?.level_code || ''}</div></div>
          <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs text-slate-500">实际评分模型</div><div className="mt-2 break-all text-sm font-semibold text-slate-800">{item.model_snapshot?.actual_model || item.model_snapshot?.selected_model_id || '—'}</div><div className="mt-1 text-xs text-slate-500">{item.model_snapshot?.used_fallback ? '已使用备用模型' : '主模型'}</div></div>
          <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs text-slate-500">评测时间</div><div className="mt-2 text-sm font-semibold text-slate-800">{timeText(item.finished_at || item.created_at)}</div></div>
        </section>
        {item.error_message && <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{item.error_message}</div>}
        {item.evaluation_summary && <section className="rounded-xl border border-slate-200 bg-white p-5"><h2 className="text-sm font-semibold text-slate-800">评测摘要</h2><p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-600">{item.evaluation_summary}</p></section>}
        <section className="grid gap-4 xl:grid-cols-2">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <h2 className="text-sm font-semibold text-slate-800">测试输入与预期输出</h2>
            {input.instruction_text && <div className="mt-3"><div className="text-xs font-medium text-slate-500">指令文本</div><p className="mt-1 whitespace-pre-wrap text-sm text-slate-700">{input.instruction_text}</p></div>}
            <div className="mt-3"><div className="text-xs font-medium text-slate-500">输入素材</div>{Array.isArray(input.items) && input.items.length ? <div className="mt-2 space-y-2">{input.items.map((asset: any, i: number) => <div key={i} className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700">{asset.name || asset.asset_id} · {asset.media_type} · {asset.role === 'task_instruction' ? '指令' : '处理内容'}</div>)}</div> : <p className="mt-1 text-sm text-slate-400">未配置独立语料素材</p>}</div>
            {Array.isArray(input.resolved_materials) && input.resolved_materials.length > 0 && <div className="mt-3 space-y-2"><div className="text-xs font-medium text-slate-500">本次评测使用的输入快照</div>{input.resolved_materials.map((material: any, i: number) => <div key={material.evidence_id || i} className="rounded-lg border border-slate-100 p-3"><div className="text-xs font-medium text-slate-600">{material.name || material.evidence_id}</div>{material.content_snapshot && <p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-slate-600">{material.content_snapshot}</p>}{(material.evidence_type === 'image' || material.evidence_type === 'video_frame') && material.metadata?.content_base64 && <img src={'data:' + (material.metadata.mime_type || 'image/png') + ';base64,' + material.metadata.content_base64} alt="输入图片快照" className="mt-2 max-h-48 w-auto max-w-full rounded-lg border border-slate-200 object-contain"/>}</div>)}</div>}
            <div className="mt-4 border-t border-slate-100 pt-3"><div className="text-xs font-medium text-slate-500">预期输出</div><p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-slate-700">{item.expected_output_snapshot?.content || '未配置预期输出'}</p></div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <h2 className="text-sm font-semibold text-slate-800">实际输出与采集证据</h2>
            {!captures.length && <p className="mt-3 text-sm text-slate-400">没有实际输出采集记录。</p>}
            <div className="mt-3 space-y-3">{captures.map((capture: any, i: number) => <div key={i} className="rounded-lg border border-slate-100 p-3"><div className="mb-2 text-xs font-medium text-slate-500">采集步骤 {capture.step ?? capture.plan_step ?? '—'}{capture.note ? ' · ' + capture.note : ''}</div><div className="space-y-2">{(capture.items || []).map((output: any, j: number) => output.type === 'text' ? <p key={j} className="whitespace-pre-wrap text-sm leading-6 text-slate-700">{output.content}</p> : output.type === 'image' ? <img key={j} src={'data:' + (output.mime_type || 'image/png') + ';base64,' + output.content_base64} alt="实际输出截图" className="max-h-80 w-auto max-w-full rounded-lg border border-slate-200 object-contain"/> : null)}</div></div>)}</div>
          </div>
        </section>
        <section className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between gap-3"><h2 className="text-sm font-semibold text-slate-800">各维度评分</h2><span className="text-xs text-slate-500">{dimensions.filter((d: any) => d.status === 'completed').length} / {dimensions.length} 个维度完成</span></div>
          <div className="mt-4 space-y-3">{dimensions.map((d: any) => {
            const rubric = d.dimension_snapshot || {}
            return <div key={d.dimension_id || d.id} className="rounded-xl border border-slate-200 p-4">
              <div className="flex flex-wrap items-start justify-between gap-2"><div><div className="text-sm font-semibold text-slate-800">{rubric.name || '评分维度'}</div><p className="mt-1 text-xs text-slate-500">{rubric.description || ''} · 权重 {d.weight_percent}%</p></div><div className="text-right"><div className="text-xl font-semibold tabular-nums text-slate-900">{d.score === null ? '—' : Number(d.score).toFixed(2)}</div><div className="text-xs font-medium text-blue-700">{d.grade_code || (d.status === 'failed' ? '评分失败' : '')}</div></div></div>
              {d.reasoning && <p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-slate-600">{d.reasoning}</p>}
              {d.grade_code && Array.isArray(rubric.grades) && rubric.grades.filter((grade: any) => grade.code === d.grade_code).map((grade: any) => <p key={grade.code} className="mt-2 rounded-lg bg-slate-50 px-3 py-2 text-xs leading-5 text-slate-600">等级标准：{grade.min_score}–{grade.max_score} 分 · {grade.criteria}</p>)}
              {!!d.evidence_ids?.length && <div className="mt-2 flex flex-wrap gap-1.5">{d.evidence_ids.map((id: string) => <span key={id} className="rounded bg-slate-100 px-2 py-1 text-[10px] text-slate-600">{id}</span>)}</div>}
            </div>
          })}</div>
        </section>
      </div>
    )
  }

  const stats = overview.data
  const pendingItems = pending.data?.items || []
  const historyItems = history.data?.items || []
  return (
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
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索测试用例或套件…" className="mb-3 w-full max-w-xs rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-blue-400"/>
        </div>
        {view === 'pending' ? <div>
          {pending.isLoading && <div className="p-10 text-center text-sm text-slate-400">正在加载待评测结果…</div>}
          {pending.isError && <div className="p-10 text-center text-sm text-rose-600">待评测列表加载失败，请刷新重试。</div>}
          {!pending.isLoading && !pending.isError && !pendingItems.length && <div className="px-5 py-12 text-center"><div className="text-sm font-semibold text-slate-800">暂无待评测结果</div><p className="mt-2 text-xs text-slate-500">已完成执行、配置有效评分规则并采集实际输出的测试用例结果会显示在这里。</p></div>}
          {!!pendingItems.length && <div className="overflow-x-auto"><table className="w-full min-w-[760px] text-left text-sm"><thead className="bg-slate-50 text-xs text-slate-500"><tr><th className="px-5 py-3 font-medium">测试用例</th><th className="px-4 py-3 font-medium">所属套件</th><th className="px-4 py-3 font-medium">执行状态</th><th className="px-4 py-3 font-medium">采集证据</th><th className="px-5 py-3 text-right font-medium">操作</th></tr></thead><tbody>{pendingItems.map(row => <tr key={row.test_result_id} className="border-t border-slate-100"><td className="px-5 py-3"><div className="font-medium text-slate-800">{row.test_case_name}</div>{row.actual_output_preview && <div className="mt-1 max-w-[420px] truncate text-xs font-normal text-slate-400">{row.actual_output_preview}</div>}</td><td className="px-4 py-3 text-slate-600">{row.suite_name}</td><td className="px-4 py-3 text-slate-600">{executionStatusText(row.execution_status)}</td><td className="px-4 py-3 text-slate-600">{row.capture_count} 组</td><td className="px-5 py-3 text-right"><button type="button" disabled={start.isPending} onClick={() => start.mutate(row.test_result_id)} className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50">开始评测</button></td></tr>)}</tbody></table></div>}
        </div> : <div>
          {history.isLoading && <div className="p-10 text-center text-sm text-slate-400">正在加载评测记录…</div>}
          {history.isError && <div className="p-10 text-center text-sm text-rose-600">评测记录加载失败，请刷新重试。</div>}
          {!history.isLoading && !history.isError && !historyItems.length && <div className="px-5 py-12 text-center"><div className="text-sm font-semibold text-slate-800">暂无评测记录</div><p className="mt-2 text-xs text-slate-500">发起 AI 评测后，每一次评分都会在这里保留独立记录。</p></div>}
          {!!historyItems.length && <div className="overflow-x-auto"><table className="w-full min-w-[900px] text-left text-sm"><thead className="bg-slate-50 text-xs text-slate-500"><tr><th className="px-5 py-3 font-medium">测试用例</th><th className="px-4 py-3 font-medium">评测状态</th><th className="px-4 py-3 font-medium">加权总分</th><th className="px-4 py-3 font-medium">评分模型</th><th className="px-4 py-3 font-medium">评测时间</th><th className="px-5 py-3 text-right font-medium">操作</th></tr></thead><tbody>{historyItems.map(row => <tr key={row.id} className="border-t border-slate-100"><td className="px-5 py-3"><div className="font-medium text-slate-800">{row.test_case_name}</div><div className="mt-0.5 text-xs text-slate-400">{row.suite_name}</div></td><td className="px-4 py-3"><StatusPill status={row.status}/></td><td className="px-4 py-3 font-semibold tabular-nums text-slate-800">{row.total_score === null ? '—' : Number(row.total_score).toFixed(2)}</td><td className="px-4 py-3 text-xs text-slate-600">{row.model_name || '—'}</td><td className="px-4 py-3 text-xs text-slate-500">{timeText(row.finished_at || row.created_at)}</td><td className="px-5 py-3 text-right"><button type="button" onClick={() => navigate('/ratings/evaluations/' + row.id + '?view=history')} className="rounded-md px-2.5 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-50">查看详情</button></td></tr>)}</tbody></table></div>}
        </div>}
      </section>
      {start.isError && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">{(start.error as any)?.response?.data?.detail || '发起 AI 评测失败，请检查评分模型和评测配置。'}</div>}
      <div className="rounded-lg border border-blue-100 bg-blue-50/60 px-4 py-3 text-xs leading-5 text-blue-800"><span className="font-semibold">评测对象：</span>AI评测以单条测试用例执行结果为单位。重复评测会创建新的历史记录，不覆盖已有评分。</div>
    </div>
  )
}
