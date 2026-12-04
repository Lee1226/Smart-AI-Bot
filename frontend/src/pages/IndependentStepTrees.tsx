import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import {
  createIndependentTree, deleteIndependentTree, fetchIndependentTrees, renameIndependentTree, runIndependentTree,
  fetchDevices, runIndependentTreeNode, type IndependentStepTree,
} from '../lib/api'
import StepTreeEditor from '../components/StepTreeEditor'
import { useExecutionModels } from '../components/ExecutionModelSelect'

export default function IndependentStepTrees() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [selectedId, setSelectedId] = useState('')
  const [newName, setNewName] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [modelId, setModelId] = useState('')
  const [maxSteps, setMaxSteps] = useState(20)

  const { data: trees = [], isLoading } = useQuery({
    queryKey: ['independent-step-trees'],
    queryFn: fetchIndependentTrees,
  })
  const selectedTree = trees.find((tree: IndependentStepTree) => tree.id === selectedId)
  const { data: devices = [] } = useQuery({
    queryKey: ['devices'],
    queryFn: fetchDevices,
    refetchInterval: 5000,
  })
  const { models } = useExecutionModels()
  const onlineDevices = devices.filter(device => device.status === 'online')
  const selectedModel = models.find(model => model.id === modelId)

  useEffect(() => {
    if (!trees.length) {
      setSelectedId('')
      return
    }
    if (!trees.some((tree: IndependentStepTree) => tree.id === selectedId)) {
      setSelectedId(trees[0].id)
    }
  }, [trees, selectedId])

  const createMut = useMutation({
    mutationFn: () => createIndependentTree(newName.trim()),
    onSuccess: tree => {
      setNewName('')
      setSelectedId(tree.id)
      qc.invalidateQueries({ queryKey: ['independent-step-trees'] })
    },
    onError: (error: unknown) => {
      const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
      alert(message)
    },
  })
  const renameMut = useMutation({
    mutationFn: () => renameIndependentTree(selectedId, renameValue.trim()),
    onSuccess: () => {
      setRenaming(false)
      qc.invalidateQueries({ queryKey: ['independent-step-trees'] })
    },
    onError: (error: unknown) => {
      const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
      alert(message)
    },
  })
  const deleteMut = useMutation({
    mutationFn: () => deleteIndependentTree(selectedId),
    onSuccess: () => {
      setSelectedId('')
      qc.invalidateQueries({ queryKey: ['independent-step-trees'] })
    },
    onError: (error: unknown) => {
      const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
      alert(message)
    },
  })
  const runMut = useMutation({
    mutationFn: () => runIndependentTree({
      tree_id: selectedId,
      device_id: deviceId,
      model_id: modelId,
      max_steps: maxSteps,
    }),
    onSuccess: run => navigate(`/runs/${run.id}`),
    onError: (error: unknown) => {
      const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
      alert(`独立步骤树执行启动失败：${message}`)
    },
  })

  const runNodeMut = useMutation({
    mutationFn: (nodeId: string) => runIndependentTreeNode({
      tree_id: selectedId,
      node_id: nodeId,
      device_id: deviceId,
      model_id: modelId,
      max_steps: maxSteps,
    }),
    onSuccess: run => navigate(`/runs/${run.id}`),
    onError: (error: unknown) => {
      const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
      alert(`独立步骤树节点执行启动失败：${message}`)
    },
  })

  return (
    <div className="mx-auto max-w-[1500px] space-y-5">
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-slate-900">独立步骤树</h1>
            <p className="mt-1 text-sm text-slate-500">自由组织多个根节点，独立执行和管理，不关联测试用例及 AI 评分。</p>
          </div>
          <span className="rounded-full bg-blue-50 px-3 py-1 text-xs font-medium text-blue-700">多根节点模式</span>
        </div>
        <form className="mt-4 flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); if (newName.trim()) createMut.mutate() }}>
          <input
            value={newName}
            onChange={event => setNewName(event.target.value)}
            maxLength={120}
            placeholder="输入独立步骤树名称"
            className="min-w-[240px] flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-blue-400"
          />
          <button type="submit" disabled={!newName.trim() || createMut.isPending} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
            {createMut.isPending ? '创建中…' : '+ 新建步骤树'}
          </button>
        </form>
      </div>

      <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
        <aside className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="mb-2 flex items-center justify-between px-1">
            <h2 className="text-sm font-semibold text-slate-800">步骤树列表</h2>
            <span className="text-xs text-slate-400">{trees.length} 棵</span>
          </div>
          {isLoading && <p className="p-3 text-sm text-slate-400">加载中…</p>}
          {!isLoading && trees.length === 0 && <p className="p-3 text-sm text-slate-400">还没有独立步骤树</p>}
          <div className="space-y-1">
            {trees.map((tree: IndependentStepTree) => (
              <button key={tree.id} onClick={() => { setSelectedId(tree.id); setRenaming(false) }}
                className={`w-full rounded-lg border px-3 py-3 text-left transition ${selectedId === tree.id ? 'border-blue-300 bg-blue-50' : 'border-transparent hover:bg-slate-50'}`}>
                <span className="block truncate text-sm font-medium text-slate-800">{tree.name}</span>
                <span className="mt-1 block text-xs text-slate-400">{tree.node_count} 个节点 · {new Date(tree.created_at).toLocaleDateString()}</span>
              </button>
            ))}
          </div>
        </aside>

        <section className="min-w-0 space-y-4">
          {!selectedTree && !isLoading && (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white py-16 text-center text-sm text-slate-400">
              请先新建一棵独立步骤树
            </div>
          )}
          {selectedTree && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
                <div className="min-w-0 flex-1">
                  {renaming ? (
                    <form className="flex gap-2" onSubmit={event => { event.preventDefault(); if (renameValue.trim()) renameMut.mutate() }}>
                      <input autoFocus value={renameValue} onChange={event => setRenameValue(event.target.value)} maxLength={120} className="min-w-0 flex-1 rounded-lg border px-3 py-2 text-sm" />
                      <button type="submit" disabled={!renameValue.trim() || renameMut.isPending} className="rounded-lg bg-blue-600 px-3 py-2 text-xs text-white">保存</button>
                      <button type="button" onClick={() => setRenaming(false)} className="rounded-lg border px-3 py-2 text-xs">取消</button>
                    </form>
                  ) : (
                    <div className="flex items-center gap-2">
                      <h2 className="truncate text-base font-semibold text-slate-900">{selectedTree.name}</h2>
                      <button onClick={() => { setRenameValue(selectedTree.name); setRenaming(true) }} className="text-xs text-blue-700 hover:underline">重命名</button>
                      <button onClick={() => { if (confirm('确定删除这棵独立步骤树吗？已有执行记录的步骤树不能删除。')) deleteMut.mutate() }} disabled={deleteMut.isPending} className="text-xs text-rose-600 hover:underline disabled:opacity-50">删除</button>
                    </div>
                  )}
                  <p className="mt-1 text-xs text-slate-400">可创建多个根节点；拖动节点可调整父子层级。</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select value={deviceId} onChange={event => setDeviceId(event.target.value)} className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                    <option value="">选择设备</option>
                    {onlineDevices.map(device => <option key={device.id} value={device.id}>{device.name}</option>)}
                  </select>
                  <select value={modelId} onChange={event => setModelId(event.target.value)} className="max-w-[220px] rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                    <option value="">选择执行模型</option>
                    {models.map(model => <option key={model.id} value={model.id}>{model.model_name}</option>)}
                  </select>
                  <input type="number" min={1} max={100} value={maxSteps} onChange={event => setMaxSteps(Number(event.target.value))} title="最大执行步数" className="w-20 rounded-lg border border-slate-200 px-2 py-2 text-sm" />
                  <button onClick={() => runMut.mutate()} disabled={!deviceId || !selectedModel || runMut.isPending}
                    className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                    {runMut.isPending ? '启动中…' : '▶ 执行步骤树'}
                  </button>
                </div>
              </div>
              <StepTreeEditor suiteId={selectedTree.id} caseId="" onRunNode={nodeId => runNodeMut.mutate(nodeId)} />
            </>
          )}
        </section>
      </div>
    </div>
  )
}
