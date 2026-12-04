import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { fetchSuite, fetchDevices, runIndependentTree, runIndependentTreeNode } from '../lib/api'
import StepTreeEditor from '../components/StepTreeEditor'
import { ExecutionModelSelect, useExecutionModels } from '../components/ExecutionModelSelect'

export default function IndependentStepTrees() {
  const { suiteId = '' } = useParams()
  const navigate = useNavigate()
  const [deviceId, setDeviceId] = useState('')
  const [modelId, setModelId] = useState('')
  const [maxSteps, setMaxSteps] = useState(20)
  const [running, setRunning] = useState(false)

  const { data: suite, isLoading } = useQuery({
    queryKey: ['suite', suiteId],
    queryFn: () => fetchSuite(suiteId),
    enabled: !!suiteId,
  })
  const { data: devices = [] } = useQuery({
    queryKey: ['devices'],
    queryFn: fetchDevices,
    refetchInterval: 5000,
  })
  const { models } = useExecutionModels()
  const onlineDevices = devices.filter(device => device.status === 'online')
  const selectedModel = models.find(model => model.id === modelId)

  const runMutate = async (nodeId?: string) => {
    if (!deviceId) {
      alert('请先选择执行设备。')
      return
    }
    if (!selectedModel) {
      alert('请先选择执行模型。')
      return
    }

    setRunning(true)
    try {
      const payload = {
        tree_id: suiteId,
        device_id: deviceId,
        model_id: modelId,
        max_steps: maxSteps,
      }
      const run = nodeId
        ? await runIndependentTreeNode({ ...payload, node_id: nodeId })
        : await runIndependentTree(payload)
      navigate(`/runs/${run.id}`)
    } catch (error) {
      const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
      alert(`步骤树套件执行启动失败：${message}`)
    } finally {
      setRunning(false)
    }
  }

  if (isLoading) return <div className="p-8 text-sm text-slate-500">正在加载步骤树套件…</div>
  if (!suite) return <div className="rounded-xl border border-rose-200 bg-white p-8 text-sm text-rose-600">步骤树套件不存在或无权访问。</div>
  if (suite.source_format !== 'independent_tree') return <div className="rounded-xl border border-amber-200 bg-white p-8 text-sm text-amber-700">该套件不是步骤树套件，请从用例套件列表进入正确的编辑入口。</div>

  return (
    <div className="mx-auto max-w-[1500px] space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <button onClick={() => navigate('/suites')} className="mb-2 inline-flex items-center gap-2 text-sm font-medium text-blue-700 hover:underline">← 返回用例套件</button>
          <h1 className="text-xl font-bold text-slate-900">{suite.name}</h1>
          <p className="mt-1 text-sm text-slate-500">步骤树套件 · 原始多根节点模式</p>
        </div>
      </div>

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-500">
            步骤树：拖动节点调整层级，悬停节点可编辑，也可以运行单个节点或整棵树。
          </div>
          <StepTreeEditor suiteId={suiteId} caseId="" onRunNode={nodeId => runMutate(nodeId)} />
        </div>

        <div className="min-w-0 xl:sticky xl:top-5">
          <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_8px_28px_rgba(31,75,135,0.06)] sm:p-6">
            <div className="mb-5">
              <div className="mb-1 text-xs font-semibold uppercase tracking-[0.12em] text-blue-600">EXECUTION SETTINGS</div>
              <h2 className="text-lg font-semibold text-slate-900">开始运行</h2>
              <p className="mt-1 text-xs text-slate-500">配置设备与模型，启动整棵步骤树执行</p>
            </div>

            <label className="mb-1 block text-sm font-medium">设备</label>
            {onlineDevices.length === 0 ? (
              <p className="mb-3 text-sm text-red-500">无在线设备，请先连接设备。</p>
            ) : (
              <select
                className="mb-3 w-full rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2.5 text-sm text-slate-700 outline-none transition focus:border-blue-400 focus:bg-white focus:ring-4 focus:ring-blue-500/10"
                value={deviceId}
                onChange={event => setDeviceId(event.target.value)}
              >
                <option value="">— 选择设备 —</option>
                {onlineDevices.map(device => (
                  <option key={device.id} value={device.id}>
                    {device.name}{device.connection_type === 'hdc_bridge' ? ' · 鸿蒙' : device.connection_type === 'ios_bridge' ? ' · iOS' : ''}
                  </option>
                ))}
              </select>
            )}

            <div className="mb-3">
              <ExecutionModelSelect value={modelId} onChange={setModelId} disabled={running} />
            </div>

            <label className="mb-1 block text-sm font-medium">最大执行步数</label>
            <input
              type="number"
              min={1}
              max={100}
              className="mb-3 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
              value={maxSteps}
              onChange={event => setMaxSteps(Math.max(1, Math.min(100, Number(event.target.value) || 1)))}
            />

            <button
              className="w-full rounded-xl bg-gradient-to-r from-blue-600 to-blue-500 py-3 text-sm font-semibold text-white shadow-lg shadow-blue-500/20 transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={!deviceId || !selectedModel || running}
              onClick={() => runMutate()}
            >
              {running ? '启动中…' : '▶ 执行整棵树'}
            </button>
            <p className="mt-2 text-xs text-slate-500">单独执行某个节点：在左侧树中悬停节点，然后点击「运行」。</p>
          </div>
        </div>
      </div>
    </div>
  )
}
