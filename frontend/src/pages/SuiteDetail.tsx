import { useState, useEffect } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  fetchSuite, fetchDevices, fetchTrends, runTree, runNode, startRun,
  TrendPoint, fetchRuns, deleteRun, Run, setSuiteAppPackage, fetchProjects, setSuiteProject,
  fetchSuiteCases, createSuiteCase, renameSuiteCase, deleteSuiteCase, updateSuiteCase, SuiteCase,
} from '../lib/api'
import TestAccountSelect from '../components/TestAccountSelect'
import StepTreeEditor from '../components/StepTreeEditor'
import ExecutionPlanManager from '../components/ExecutionPlanManager'
import InputAssetsEditor from '../components/InputAssetsEditor'
import AISuiteImport, { SuiteOrganizationInfo } from '../components/AISuiteImport'
import { useT } from '../lib/i18n'
import { ExecutionModelSelect, useExecutionModels } from '../components/ExecutionModelSelect'

function SuiteProject({ suiteId, value, legacyPackage }: { suiteId: string; value: string; legacyPackage: string }) {
  const t = useT()
  const qc = useQueryClient()
  const { data: projects = [] } = useQuery({ queryKey: ['projects'], queryFn: fetchProjects })
  const mut = useMutation({
    mutationFn: (id: string) => setSuiteProject(suiteId, id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['suite', suiteId] }),
  })
  return <div className="flex items-center gap-2 text-xs">
    <label>{t('所属项目', 'Project')}</label>
    <select className="border rounded px-2 py-1" value={value} disabled={mut.isPending}
      onChange={e => mut.mutate(e.target.value)}>
      <option value="">{t('未关联项目', 'No project')}</option>
      {value && !projects.some(p => p.id === value) && <option value={value}>{t('项目不可用，请重新选择', 'Project unavailable')}</option>}
      {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
    {!value && <SuiteAppPackage suiteId={suiteId} value={legacyPackage} />}
    {mut.isError && <span className="text-red-500">{t('保存失败', 'Save failed')}</span>}
  </div>
}

function SuiteAppPackage({ suiteId, value }: { suiteId: string; value: string }) {
  const t = useT()
  const qc = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [pkg, setPkg] = useState(value)
  useEffect(() => setPkg(value), [value])
  const mut = useMutation({
    mutationFn: () => setSuiteAppPackage(suiteId, pkg.trim()),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['suite', suiteId] }); setEditing(false) },
  })
  if (editing) {
    return (
      <input
        autoFocus
        className="border rounded px-1.5 py-0.5 text-xs font-mono"
        placeholder="com.example.app"
        value={pkg}
        onChange={e => setPkg(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') mut.mutate(); if (e.key === 'Escape') setEditing(false) }}
        onBlur={() => mut.mutate()}
      />
    )
  }
  return (
    <button
      className="text-xs text-ink-faint hover:text-primary"
      onClick={() => setEditing(true)}
      title={t('旧版 Android 包名；多端测试请选择所属项目', 'Legacy Android package; select a project for multiple platforms')}
    >
      {t('目标应用', 'Target app')}: <span className="font-mono">{value || t('未设置', 'not set')}</span> ✎
    </button>
  )
}

function TrendChart({ trends }: { trends: TrendPoint[] }) {
  const tr = useT()
  const W = 640, H = 170
  const padL = 30, padR = 16, padT = 16, padB = 28
  const innerW = W - padL - padR, innerH = H - padT - padB
  const n = trends.length
  const xAt = (i: number) => padL + (n <= 1 ? innerW / 2 : (i / (n - 1)) * innerW)
  const yAt = (v: number) => padT + (1 - v / 100) * innerH

  const linePts = trends.map((t, i) => `${xAt(i)},${yAt(t.pass_rate)}`).join(' ')
  const areaPts = `${xAt(0)},${yAt(0)} ${linePts} ${xAt(n - 1)},${yAt(0)}`
  const latest = trends[n - 1]
  const dotColor = (v: number) => (v === 100 ? '#22c55e' : v >= 70 ? '#3b82f6' : '#ef4444')
  // Show ~6 date labels max to avoid crowding.
  const labelEvery = Math.max(1, Math.ceil(n / 6))

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" style={{ height: 180 }}>
      <defs>
        <linearGradient id="trendFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#3b82f6" stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* Horizontal gridlines + y-axis labels */}
      {[0, 25, 50, 75, 100].map(v => (
        <g key={v}>
          <line x1={padL} y1={yAt(v)} x2={W - padR} y2={yAt(v)}
                stroke="#eceef1" strokeWidth="1" strokeDasharray={v === 0 ? undefined : '3 4'} />
          <text x={padL - 6} y={yAt(v) + 3} fontSize="9" textAnchor="end" fill="#9aa3af">{v}</text>
        </g>
      ))}
      <polygon points={areaPts} fill="url(#trendFill)" />
      <polyline points={linePts} fill="none" stroke="#3b82f6" strokeWidth="2"
                strokeLinejoin="round" strokeLinecap="round" />
      {trends.map((t, i) => (
        <g key={t.run_id}>
          <circle cx={xAt(i)} cy={yAt(t.pass_rate)} r={i === n - 1 ? 4.5 : 3}
                  fill={dotColor(t.pass_rate)} stroke="#fff" strokeWidth="1.5">
            <title>
              {`${new Date(t.created_at).toLocaleString()}\n${t.model || t.provider}\n${tr('通过', 'Pass')} ${t.passed}/${t.total} · ${tr('失败', 'Fail')} ${t.failed} · ${tr('错误', 'Error')} ${t.errored} (${t.pass_rate}%)`}
            </title>
          </circle>
          {(i === n - 1 || i % labelEvery === 0) && (
            <text x={xAt(i)} y={H - 9} fontSize="8.5" textAnchor="middle" fill="#9aa3af">
              {new Date(t.created_at).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })}
            </text>
          )}
        </g>
      ))}
      {/* Latest value badge */}
      <text x={xAt(n - 1)} y={yAt(latest.pass_rate) - 9} fontSize="11" fontWeight="600"
            textAnchor="middle" fill={dotColor(latest.pass_rate)}>
        {latest.pass_rate.toFixed(0)}%
      </text>
    </svg>
  )
}

