import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { fetchResultCaptureConfig, saveResultCaptureConfig, ResultCaptureConfig, ResultCaptureField } from '../lib/api'

const DEFAULT_FIELDS: ResultCaptureField[] = [
  { key: 'original_text', label: '原文', selector: 'text:原文', required: true, semantic_role: 'input' },
  { key: 'translated_text', label: '译文', selector: 'text:译文', required: true, semantic_role: 'output' },
]
const DEFAULT_CONFIG: ResultCaptureConfig = {
  enabled: false,
  strategy: 'current_screen',
  source: 'ui_tree',
  target_description: '',
  navigation_steps: [],
  result_kind: 'text',
  fields: [],
  record_identity: 'new_since_baseline',
  completion_wait_ms: 1500,
  stability_checks: 2,
  input_type: 'text',
  input_content: '',
  expected_output_type: 'text',
  expected_output_content: '',
}

function navigationToText(steps: Array<Record<string, unknown>>) {
  return steps.map(step => {
    const action = String(step.action || '')
    if (action === 'wait') return 'wait:' + String(step.duration_ms || 1000)
    if (action === 'tap_text') return 'tap_text:' + String(step.text || '')
    if (action === 'tap_resource_id') return 'tap_resource_id:' + String(step.resource_id || '')
    if (action === 'scroll') return 'scroll:' + String(step.direction || 'down')
    return action
  }).join('\n')
}
function textToNavigation(value: string) {
  return value.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const [action, ...parts] = line.split(':')
    const value = parts.join(':').trim()
    if (action === 'back' || action === 'home') return { action }
    if (action === 'wait') return { action: 'wait', duration_ms: Math.max(0, Number(value) || 1000) }
    if (action === 'tap_text') return { action, text: value }
    if (action === 'tap_resource_id') return { action, resource_id: value }
    if (action === 'scroll') return { action, direction: value || 'down' }
    throw new Error('不支持的导航命令：' + action)
  })
}

