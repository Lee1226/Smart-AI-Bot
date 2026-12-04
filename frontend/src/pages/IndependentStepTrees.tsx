import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { fetchSuites, fetchDevices, runIndependentTree, runIndependentTreeNode, type Suite } from '../lib/api'
import StepTreeEditor from '../components/StepTreeEditor'
import { useExecutionModels } from '../components/ExecutionModelSelect'

export default function IndependentStepTrees() {
  const navigate = useNavigate()
  const [selectedId, setSelectedId] = useState('')
  const [search, setSearch] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [modelId, setModelId] = useState('')
  const [maxSteps, setMaxSteps] = useState(20)
  const { data: suitePage, isLoading } = useQuery({
    queryKey: ['suites', 'suite-step-tree', search],
    queryFn: () => fetchSuites({ q: search || undefined, page: 1, page_size: 100 }),
  })
  const suites = suitePage?.items ?? []
  const selectedSuite = suites.find((suite: Suite) => suite.id === selectedId)
  const { data: devices = [] } = useQuery({ queryKey: ['devices'], queryFn: fetchDevices, refetchInterval: 5000 })
  const { models } = useExecutionModels()
  const onlineDevices = devices.filter(device => device.status === 'online')
  const selectedModel = models.find(model => model.id === modelId)

  useEffect(() => {
    if (!suites.length) { setSelectedId(''); return }
    if (!suites.some((suite: Suite) => suite.id === selectedId)) setSelectedId(suites[0].id)
  }, [suites, selectedId])

  const runMutate = (nodeId?: string) => {
    const payload = { tree_id: selectedId, device_id: deviceId, model_id: modelId, max_steps: maxSteps }
    const request = nodeId ? runIndependentTreeNode({ ...payload, node_id: nodeId }) : runIndependentTree(payload)
    request.then(run => navigate(`/runs/${run.id}`)).catch((error: unknown) => {
      const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
      alert(`套件级步骤树执行启动失败：${message}`)
    })
  }

  return (
    <div className="mx-auto max-w-[1500px] space-y-5">
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <h1 className="text-xl font-bold text-slate-900">套件级步骤树</h1>
        <p className="mt-1 text-sm text-slate-500">选择一个用例套件，独立管理其多根节点步骤树。此处不包含测试用例步骤树和执行流程。</p>
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索用例套件名称"
          className="mt-4 w-full max-w-md rounded-lg border border-slate-200 px-3 py-2 text-sm" />
      </div>
      <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
        <aside className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="mb-2 flex items-center justify-between px-1">
            <h2 className="text-sm font-semibold text-slate-800">用例套件</h2>
            <span className="text-xs text-slate-400">{suitePage?.total ?? suites.length} 个</span>
          </div>
          {isLoading && <p className="p-3 text-sm text-slate-400">加载中…</p>}
          {!isLoading && suites.length === 0 && <p className="p-3 text-sm text-slate-400">没有找到用例套件</p>}
          <div className="space-y-1">
            {suites.map((suite: Suite) => (
              <button key={suite.id} onClick={() => setSelectedId(suite.id)}
                className={`w-full rounded-lg border px-3 py-3 text-left ${selectedId === suite.id ? 'border-blue-300 bg-blue-50' : 'border-transparent hover:bg-slate-50'}`}>
                <span className="block truncate text-sm font-medium text-slate-800">{suite.name}</span>
                <span className="mt-1 block text-xs text-slate-400">{suite.case_count} 个测试用例</span>
              </button>
            ))}
          </div>
        </aside>
        <section className="min-w-0 space-y-4">
          {!selectedSuite && !isLoading && <div className="rounded-xl border border-dashed border-slate-300 bg-white py-16 text-center text-sm text-slate-400">请先选择一个用例套件</div>}
          {selectedSuite && <>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
              <div className="min-w-0">
                <h2 className="truncate text-base font-semibold text-slate-900">{selectedSuite.name}</h2>
                <p className="mt-1 text-xs text-slate-400">套件级步骤树 · 多根节点模式 · 根节点按顺序执行</p>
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
            <StepTreeEditor suiteId={selectedSuite.id} caseId="" onRunNode={nodeId => runMutate(nodeId)} />
          </>}
        </section>
      </div>
    </div>
  )
}