// ── Per-suite run history ────────────────────────────────────────────────────

const RUN_STATUS_STYLE: Record<string, string> = {
  done: 'bg-green-100 text-green-700',
  running: 'bg-primary-soft text-primary-deep',
  pending: 'bg-yellow-50 text-yellow-600',
  error: 'bg-orange-100 text-orange-700',
  cancelled: 'bg-gray-100 text-gray-500',
}
const RUN_TERMINAL = new Set(['done', 'error', 'cancelled'])

function SuiteRuns({ suiteId }: { suiteId: string }) {
  const t = useT()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { data: runs = [] } = useQuery({
    queryKey: ['runs', suiteId],
    queryFn: () => fetchRuns(suiteId),
    refetchInterval: q => ((q.state.data ?? []) as Run[]).some(r => !RUN_TERMINAL.has(r.status)) ? 3000 : false,
  })
  const del = useMutation({
    mutationFn: (id: string) => deleteRun(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['runs', suiteId] })
      qc.invalidateQueries({ queryKey: ['runs'] })            // global Runs page
      qc.invalidateQueries({ queryKey: ['trends', suiteId] }) // trend reflects deletions
      qc.invalidateQueries({ queryKey: ['case-results', suiteId] })
    },
  })

  if (runs.length === 0) return null

  return (
    <div className="mt-6 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink-secondary">{t('运行历史', 'Run history')}</h2>
        <span className="text-xs text-ink-faint">{runs.length} {t('次 · 删除整次运行会一并清掉它的用例结果与记忆', 'runs · deleting a whole run also clears its case results and memory')}</span>
      </div>
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        {runs.map((r, i) => (
          <div key={r.id} className={`flex items-center gap-3 px-4 py-2.5 hover:bg-gray-50 group ${i > 0 ? 'border-t' : ''}`}>
            <button className="flex-1 min-w-0 text-left" onClick={() => navigate(`/runs/${r.id}`)}>
              <div className="flex items-center gap-2 flex-wrap">
                <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${RUN_STATUS_STYLE[r.status] || 'bg-gray-100 text-gray-500'}`}>
                  {r.status}
                </span>
                {!RUN_TERMINAL.has(r.status) && <span className="text-primary animate-pulse text-xs">●</span>}
                <span className="text-xs text-ink-faint">{new Date(r.created_at).toLocaleString()}</span>
                <span className="text-xs text-ink-faint font-mono truncate">{r.model}</span>
              </div>
              <div className="flex gap-3 mt-0.5 text-xs">
                <span className="text-ok">{r.passed} {t('通过', 'pass')}</span>
                <span className="text-red-600">{r.failed} {t('失败', 'fail')}</span>
                {r.errored > 0 && <span className="text-orange-600">{r.errored} {t('错误', 'error')}</span>}
                {r.skipped > 0 && <span className="text-gray-500">{r.skipped} {t('跳过', 'skip')}</span>}
                <span className="text-ink-faint">/ {r.total}</span>
                {r.total_tokens > 0 && <span className="text-primary">{(r.total_tokens / 1000).toFixed(1)}k tok</span>}
              </div>
            </button>
            <button
              className="flex-shrink-0 rounded-lg border border-rose-200 px-2.5 py-1.5 text-xs text-rose-600 opacity-0 transition hover:bg-rose-50 group-hover:opacity-100 disabled:opacity-40"
              disabled={del.isPending}
              onClick={() => { if (confirm(t('删除整次运行记录？该次运行的所有用例结果和由它产生的记忆都会一并删除。', 'Delete this entire run? All its case results and the memory it produced will be deleted too.'))) del.mutate(r.id) }}
              title={t('删除整次运行（含其用例结果 + 派生记忆）', 'Delete the entire run (including its case results + derived memory)')}
            >
              🗑 {t('删除', 'Delete')}
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

// ── Main page ────────────────────────────────────────────────────────────────

export default function SuiteDetail() {
  const t = useT()
  const { suiteId } = useParams<{ suiteId: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  const [deviceId, setDeviceId] = useState('')
  const [testAccountId, setTestAccountId] = useState('')
  const [modelId, setModelId] = useState('')
  const [maxSteps, setMaxSteps] = useState(20)
  const [mode, setMode] = useState<'ai' | 'replay'>('ai')
  const [configView, setConfigView] = useState<'overview' | 'tree' | 'flow' | 'inputs' | 'reference'>('overview')
  const [selectedCaseId, setSelectedCaseId] = useState('')
  const [caseNameDialog, setCaseNameDialog] = useState<'create' | 'rename' | null>(null)
  const [caseNameDraft, setCaseNameDraft] = useState('')
  const [editingCaseId, setEditingCaseId] = useState('')
  const [caseNameSaving, setCaseNameSaving] = useState(false)
  const [referenceAnswerDraft, setReferenceAnswerDraft] = useState('')
  const { data: suite } = useQuery({ queryKey: ['suite', suiteId], queryFn: () => fetchSuite(suiteId!) })
  const { data: cases = [] } = useQuery({
    queryKey: ['suite-cases', suiteId],
    queryFn: () => fetchSuiteCases(suiteId!),
    enabled: !!suiteId,
  })
  useEffect(() => {
    if (!cases.length) { setSelectedCaseId(''); return }
    if (!cases.some(item => item.id === selectedCaseId)) setSelectedCaseId(cases[0].id)
  }, [cases, selectedCaseId])
  const selectedCase = cases.find(item => item.id === selectedCaseId)
  useEffect(() => {
    setReferenceAnswerDraft(selectedCase?.reference_answer || '')
  }, [selectedCase?.id, selectedCase?.reference_answer])
  const inputConfigMut = useMutation({
    mutationFn: (inputConfigJson: string) => {
      if (!selectedCase) throw new Error('请先选择测试用例')
      return updateSuiteCase(suiteId!, selectedCase.id, {
        name: selectedCase.name,
        path: selectedCase.path,
        expected: selectedCase.expected,
        reference_answer: selectedCase.reference_answer || '',
        input_config_json: inputConfigJson,
        parameters: selectedCase.parameters || '',
        checkpoints: selectedCase.checkpoints || '',
        loop_task: selectedCase.loop_task,
      })
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['suite-cases', suiteId] }),
    onError: (error: unknown) => {
      const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
      alert('输入素材配置保存失败：' + message)
    },
  })
  const referenceAnswerMut = useMutation({
    mutationFn: () => {
      if (!selectedCase) throw new Error('请先选择测试用例')
      return updateSuiteCase(suiteId!, selectedCase.id, {
        name: selectedCase.name,
        path: selectedCase.path,
        expected: selectedCase.expected,
        reference_answer: referenceAnswerDraft.trim(),
        input_config_json: selectedCase.input_config_json || '{"version":1,"items":[]}',
        parameters: selectedCase.parameters || '',
        checkpoints: selectedCase.checkpoints || '',
        loop_task: selectedCase.loop_task,
      })
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['suite-cases', suiteId] })
      setConfigView('overview')
    },
    onError: (error: unknown) => {
      const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
      alert('参考答案保存失败：' + message)
    },
  })
  const { data: devices = [] } = useQuery({ queryKey: ['devices'], queryFn: fetchDevices, refetchInterval: 5000 })
  const { models } = useExecutionModels()
  const selectedModel = models.find(item => item.id === modelId)

  const { data: trends = [] } = useQuery({
    queryKey: ['trends', suiteId],
    queryFn: () => fetchTrends(suiteId!),
    enabled: !!suiteId,
  })

  const onlineDevices = devices.filter(d => d.status === 'online')

   const treeRunMut = useMutation({
    mutationFn: () => runTree({ suite_id: suiteId!, test_case_id: selectedCaseId, device_id: deviceId, provider: selectedModel?.provider || '', model: selectedModel?.model_name || '', model_id: modelId, max_steps: maxSteps, test_account_id: testAccountId }),
    onSuccess: run => navigate(`/runs/${run.id}`),
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(e)
      alert(`${t('步骤树运行启动失败', 'Failed to start step-tree run')}: ${msg}`)
    },
  })

  const nodeRunMut = useMutation({
    mutationFn: (nodeId: string) => runNode({ suite_id: suiteId!, test_case_id: selectedCaseId, device_id: deviceId, node_id: nodeId, provider: selectedModel?.provider || '', model: selectedModel?.model_name || '', model_id: modelId, max_steps: maxSteps, test_account_id: testAccountId }),
    onSuccess: run => navigate(`/runs/${run.id}`),
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(e)
      alert(`${t('节点运行启动失败', 'Failed to start node run')}: ${msg}`)
    },
  })
  const onRunNode = (nodeId: string) => {
    if (!selectedCaseId) { alert(t('请先选择测试用例', 'Please select a test case first')); return }
    if (!deviceId) { alert(t('请先在右侧选择设备', 'Please select a device on the right first')); return }
    if (!selectedModel) { alert(t('请先选择模型仓库中的执行模型', 'Please select an execution model first')); return }
    nodeRunMut.mutate(nodeId)
  }

  // Deterministic replay run — executes recorded actions verbatim (no per-step AI).
  const replayRunMut = useMutation({
    mutationFn: () => startRun({ suite_id: suiteId!, device_id: deviceId, provider: selectedModel?.provider || '', model: selectedModel?.model_name || '', model_id: modelId, max_steps: maxSteps, mode: 'replay' }),
    onSuccess: run => navigate(`/runs/${run.id}`),
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(e)
      alert(`${t('回放启动失败', 'Failed to start replay')}: ${msg}`)
    },
  })

  return (
    <div className="mx-auto max-w-[1600px] space-y-6">
      <button className="inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm font-medium text-blue-600 transition hover:bg-blue-50" onClick={() => navigate('/suites')}>
        ← {t('返回套件列表', 'Back to suite list')}
      </button>

      <div className={`grid items-start gap-6 ${configView === 'tree' ? 'xl:grid-cols-[minmax(0,1fr)_340px]' : 'grid-cols-1'}`}>
        {/* Left: test case list */}
        <div className="min-w-0 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_6px_22px_rgba(31,75,135,0.04)]">
            <div className="flex items-center gap-3">
              <h1 className="text-xl font-bold tracking-tight text-slate-900 sm:text-xl">{(suite?.name || '').replace(/\.xmind$/i, '')}</h1>
            </div>
            <AISuiteImport suiteId={suiteId!} />
          </div>
          <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-slate-200/80 bg-white px-5 py-3 shadow-[0_6px_22px_rgba(31,75,135,0.04)]">
            <SuiteProject suiteId={suiteId!} value={suite?.project_id || ''} legacyPackage={suite?.app_package || ''} />
          </div>

          {suite?.source_format === 'ai_organized' && <SuiteOrganizationInfo suiteId={suiteId!} />}

          <div className="grid items-start gap-5 xl:grid-cols-[260px_minmax(0,1fr)]">
          {
            <section className="rounded-xl border border-slate-200 bg-white p-3 xl:sticky xl:top-4">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-800">{t('测试用例', 'Test cases')} · {cases.length}</h2>
                <button className="rounded-lg border border-blue-200 px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50"
                  onClick={() => {
                    setCaseNameDraft('')
                    setEditingCaseId('')
                    setCaseNameDialog('create')
                  }}>{t('+ 新增测试用例', '+ Add test case')}</button>
              </div>
              {cases.length === 0 ? <p className="py-4 text-center text-sm text-slate-400">{t('该套件还没有测试用例，请先新增一个。', 'This suite has no test cases yet. Add one to begin.')}</p> : (
                <div className="flex max-h-[360px] flex-col gap-1.5 overflow-y-auto pr-1">
                  {cases.map((item: SuiteCase, index: number) => <div key={item.id}
                    className={`group flex items-center justify-between gap-2 overflow-hidden rounded-lg border text-xs ${selectedCaseId === item.id ? 'border-blue-500 bg-blue-50 text-blue-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
                    <button onClick={() => setSelectedCaseId(item.id)} className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left">
                      <span className="w-5 shrink-0 text-center text-[11px] text-slate-400">{index + 1}</span>
                      <span className="min-w-0 truncate font-medium">{item.name || item.path || t('未命名用例', 'Untitled case')}</span>
                    </button>
                    <button type="button" title={t('修改用例名称', 'Rename test case')}
                      className="border-l border-slate-200 px-2.5 py-2 text-slate-400 transition hover:bg-white hover:text-blue-700"
                      onClick={() => {
                        setCaseNameDraft(item.name || item.path || '')
                        setEditingCaseId(item.id)
                        setCaseNameDialog('rename')
                      }}>✎</button>
                    <button type="button" title={t('删除测试用例', 'Delete test case')}
                      className="border-l border-slate-200 px-2.5 py-2 text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                      onClick={async () => {
                        const caseName = item.name || item.path || t('未命名用例', 'Untitled case')
                        if (!window.confirm(t(`确定删除测试用例“${caseName}”吗？步骤树、执行流程和评分配置将一并删除，但历史任务及评分记录会保留。`, `Delete test case “${caseName}”? Its step tree, execution flow and rating bindings will be deleted, while historical runs and rating records are retained.`))) return
                        try {
                          await deleteSuiteCase(suiteId!, item.id)
                          if (selectedCaseId === item.id) {
                            const remaining = cases.filter((entry: SuiteCase) => entry.id !== item.id)
                            setSelectedCaseId(remaining[0]?.id || '')
                          }
                          await Promise.all([
                            queryClient.invalidateQueries({ queryKey: ['suite-cases', suiteId] }),
                            queryClient.invalidateQueries({ queryKey: ['case-rating-config-list'] }),
                            queryClient.invalidateQueries({ queryKey: ['trends', suiteId] }),
                          ])
                        } catch (error) {
                          const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
                          alert(message)
                        }
                      }}>×</button>
                  </div>)}
                </div>
              )}
            </section>
          }
          {selectedCase && (configView === 'overview' ? (
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
              <button type="button" onClick={() => setConfigView('tree')} className="group rounded-2xl border border-slate-200 bg-white p-5 text-left shadow-sm transition hover:border-blue-300 hover:shadow-md">
                <div className="mb-3 flex items-center justify-between">
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-50 text-blue-700">⑂</span>
                  <span className="text-xs text-slate-400">{t('独立配置', 'Independent configuration')} ↗</span>
                </div>
                <h2 className="text-base font-semibold text-slate-900">{t('步骤树', 'Step tree')}</h2>
                <p className="mt-1 text-sm text-slate-500">{t('定义 AI 自主探索的测试目标、执行路径与分支。', 'Define AI-driven test goals, paths, and branches.')}</p>
                <span className="mt-4 inline-flex text-sm font-medium text-blue-700">{t('进入步骤树配置', 'Configure step tree')} →</span>
              </button>
              <button type="button" onClick={() => setConfigView('inputs')} className="group rounded-2xl border border-slate-200 bg-white p-5 text-left shadow-sm transition hover:border-blue-300 hover:shadow-md">
                <div className="mb-3 flex items-center justify-between">
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700">♫</span>
                  <span className="text-xs text-slate-400">{t('独立配置', 'Independent configuration')} ↗</span>
                </div>
                <h2 className="text-base font-semibold text-slate-900">{t('输入素材', 'Input assets')}</h2>
                <p className="mt-1 text-sm text-slate-500">{t('指定本用例的任务指令与待处理内容，引用语料库中的素材。', 'Specify task instructions and content to process using corpus assets.')}</p>
                <span className="mt-4 inline-flex text-sm font-medium text-blue-700">{t('配置输入素材', 'Configure input assets')} →</span>
              </button>
              <button type="button" onClick={() => { setReferenceAnswerDraft(selectedCase.reference_answer || ''); setConfigView('reference') }} className="group rounded-2xl border border-slate-200 bg-white p-5 text-left shadow-sm transition hover:border-blue-300 hover:shadow-md">
                <div className="mb-3 flex items-center justify-between">
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-50 text-amber-700">Aa</span>
                  <span className="text-xs text-slate-400">{t('可选配置', 'Optional')}</span>
                </div>
                <h2 className="text-base font-semibold text-slate-900">{t('参考答案', 'Reference answer')}</h2>
                <p className="mt-1 text-sm text-slate-500">{selectedCase.reference_answer ? t('已配置：', 'Configured: ') + selectedCase.reference_answer : t('仅在存在明确标准答案时填写，供 AI 评测辅助比对。', 'Only provide when a definite reference exists; used as supporting evaluation evidence.')}</p>
                <span className="mt-4 inline-flex text-sm font-medium text-blue-700">{selectedCase.reference_answer ? t('查看 / 编辑参考答案', 'View / edit reference answer') : t('配置参考答案', 'Configure reference answer')} →</span>
              </button>
              <button type="button" onClick={() => setConfigView('flow')} className="group rounded-2xl border border-slate-200 bg-white p-5 text-left shadow-sm transition hover:border-blue-300 hover:shadow-md">
                <div className="mb-3 flex items-center justify-between">
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-50 text-sky-700">⇢</span>
                  <span className="text-xs text-slate-400">{t('独立配置', 'Independent configuration')} ↗</span>
                </div>
                <h2 className="text-base font-semibold text-slate-900">{t('执行流程', 'Execution flow')}</h2>
                <p className="mt-1 text-sm text-slate-500">{t('编排确定性操作与 AI 步骤，例如启动应用、设备操作和播放音频。', 'Orchestrate deterministic actions and AI steps, such as app launch, device actions, and audio playback.')}</p>
                <span className="mt-4 inline-flex text-sm font-medium text-blue-700">{t('进入执行流程配置', 'Configure execution flow')} →</span>
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              <button type="button" onClick={() => setConfigView('overview')} className="inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm font-medium text-blue-700 hover:bg-blue-50">
                ← {t('返回配置总览', 'Back to configuration overview')}
              </button>
              {configView === 'tree' ? (
                <>
                  <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-500">
                    {t('步骤树：拖动节点调整层级，悬停节点可编辑，也可以运行单个节点或整棵树。', 'Step tree: drag nodes to change hierarchy, edit on hover, or run a node or the whole tree.')}
                  </div>
                  <StepTreeEditor suiteId={suiteId!} caseId={selectedCase.id} onRunNode={onRunNode} />
                </>
              ) : configView === 'inputs' ? (
                <InputAssetsEditor
                  value={selectedCase.input_config_json || '{"version":1,"items":[]}' }
                  saving={inputConfigMut.isPending}
                  onSave={json => inputConfigMut.mutate(json)}
                />
              ) : configView === 'reference' ? (
                <section className="rounded-xl border border-slate-200 bg-white p-5">
                  <div className="mb-4">
                    <h2 className="text-base font-semibold text-slate-900">{t('参考答案（可选）', 'Reference answer (optional)')}</h2>
                    <p className="mt-1 text-sm leading-6 text-slate-500">{t('仅在有明确标准答案时填写。参考答案用于辅助比对，不要求实际输出逐字一致；留空表示本用例没有预设参考答案。', 'Only fill this in when a definite reference exists. It is supporting evidence, not an exact-match requirement. Leave blank when no reference is available.')}</p>
                  </div>
                  <textarea
                    value={referenceAnswerDraft}
                    onChange={event => setReferenceAnswerDraft(event.target.value)}
                    maxLength={20000}
                    rows={8}
                    placeholder={t('请输入可选参考答案……', 'Enter an optional reference answer…')}
                    className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2.5 text-sm leading-6 text-slate-700 outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                  />
                  <div className="mt-2 flex items-center justify-between text-xs text-slate-400">
                    <span>{t('最多 20000 个字符', 'Up to 20,000 characters')}</span>
                    <span>{referenceAnswerDraft.length.toLocaleString()} / 20000</span>
                  </div>
                  <div className="mt-4 flex flex-wrap justify-end gap-2">
                    <button type="button" onClick={() => { setReferenceAnswerDraft(selectedCase.reference_answer || ''); setConfigView('overview') }} disabled={referenceAnswerMut.isPending}
                      className="rounded-lg border border-slate-200 px-4 py-2 text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50">{t('取消', 'Cancel')}</button>
                    <button type="button" onClick={() => referenceAnswerMut.mutate()} disabled={referenceAnswerMut.isPending || referenceAnswerDraft.length > 20000}
                      className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50">{referenceAnswerMut.isPending ? t('保存中…', 'Saving…') : t('保存参考答案', 'Save reference answer')}</button>
                  </div>
                </section>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3">
                    <label className="text-sm font-medium text-slate-700">{t('执行设备', 'Execution device')}</label>
                    <select className="min-w-[220px] rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" value={deviceId} onChange={e => setDeviceId(e.target.value)}>
                      <option value="">{t('选择设备', 'Select device')}</option>
                      {onlineDevices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                    </select>
                  </div>
                  {suite && <ExecutionPlanManager caseId={selectedCase.id} expectedResult={selectedCase.expected || ''} platform={devices.find(d => d.id === deviceId)?.platform || 'android'} device={devices.find(d => d.id === deviceId) || null} />}
                </>
              )}
            </div>
          ))}
          </div>

          {/* Pass rate trend chart */}
          {trends.length >= 2 && (
            <div className="mt-6 rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_6px_22px_rgba(31,75,135,0.04)]">
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold text-ink-secondary">{t('通过率趋势', 'Pass-rate trend')}</h2>
                <span className="text-xs text-ink-faint">
                  {t('最近', 'last')} {trends.length} {t('次 · 最新', 'runs · latest')} {trends[trends.length - 1].pass_rate.toFixed(0)}%
                </span>
              </div>
              <div className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
                <TrendChart trends={trends} />
              </div>
            </div>
          )}

          {/* Run history for this suite — open one, or delete a whole run */}
          <SuiteRuns suiteId={suiteId!} />
        </div>

        {configView === 'tree' && <>
        {/* Right: step-tree run config */}
        <div className="min-w-0 xl:sticky xl:top-5">
          <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_8px_28px_rgba(31,75,135,0.06)] sm:p-6">
            <div className="mb-5"><div className="mb-1 text-xs font-semibold uppercase tracking-[0.12em] text-blue-600">EXECUTION SETTINGS</div><h2 className="text-lg font-semibold text-slate-900">{t('开始运行', 'Start run')}</h2><p className="mt-1 text-xs text-slate-500">{t('配置设备与模型，启动整棵步骤树执行', 'Configure device and model to run the full step tree')}</p></div>

            <label className="block text-sm font-medium mb-1">{t('设备', 'Device')}</label>
            {onlineDevices.length === 0 ? (
              <p className="text-sm text-red-500 mb-3">{t('无在线设备，请先连接设备。', 'No online devices. Please connect a device first.')}</p>
            ) : (
              <select
                className="mb-3 w-full rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2.5 text-sm text-slate-700 outline-none transition focus:border-blue-400 focus:bg-white focus:ring-4 focus:ring-blue-500/10"
                value={deviceId}
                onChange={e => setDeviceId(e.target.value)}
              >
                <option value="">{t('— 选择设备 —', '— Select device —')}</option>
                {onlineDevices.map(d => (
                  <option key={d.id} value={d.id}>{d.name}{d.connection_type === 'hdc_bridge' ? ' · 鸿蒙' : d.connection_type === 'ios_bridge' ? ' · iOS' : ''}</option>
                ))}
              </select>
            )}

            <div className="mb-3"><TestAccountSelect projectId={suite?.project_id} value={testAccountId} onChange={setTestAccountId} platform={devices.find(d => d.id === deviceId)?.platform} /></div>
            <div className="mb-3">
              <ExecutionModelSelect value={modelId} onChange={setModelId} disabled={treeRunMut.isPending || replayRunMut.isPending || nodeRunMut.isPending} />
            </div>

            <label className="block text-sm font-medium mb-1">{t('每条用例最大步数', 'Max steps per case')}</label>
            <input
              type="number"
              className="w-full border rounded px-2 py-1.5 text-sm mb-3"
              value={maxSteps}
              onChange={e => setMaxSteps(parseInt(e.target.value) || 20)}
              min={5}
              max={100}
            />

            {/* Run mode — only recorded suites support replay */}
            {suite?.source_format === 'recorded' && (
              <>
                <label className="block text-sm font-medium mb-1">{t('运行模式', 'Run mode')}</label>
                <div className="flex gap-2 mb-3">
                  <button
                    type="button"
                    className={`flex-1 rounded-xl border px-3 py-2.5 text-sm font-medium transition ${mode === 'ai' ? 'border-blue-600 bg-blue-600 text-white shadow-sm' : 'border-slate-200 bg-white text-slate-600 hover:border-blue-200 hover:bg-blue-50'}`}
                    onClick={() => setMode('ai')}
                  >
                    {t('AI 执行', 'AI')}
                  </button>
                  <button
                    type="button"
                    className={`flex-1 rounded-xl border px-3 py-2.5 text-sm font-medium transition ${mode === 'replay' ? 'border-blue-600 bg-blue-600 text-white shadow-sm' : 'border-slate-200 bg-white text-slate-600 hover:border-blue-200 hover:bg-blue-50'}`}
                    onClick={() => setMode('replay')}
                  >
                    {t('回放', 'Replay')}
                  </button>
                </div>
                {mode === 'replay' && (
                  <p className="mb-3 text-xs text-amber-600">
                    {t('回放：按录制时的坐标和间隔直接执行，不经过 AI 逐步决策，最后 AI 验证一次。', 'Replay: execute recorded actions verbatim, then verify once.')}
                  </p>
                )}
              </>
            )}

            {suite?.source_format === 'recorded' && mode === 'replay' ? (
              <button
                className="w-full rounded-xl bg-gradient-to-r from-blue-600 to-blue-500 py-3 text-sm font-semibold text-white shadow-lg shadow-blue-500/20 transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!deviceId || !selectedModel || replayRunMut.isPending}
                onClick={() => replayRunMut.mutate()}
              >
                {replayRunMut.isPending ? t('启动中…', 'Starting…') : t('▶ 回放', '▶ Replay')}
              </button>
            ) : (
              <button
                className="w-full rounded-xl bg-gradient-to-r from-blue-600 to-blue-500 py-3 text-sm font-semibold text-white shadow-lg shadow-blue-500/20 transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!selectedCaseId || !deviceId || !selectedModel || treeRunMut.isPending}
                onClick={() => treeRunMut.mutate()}
                title={t('运行当前选中测试用例的步骤树；树内多个根节点和分支按 DFS 顺序执行', 'Run the selected test case step-tree; its roots and branches execute in DFS order')}
              >
                {treeRunMut.isPending ? t('启动中…', 'Starting…') : t('▶ 运行当前用例步骤树', '▶ Run this case step tree')}
              </button>
            )}
            <p className="mt-2 text-xs text-ink-faint">
              {t('单独跑某个节点：在左侧树里 hover 该节点 → 点「▶ 运行」。', 'To run a single node: hover that node in the tree on the left → click "▶ Run".')}
            </p>
          </div>
        </div>
        </>}
      {caseNameDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 px-4 py-6"
          onMouseDown={event => { if (event.target === event.currentTarget && !caseNameSaving) setCaseNameDialog(null) }}>
          <div role="dialog" aria-modal="true" aria-labelledby="case-name-dialog-title"
            className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 shadow-xl">
            <div className="mb-4">
              <h2 id="case-name-dialog-title" className="text-base font-semibold text-slate-900">
                {caseNameDialog === 'create' ? t('新增测试用例', 'Add test case') : t('修改测试用例名称', 'Rename test case')}
              </h2>
              <p className="mt-1 text-xs text-slate-500">{t('为测试用例设置一个清晰、易识别的名称。', 'Choose a clear, recognizable name for this test case.')}</p>
            </div>
            <label htmlFor="suite-case-name" className="mb-1.5 block text-sm font-medium text-slate-700">{t('测试用例名称', 'Test case name')}</label>
            <input id="suite-case-name" autoFocus maxLength={100} value={caseNameDraft}
              onChange={event => setCaseNameDraft(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter' && !caseNameSaving) { event.preventDefault(); document.getElementById('suite-case-name-submit')?.click() } if (event.key === 'Escape' && !caseNameSaving) setCaseNameDialog(null) }}
              placeholder={t('请输入测试用例名称', 'Enter test case name')}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-100" />
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" disabled={caseNameSaving} onClick={() => setCaseNameDialog(null)}
                className="rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50">{t('取消', 'Cancel')}</button>
              <button id="suite-case-name-submit" type="button" disabled={caseNameSaving || !caseNameDraft.trim()}
                onClick={async () => {
                  const name = caseNameDraft.trim()
                  if (!name) return
                  setCaseNameSaving(true)
                  try {
                    if (caseNameDialog === 'create') {
                      const created = await createSuiteCase(suiteId!, name)
                      await queryClient.invalidateQueries({ queryKey: ['suite-cases', suiteId] })
                      setSelectedCaseId(created.id)
                    } else {
                      await renameSuiteCase(suiteId!, editingCaseId, name)
                      await Promise.all([
                        queryClient.invalidateQueries({ queryKey: ['suite-cases', suiteId] }),
                        queryClient.invalidateQueries({ queryKey: ['case-rating-config-list'] }),
                      ])
                    }
                    setCaseNameDialog(null)
                  } catch (error) {
                    const message = (error as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(error)
                    alert(message)
                  } finally {
                    setCaseNameSaving(false)
                  }
                }}
                className="rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50">
                {caseNameSaving ? t('保存中…', 'Saving…') : t('保存', 'Save')}
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  )
}
