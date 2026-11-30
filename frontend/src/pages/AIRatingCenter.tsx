import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'

type RatingVersion = {
  id: string
  version: number
  status: 'draft' | 'published' | 'archived'
  source_type: string
  source_filename: string
  created_at: string
  published_at?: string | null
}
type RatingRuleSet = {
  id: string
  name: string
  description: string
  status: string
  versions: RatingVersion[]
}
type Grade = { code: string; min_score: number; criteria: string }
type Dimension = { name: string; weight_percent: number; grades: Grade[] }
type Indicator = { level_code: string; name: string; dimensions: Dimension[] }
type RatingFunction = { name: string; indicators: Indicator[] }
type Preview = {
  filename: string
  sheet_name: string
  source_rows: number
  function_count: number
  level_count: number
  indicator_count: number
  dimension_count: number
  weight_errors: string[]
  can_import: boolean
  content: { functions: RatingFunction[] }
}

const statusLabel: Record<string, string> = {
  draft: '草稿',
  published: '已发布',
  archived: '已归档',
}

export default function AIRatingCenter() {
  const queryClient = useQueryClient()
  const [file, setFile] = useState<File | null>(null)
  const [ruleName, setRuleName] = useState('')
  const [description, setDescription] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [expanded, setExpanded] = useState<string[]>([])
  const [message, setMessage] = useState('')
  const [selectedVersionId, setSelectedVersionId] = useState('')
  const [editing, setEditing] = useState(false)
  const [editContent, setEditContent] = useState('')

  const rulesQuery = useQuery({
    queryKey: ['ai-rating-rule-sets'],
    queryFn: () => api.get<RatingRuleSet[]>('/ratings/rule-sets').then(r => r.data),
  })

  const versionQuery = useQuery({
    queryKey: ['ai-rating-version', selectedVersionId],
    queryFn: () => api.get<any>(`/ratings/versions/${selectedVersionId}`).then(r => r.data),
    enabled: !!selectedVersionId,
  })

  const publishMutation = useMutation({
    mutationFn: () => api.post(`/ratings/versions/${selectedVersionId}/publish`).then(r => r.data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] })
      queryClient.invalidateQueries({ queryKey: ['ai-rating-version', selectedVersionId] })
      setMessage('规则版本已发布，可以关联到测试用例。')
    },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '发布失败，请检查规则完整性和权重合计'),
  })

  const createVersionMutation = useMutation({
    mutationFn: (ruleSetId: string) => api.post(`/ratings/rule-sets/${ruleSetId}/versions`).then(r => r.data),
    onSuccess: (version: RatingVersion) => {
      queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] })
      setSelectedVersionId(version.id)
      setMessage('已创建新的评分规则草稿版本。')
    },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '创建新版本失败'),
  })

  const saveContentMutation = useMutation({
    mutationFn: () => {
      let payload: any
      try { payload = JSON.parse(editContent) } catch { throw new Error('JSON 格式错误，请检查编辑内容') }
      return api.put(`/ratings/versions/${selectedVersionId}`, payload).then(r => r.data)
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-version', selectedVersionId] }); queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setEditing(false); setMessage('评分规则草稿已保存。') },
    onError: (error: any) => setMessage(error?.response?.data?.detail || error?.message || '保存规则失败'),
  })
  const updateRuleMutation = useMutation({
    mutationFn: (input: { id: string; name: string; description: string }) => api.patch(`/ratings/rule-sets/${input.id}`, { name: input.name, description: input.description }).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setMessage('规则集信息已更新。') },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '更新规则集失败'),
  })
  const archiveMutation = useMutation({
    mutationFn: (id: string) => api.patch(`/ratings/rule-sets/${id}/archive`).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setMessage('规则集已归档，历史记录保留。') },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '归档失败'),
  })
  const restoreMutation = useMutation({
    mutationFn: (id: string) => api.patch(`/ratings/rule-sets/${id}/restore`).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setMessage('规则集已恢复。') },
    onError: (error: any) => setMessage(error?.response?.data?.detail || '恢复失败'),
  })
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.delete(`/ratings/rule-sets/${id}`).then(r => r.data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] }); setSelectedVersionId(''); setMessage('规则集已删除。') },
    onError: (error: any) => { const detail = error?.response?.data?.detail; setMessage(typeof detail === 'string' ? detail : detail?.message || '规则集已被引用，不能删除，请归档。') },
  })

  const previewMutation = useMutation({
    mutationFn: (selected: File) => {
      const form = new FormData()
      form.append('file', selected)
      return api.post<Preview>('/ratings/excel/preview', form).then(r => r.data)
    },
    onSuccess: data => {
      setPreview(data)
      setMessage('')
      if (!ruleName.trim()) setRuleName(data.filename.replace(/\.(xlsx|xlsm)$/i, ''))
    },
    onError: (error: any) => {
      setPreview(null)
      setMessage(error?.response?.data?.detail || 'Excel 预览失败，请检查文件格式和内容')
    },
  })

  const importMutation = useMutation({
    mutationFn: () => {
      if (!file) throw new Error('请先选择 Excel 文件')
      const form = new FormData()
      form.append('file', file)
      form.append('name', ruleName.trim())
      form.append('description', description.trim())
      return api.post('/ratings/excel/import', form).then(r => r.data)
    },
    onSuccess: () => {
      setMessage('评分规则已导入为草稿版本。检查规则内容后即可发布。')
      setFile(null)
      setPreview(null)
      setDescription('')
      queryClient.invalidateQueries({ queryKey: ['ai-rating-rule-sets'] })
    },
    onError: (error: any) => {
      const detail = error?.response?.data?.detail
      setMessage(typeof detail === 'string' ? detail : detail?.message || '导入失败，请检查评分规则')
    },
  })

  const totals = useMemo(() => {
    if (!preview) return null
    return {
      functions: preview.function_count,
      levels: preview.level_count,
      indicators: preview.indicator_count,
      dimensions: preview.dimension_count,
    }
  }, [preview])

  const toggle = (key: string) => setExpanded(current =>
    current.includes(key) ? current.filter(item => item !== key) : [...current, key]
  )

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">AI 评分中心</h1>
          <p className="mt-1 text-sm text-slate-500">维护版本化评分标准，按用例和评分指标评估 AI 回复质量。</p>
        </div>
        <div className="rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 text-xs text-blue-700">
          评分结果独立于测试执行 PASS / FAIL
        </div>
      </div>

      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-800">导入 Excel 评分标准</h2>
            <p className="mt-1 text-xs text-slate-500">支持合并单元格、L1/L2/L3 等级、维度权重及 S/A/B/C/D 分档规则。</p>
          </div>
          <button type="button" onClick={async () => {
            try {
              const response = await api.get('/ratings/excel/template', { responseType: 'blob' })
              const url = window.URL.createObjectURL(response.data)
              const link = document.createElement('a')
              link.href = url
              link.download = 'ai_rating_rule_template.xlsx'
              document.body.appendChild(link)
              link.click()
              link.remove()
              window.URL.revokeObjectURL(url)
            } catch {
              setMessage('评分规则模板下载失败，请稍后重试')
            }
          }} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50">
            下载 Excel 模板
          </button>
        </div>

        <div className="mt-4 grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-slate-600">评分规则集名称</span>
            <input value={ruleName} onChange={e => setRuleName(e.target.value)} maxLength={160}
              placeholder="例如：日程管理 AI 质量评分标准"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100" />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-slate-600">说明（可选）</span>
            <input value={description} onChange={e => setDescription(e.target.value)}
              placeholder="评分标准适用范围或版本说明"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100" />
          </label>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
            <span>选择 Excel 文件</span>
            <input type="file" accept=".xlsx,.xlsm" className="sr-only" onChange={e => {
              const selected = e.target.files?.[0] || null
              setFile(selected)
              setPreview(null)
              setMessage('')
              if (selected) previewMutation.mutate(selected)
            }} />
          </label>
          <span className="min-w-0 truncate text-xs text-slate-500">{file?.name || '尚未选择文件'}</span>
          {previewMutation.isPending && <span className="text-xs text-blue-600">正在解析并校验…</span>}
          {file && <button type="button" onClick={() => { setFile(null); setPreview(null); setMessage('') }}
            className="text-xs text-slate-500 hover:text-slate-800">清除</button>}
        </div>

        {message && <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700">{message}</div>}

        {preview && totals && <>
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
            {[
              ['工作表', preview.sheet_name],
              ['功能', totals.functions],
              ['智能等级', totals.levels],
              ['评分指标', totals.indicators],
              ['评分维度', totals.dimensions],
            ].map(([label, value]) => <div key={label} className="rounded-lg bg-slate-50 px-3 py-2">
              <div className="text-[11px] text-slate-500">{label}</div>
              <div className="mt-1 truncate text-sm font-semibold text-slate-800">{value}</div>
            </div>)}
          </div>
          <div className="mt-3 text-xs text-slate-500">
            识别 {preview.source_rows} 条评分维度记录；维度分别归属于对应智能等级下的评分指标。
          </div>
          {preview.weight_errors.length > 0 && <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
            <div className="text-sm font-semibold text-amber-800">权重校验未通过</div>
            <ul className="mt-1 list-disc pl-5 text-xs text-amber-800">
              {preview.weight_errors.map(error => <li key={error}>{error}</li>)}
            </ul>
          </div>}
          <div className="mt-4 space-y-2">
            <div className="text-xs font-semibold text-slate-600">规则结构预览</div>
            {preview.content.functions.map(fn => <div key={fn.name} className="overflow-hidden rounded-lg border border-slate-200">
              <button type="button" onClick={() => toggle(fn.name)}
                className="flex w-full items-center justify-between bg-slate-50 px-3 py-2 text-left text-sm font-semibold text-slate-800 hover:bg-slate-100">
                <span>{fn.name}<span className="ml-2 text-xs font-normal text-slate-500">{new Set(fn.indicators.map(ind => ind.level_code)).size} 个智能等级 · {fn.indicators.length} 个评分指标</span></span>
                <span className="text-slate-400">{expanded.includes(fn.name) ? '−' : '+'}</span>
              </button>
              {expanded.includes(fn.name) && <div className="divide-y divide-slate-100">
                {[...new Set(fn.indicators.map(ind => ind.level_code))].map(levelCode => {
                  const levelIndicators = fn.indicators.filter(ind => ind.level_code === levelCode)
                  const levelKey = `${fn.name}::${levelCode}`
                  return <div key={levelCode} className="px-3 py-3">
                    <button type="button" onClick={() => toggle(levelKey)}
                      className="flex w-full items-center justify-between rounded-md bg-blue-50 px-3 py-2 text-left text-sm font-semibold text-blue-800">
                      <span>智能等级：{levelCode}<span className="ml-2 text-xs font-normal text-blue-600">{levelIndicators.length} 个评分指标</span></span>
                      <span>{expanded.includes(levelKey) ? '−' : '+'}</span>
                    </button>
                    {expanded.includes(levelKey) && <div className="mt-2 space-y-3">
                      {levelIndicators.map(ind => <div key={ind.name} className="rounded-md border border-slate-200 p-3">
                        <div className="text-sm font-medium text-slate-800">评分指标：{ind.name}</div>
                        <div className="mt-2 grid gap-2 sm:grid-cols-2">
                          {ind.dimensions.map(dim => <div key={dim.name} className="rounded-md border border-slate-100 p-2">
                            <div className="flex justify-between gap-2 text-xs">
                              <span className="font-medium text-slate-700">{dim.name}</span>
                              <span className="font-semibold tabular-nums text-blue-700">{dim.weight_percent}%</span>
                            </div>
                            <div className="mt-1 text-[11px] text-slate-500">
                              {dim.grades.map(g => `${g.code} ≥ ${g.min_score}`).join(' · ')}
                            </div>
                          </div>)}
                        </div>
                      </div>)}
                    </div>}
                  </div>
                })}
              </div>}
            </div>)}
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
            <p className="text-xs text-slate-500">导入后生成第 1 版草稿，不会自动发布或绑定用例。</p>
            <button type="button" disabled={!preview.can_import || !ruleName.trim() || importMutation.isPending}
              onClick={() => importMutation.mutate()}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300">
              {importMutation.isPending ? '正在导入…' : '确认导入为草稿'}
            </button>
          </div>
        </>}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="border-b border-slate-100 px-5 py-4">
          <h2 className="text-base font-semibold text-slate-800">评分规则库</h2>
          <p className="mt-1 text-xs text-slate-500">规则发布后可关联测试用例；后续修改通过新版本完成，已生成的评分记录保留原规则快照。</p>
        </div>
        {rulesQuery.isLoading ? <div className="p-5 text-sm text-slate-400">正在加载评分规则…</div>
          : rulesQuery.isError ? <div className="p-5 text-sm text-rose-600">评分规则加载失败</div>
          : !rulesQuery.data?.length ? <div className="p-8 text-center text-sm text-slate-400">尚无评分规则，请先导入 Excel 评分标准。</div>
          : <div className="divide-y divide-slate-100">
            {rulesQuery.data.map(rule => <div key={rule.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-slate-800">{rule.name}</div>
                <div className="mt-1 text-xs text-slate-500">{rule.description || '暂无说明'} · {rule.versions.length} 个版本 · {rule.status === 'archived' ? '已归档' : '启用中'}</div>
                <div className="mt-2 flex flex-wrap gap-3">
                  <button type="button" onClick={() => { const name = window.prompt('评分规则集名称', rule.name); if (name === null) return; const desc = window.prompt('评分规则集说明', rule.description || ''); if (desc !== null) updateRuleMutation.mutate({ id: rule.id, name, description: desc }) }} className="text-[11px] text-blue-700 hover:underline">编辑名称/说明</button>
                  {rule.status === 'archived' ? <button type="button" onClick={() => restoreMutation.mutate(rule.id)} className="text-[11px] text-blue-700 hover:underline">恢复</button> : <button type="button" onClick={() => { if (window.confirm('归档后不能用于新的用例关联，已有历史记录保留。确认归档？')) archiveMutation.mutate(rule.id) }} className="text-[11px] text-amber-700 hover:underline">归档</button>}
                  <button type="button" onClick={() => { if (window.confirm('只有未被用例关联且没有评分记录的规则集才能删除。确认尝试删除？')) deleteMutation.mutate(rule.id) }} className="text-[11px] text-rose-700 hover:underline">删除</button>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {rule.versions.map(version => <button key={version.id} type="button"
                    onClick={() => setSelectedVersionId(version.id)}
                    className={`rounded-md px-2 py-1 text-[11px] ${selectedVersionId === version.id ? 'ring-2 ring-blue-300 ' : ''}${version.status === 'published' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>
                    v{version.version} · {statusLabel[version.status] || version.status}
                    {version.source_type === 'excel' ? ' · Excel' : ''}
                  </button>)}
                  {rule.versions.some(version => version.status === 'published') &&
                    <button type="button" onClick={() => createVersionMutation.mutate(rule.id)}
                      disabled={createVersionMutation.isPending}
                      className="rounded-md border border-slate-200 px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-50">
                      + 新建版本
                    </button>}
                </div>
              </div>
            </div>)}
          </div>}
      </section>

      {selectedVersionId && <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-800">评分规则版本详情</h2>
            <p className="mt-1 text-xs text-slate-500">每个评分维度单独判定等级；评分指标总分按其维度权重加权计算，不生成跨维度等级。</p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setSelectedVersionId('')}
              className="rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-600 hover:bg-slate-50">关闭</button>
            {versionQuery.data?.status === 'draft' && <button type="button"
              disabled={publishMutation.isPending}
              onClick={() => {
                if (window.confirm('发布后该版本将不可直接修改。确认发布？')) publishMutation.mutate()
              }}
              className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
              {publishMutation.isPending ? '发布中…' : '校验并发布版本'}
            </button>}
          </div>
        </div>
        {versionQuery.isLoading ? <div className="p-5 text-sm text-slate-400">正在读取版本内容…</div>
          : versionQuery.isError ? <div className="p-5 text-sm text-rose-600">无法读取评分规则版本</div>
          : versionQuery.data && <div className="space-y-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap gap-2 text-xs text-slate-500">
                <span>版本 v{versionQuery.data.version}</span><span>·</span><span>{statusLabel[versionQuery.data.status] || versionQuery.data.status}</span>
                <span>·</span><span>{versionQuery.data.source_filename || '手工配置'}</span>
              </div>
              {versionQuery.data.status === 'draft' && <button type="button" onClick={() => { setEditContent(JSON.stringify({ functions: versionQuery.data.functions }, null, 2)); setEditing(value => !value) }} className="rounded-lg border border-blue-200 px-3 py-2 text-xs font-medium text-blue-700 hover:bg-blue-50">{editing ? '关闭编辑器' : '编辑草稿内容'}</button>}
            </div>
            {editing && versionQuery.data.status === 'draft' && <div className="rounded-lg border border-blue-200 bg-blue-50/40 p-3">
              <div className="text-sm font-semibold text-slate-800">草稿内容编辑器</div>
              <p className="mt-1 text-xs text-slate-600">编辑完整 JSON：功能 → 智能等级 → 评分指标 → 评分维度 → 等级规则。各维度分别配置 S/A/B/C/D；发布时校验每个评分指标下维度权重合计为 100%。保存后仍为草稿。</p>
              <textarea value={editContent} onChange={e => setEditContent(e.target.value)} rows={24} spellCheck={false} className="mt-3 w-full rounded-lg border border-slate-300 bg-white p-3 font-mono text-xs leading-5 text-slate-800 outline-none focus:border-blue-500" />
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" onClick={() => setEditing(false)} className="rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-600">取消</button>
                <button type="button" disabled={saveContentMutation.isPending} onClick={() => saveContentMutation.mutate()} className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{saveContentMutation.isPending ? '保存中…' : '保存草稿内容'}</button>
              </div>
            </div>}
            {versionQuery.data.functions.map((fn: any) => <div key={fn.id} className="overflow-hidden rounded-lg border border-slate-200">
              <div className="bg-slate-50 px-3 py-2 text-sm font-semibold text-slate-800">{fn.name}</div>
              {fn.indicators.map((ind: any) => <div key={ind.id} className="border-t border-slate-100 p-3">
                <div className="mb-2 text-sm font-medium text-slate-700">智能等级：{ind.level_code} · 评分指标：{ind.name}</div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[650px] text-left text-xs">
                    <thead><tr className="border-b border-slate-100 text-slate-500">
                      <th className="py-2 pr-3 font-medium">评分维度</th>
                      <th className="py-2 pr-3 font-medium">权重</th>
                      <th className="py-2 pr-3 font-medium">等级</th>
                      <th className="py-2 font-medium">评分规则</th>
                    </tr></thead>
                    <tbody>{ind.dimensions.map((dim: any) => <tr key={dim.id} className="border-b border-slate-50 align-top">
                      <td className="py-2 pr-3 font-medium text-slate-700">{dim.name}</td>
                      <td className="py-2 pr-3 tabular-nums text-slate-600">{dim.weight_percent}%</td>
                      <td className="py-2 pr-3 whitespace-nowrap text-slate-600">{dim.grades.map((g: any) => g.code).join(' / ')}</td>
                      <td className="py-2 text-slate-600">{dim.grades.map((g: any) =>
                        <div key={g.code} className="mb-1"><span className="font-semibold text-slate-700">{g.code} ≥ {g.min_score}：</span>{g.criteria}</div>
                      )}</td>
                    </tr>)}</tbody>
                  </table>
                </div>
              </div>)}
            </div>)}
          </div>}
      </section>}
    </div>
  )
}