export default function ResultCaptureConfigPanel({ caseId }: { caseId: string }) {
  const queryClient = useQueryClient()
  const { data, isLoading, isError } = useQuery({
    queryKey: ['result-capture-config', caseId],
    queryFn: () => fetchResultCaptureConfig(caseId),
    enabled: !!caseId,
  })
  const [config, setConfig] = useState<ResultCaptureConfig>(DEFAULT_CONFIG)
  const [navigationText, setNavigationText] = useState('')
  const [saveError, setSaveError] = useState('')
  useEffect(() => {
    if (!data) return
    const next = { ...DEFAULT_CONFIG, ...data.config }
    if (!next.fields?.length && next.result_kind === 'translation_records') next.fields = DEFAULT_FIELDS
    setConfig(next as ResultCaptureConfig)
    setNavigationText(navigationToText(next.navigation_steps || []))
  }, [data])
  const save = useMutation({
    mutationFn: () => {
      const next = {
        ...config,
        navigation_steps: config.strategy === 'navigate_then_capture' ? textToNavigation(navigationText) : [],
      }
      return saveResultCaptureConfig(caseId, next)
    },
    onSuccess: result => {
      setConfig(result.config)
      setNavigationText(navigationToText(result.config.navigation_steps || []))
      setSaveError('')
      queryClient.invalidateQueries({ queryKey: ['result-capture-config', caseId] })
    },
    onError: (error: any) => setSaveError(error?.response?.data?.detail || error?.message || '保存失败'),
  })
  const patch = (value: Partial<ResultCaptureConfig>) => setConfig(current => ({ ...current, ...value }))
  const updateField = (index: number, value: Partial<ResultCaptureField>) => {
    setConfig(current => ({ ...current, fields: current.fields.map((field, i) => i === index ? { ...field, ...value } : field) }))
  }

  if (isLoading) return <div className="rounded-xl border bg-white p-6 text-sm text-slate-500">正在读取结果采集配置…</div>
  if (isError) return <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">读取结果采集配置失败，请刷新页面重试。</div>

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">业务结果采集</h2>
            <p className="mt-1 text-sm text-slate-500">任务主体执行完成后，从被测应用的业务页面读取真实结果；不改变 Agent 的执行步骤。</p>
          </div>
          <label className="inline-flex items-center gap-2 text-sm font-medium text-slate-700">
            <input type="checkbox" checked={config.enabled} onChange={e => patch({ enabled: e.target.checked })} />
            启用自动采集
          </label>
        </div>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">采集时机</span>
            <select className="w-full rounded-lg border border-slate-300 px-3 py-2" value={config.strategy}
              onChange={e => patch({ strategy: e.target.value as ResultCaptureConfig['strategy'] })}>
              <option value="current_screen">在任务结束时的当前页面采集</option>
              <option value="navigate_then_capture">先导航到指定页面再采集</option>
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">结果类型</span>
            <select className="w-full rounded-lg border border-slate-300 px-3 py-2" value={config.result_kind}
              onChange={e => {
                const kind = e.target.value as ResultCaptureConfig['result_kind']
                patch({ result_kind: kind, fields: kind === 'translation_records' ? DEFAULT_FIELDS : [] })
              }}>
              <option value="translation_records">翻译记录（原文 + 译文）</option>
              <option value="text">文本结果</option>
              <option value="conversation">对话结果</option>
              <option value="structured">结构化结果</option>
            </select>
          </label>
        </div>
        {config.strategy === 'navigate_then_capture' && (
          <label className="mt-4 block text-sm">
            <span className="mb-1 block font-medium text-slate-700">采集前导航步骤</span>
            <textarea className="min-h-28 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs"
              value={navigationText} onChange={e => setNavigationText(e.target.value)}
              placeholder={'每行一个动作，例如：\nback\nwait:1000\ntap_text:翻译记录\nscroll:down'} />
            <span className="mt-1 block text-xs text-slate-500">支持 back、home、wait:毫秒、tap_text:文字、tap_resource_id:资源ID、scroll:方向。</span>
          </label>
        )}
        <label className="mt-4 block text-sm">
          <span className="mb-1 block font-medium text-slate-700">目标结果页面说明</span>
          <input className="w-full rounded-lg border border-slate-300 px-3 py-2" value={config.target_description}
            onChange={e => patch({ target_description: e.target.value })} placeholder="例如：同声传译 APP 的翻译历史记录页面" />
        </label>
      </div>

      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <h3 className="font-semibold text-slate-900">评分输入与预期结果</h3>
        <p className="mt-1 text-xs text-slate-500">这些内容会随任务创建时冻结，后续修改用例配置不会改变历史任务快照。</p>
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">Input 类型</span>
            <select className="w-full rounded-lg border border-slate-300 px-3 py-2" value={config.input_type}
              onChange={e => patch({ input_type: e.target.value as ResultCaptureConfig['input_type'] })}>
              <option value="text">文本</option><option value="image">图片</option><option value="audio">音频转写文本</option>
              <option value="video">视频</option><option value="structured">结构化</option><option value="mixed">混合输入</option>
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">Expected Output 类型</span>
            <select className="w-full rounded-lg border border-slate-300 px-3 py-2" value={config.expected_output_type}
              onChange={e => patch({ expected_output_type: e.target.value as ResultCaptureConfig['expected_output_type'] })}>
              <option value="text">文本</option><option value="image">图片</option><option value="audio">音频</option>
              <option value="document">文档</option><option value="structured">结构化</option><option value="mixed">混合结果</option>
            </select>
          </label>
        </div>
        <label className="mt-3 block text-sm">
          <span className="mb-1 block font-medium text-slate-700">Input · 本次输入内容</span>
          <textarea className="min-h-20 w-full rounded-lg border border-slate-300 px-3 py-2" value={config.input_content}
            onChange={e => patch({ input_content: e.target.value })} placeholder="填写本次向被测 AI 提出的问题、指令或实际输入内容（例如音频语料的原文转写）" />
        </label>
        <label className="mt-3 block text-sm">
          <span className="mb-1 block font-medium text-slate-700">Expected Output · 预期结果</span>
          <textarea className="min-h-20 w-full rounded-lg border border-slate-300 px-3 py-2" value={config.expected_output_content}
            onChange={e => patch({ expected_output_content: e.target.value })} placeholder="填写希望被测 AI 最终产生的结果或质量要求" />
        </label>
      </div>

      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-semibold text-slate-900">实际结果字段</h3>
            <p className="mt-1 text-xs text-slate-500">第一版使用 UI Tree 读取控件。选择器可先按标签文本配置，最终需要用真实设备 UI Tree 校准。</p>
          </div>
          <span className="rounded-full bg-slate-100 px-2 py-1 text-xs text-slate-600">UI Tree</span>
        </div>
        {config.fields.map((field, index) => (
          <div key={field.key} className="mt-3 grid gap-2 rounded-lg border border-slate-200 p-3 md:grid-cols-[140px_1fr_1fr_auto]">
            <label className="text-xs text-slate-500">字段名称
              <input className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-sm" value={field.label}
                onChange={e => updateField(index, { label: e.target.value })} />
            </label>
            <label className="text-xs text-slate-500">字段 Key
              <input className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 font-mono text-sm" value={field.key}
                onChange={e => updateField(index, { key: e.target.value })} />
            </label>
            <label className="text-xs text-slate-500">UI Tree 选择器
              <input className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 font-mono text-sm" value={field.selector}
                onChange={e => updateField(index, { selector: e.target.value })} />
            </label>
            <label className="flex items-center gap-1 self-end pb-2 text-xs text-slate-600">
              <input type="checkbox" checked={field.required} onChange={e => updateField(index, { required: e.target.checked })} />必需
            </label>
          </div>
        ))}
        {config.result_kind !== 'translation_records' && (
          <button type="button" className="mt-3 rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-700 hover:bg-slate-50"
            onClick={() => patch({ fields: [...config.fields, { key: 'field_' + (config.fields.length + 1), label: '新字段', selector: '', required: true }] })}>
            + 添加字段
          </button>
        )}
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">记录识别策略</span>
            <select className="w-full rounded-lg border border-slate-300 px-3 py-2" value={config.record_identity}
              onChange={e => patch({ record_identity: e.target.value as ResultCaptureConfig['record_identity'] })}>
              <option value="new_since_baseline">与执行前基线比较（要求同一应用页面）</option>
              <option value="content_match">按 Input 内容匹配原文</option>
              <option value="latest">取 UI Tree 列表末尾一条（需确认列表顺序）</option>
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">采集完成等待（毫秒）</span>
            <input type="number" min={0} max={60000} className="w-full rounded-lg border border-slate-300 px-3 py-2"
              value={config.completion_wait_ms} onChange={e => patch({ completion_wait_ms: Number(e.target.value) })} />
          </label>
        </div>
        {config.record_identity === 'new_since_baseline' && (
          <p className="mt-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-800">注意：新增记录识别要求执行前基线与采集页面属于同一个应用页面（package/activity）。如果任务开始页和结束后的历史记录页不同，采集导航不会自动补建同页面基线；建议使用「按 Input 内容匹配」。「列表末尾一条」也必须先确认 APP 的列表排序。</p>
        )}
      </div>

      {saveError && <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800">{saveError}</div>}
      <div className="flex items-center justify-between">
        <p className="text-xs text-slate-500">保存后只影响之后新创建的任务，不会改写已执行任务的配置快照。</p>
        <button type="button" disabled={save.isPending} onClick={() => save.mutate()}
          className="rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
          {save.isPending ? '保存中…' : '保存结果采集配置'}
        </button>
      </div>
    </div>
  )
}
