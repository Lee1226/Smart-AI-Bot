import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { fetchSuite, fetchDevices, runIndependentTree, runIndependentTreeNode } from '../lib/api'
import StepTreeEditor from '../components/StepTreeEditor'
import { useExecutionModels } from '../components/ExecutionModelSelect'
import { useState } from 'react'

export default function IndependentStepTrees() {
  const { suiteId = '' } = useParams()
  const navigate = useNavigate()
  const [deviceId, setDeviceId] = useState('')
  const [modelId, setModelId] = useState('')
  const [maxSteps, setMaxSteps] = useState(20)
  const { data: suite, isLoading } = useQuery({
    queryKey: ['suite', suiteId],
    queryFn: () => fetchSuite(suiteId),
    enabled: !!suiteId,
  })
  const { data: devices = [] } = useQuery({ queryKey: ['devices'], queryFn: fetchDevices, refetchInterval: 5000 })
  const { models } = useExecutionModels()
  const onlineDevices = devices.filter(device => device.status === 'online')
  const selectedModel = models.find(model => model.id === modelId)

  const runMutate = (nodeId?: string) => {
    const payload = { tree_id: suiteId, device_id: deviceId, model_id: modelId, max_steps: maxSteps }
    const request = nodeId ? runIndependentTreeNode({ ...payload, node_id: nodeId }) : runIndependentTree(payload)
    request.then(run => navigate(`/runs/${run.id}`)).catch((error: unknown) => {
      const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
      alert(`步骤树套件执行启动失败：${message}`)
    })
  }

  if (isLoading) return <div className="p-8 text-sm text-slate-500">正在加载步骤树套件…</div>
  if (!suite) return <div className="rounded-xl border border-rose-200 bg-white p-8 text-sm text-rose-600">步骤树套件不存在或无权访问。</div>
  if (suite.source_format !== 'independent_tree') return <div className="rounded-xl border border-amber-200 bg-white p-8 text-sm text-amber-700">该套件不是步骤树套件，请从用例套件列表进入正确的编辑入口。</div>

  return (
    <div className="mx-auto max-w-[1500px] space-y-5">
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <button onClick={() => navigate('/suites')} className="mb-2 text-sm text-blue-600 hover:underline">← 返回用例套件</button>
            <h1 className="text-xl font-bold text-slate-900">{suite.name}</h1>
            <p className="mt-1 text-sm text-slate-500">步骤树套件 · 原始多根节点模式。根节点按顺序执行，支持单独执行任意节点。</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select value={deviceId} onChange={e => setDeviceId(e.target.value)} className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
              <option value="">选择设备</option>
              {onlineDevices.map(device => <option key={device.id} value={device.id}>{device.name}</option>)}
            </select>
            <select value={modelId} onChange={e => setModelId(e.target.value)} className="max-w-[220px] rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
              <option value="">选择执行模型</option>
              {models.map(model => <option key={model.id} value={model.id}>{model.model_name}</option>)}
            </select>
            <input type="number" min={1} max={100} value={maxSteps} onChange={e => setMaxSteps(Number(e.target.value))} title="最大执行步数" className="w-20 rounded-lg border border-slate-200 px-2 py-2 text-sm" />
            <button onClick={() => runMutate()} disabled={!deviceId || !selectedModel}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">▶ 执行整棵树</button>
          </div>
        </div>
      </div>
      <StepTreeEditor suiteId={suiteId} caseId="" onRunNode={nodeId => runMutate(nodeId)} />
    </div>
  )
}
