import { useRef, useState, useEffect } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { fetchSuites, fetchProjects, createSuite, createStepTreeSuite, uploadSuite, deleteSuite, duplicateSuite, setSuiteTag, importSuite, getToken, type Suite } from '../lib/api'
import AISuiteImport from '../components/AISuiteImport'

const DEFAULT_PAGE_SIZE = 20
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100]

function TagEdit({ suite }: { suite: Suite }) {
  const qc = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(suite.tag || '')

  const tagMut = useMutation({
    mutationFn: (tag: string) => setSuiteTag(suite.id, tag),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['suites'] }),
  })

  if (!editing) {
    return (
      <button
        onClick={() => { setValue(suite.tag || ''); setEditing(true) }}
        className={`text-xs px-2 py-0.5 rounded-full border ${
          suite.tag
            ? 'bg-primary-soft text-primary-deep border-transparent'
            : 'border-dashed border-gray-300 text-gray-400 hover:text-gray-600'
        }`}
      >
        {suite.tag || '+ 标签'}
      </button>
    )
  }

  return (
    <input
      autoFocus
      value={value}
      onChange={e => setValue(e.target.value)}
      onBlur={() => { setEditing(false); if (value !== (suite.tag || '')) tagMut.mutate(value) }}
      onKeyDown={e => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        if (e.key === 'Escape') { setValue(suite.tag || ''); setEditing(false) }
      }}
      placeholder="标签名，回车保存"
      className="text-xs px-2 py-0.5 rounded-full border border-primary bg-white focus:outline-none w-28"
    />
  )
}

export default function Suites() {
  const qc = useQueryClient()
  const fileRef = useRef<HTMLInputElement>(null)
  const navigate = useNavigate()
  const [creating, setCreating] = useState(false)
  const [creatingStepTree, setCreatingStepTree] = useState(false)
  const [name, setName] = useState('')
  const [appPackage, setAppPackage] = useState('')
  const [projectId, setProjectId] = useState('')
  const { data: projects = [] } = useQuery({ queryKey: ['projects'], queryFn: fetchProjects })
  const [newTag, setNewTag] = useState('')
  const [createError, setCreateError] = useState('')
  const createStepTreeMut = useMutation({
    mutationFn: () => createStepTreeSuite({ name: name.trim(), project_id: projectId, tag: newTag.trim() }),
    onSuccess: suite => { qc.invalidateQueries({ queryKey: ['suites'] }); navigate(`/suites/${suite.id}/step-tree`) },
    onError: (e: unknown) => setCreateError((e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || '创建步骤树套件失败，请重试。'),
  })
  const [duplicateTarget, setDuplicateTarget] = useState<Suite | null>(null)
  const [duplicateName, setDuplicateName] = useState('')
  const createMut = useMutation({
    mutationFn: () => createSuite({ name: name.trim(), app_package: projectId ? '' : appPackage.trim(), project_id: projectId, tag: newTag.trim() }),
    onSuccess: suite => {
      qc.invalidateQueries({ queryKey: ['suites'] })
      navigate(`/suites/${suite.id}`)
    },
    onError: () => setCreateError('创建失败，请检查名称后重试。'),
  })
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const [tag, setTag] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)

  // Debounce the search input
  useEffect(() => {
    const t = setTimeout(() => { setDebouncedQ(q); setPage(1) }, 300)
    return () => clearTimeout(t)
  }, [q])

  const { data, isLoading } = useQuery({
    queryKey: ['suites', debouncedQ, tag, page, pageSize],
    queryFn: () => fetchSuites({ q: debouncedQ, tag, page, page_size: pageSize }),
  })

  const suites = data?.items ?? []
  const tags = data?.tags ?? []
  const total = data?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  const uploadMut = useMutation({
    mutationFn: uploadSuite,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['suites'] }),
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(e)
      alert(`Upload failed: ${msg}`)
    },
  })

  const deleteMut = useMutation({
    mutationFn: deleteSuite,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['suites'] }),
  })

  const duplicateMut = useMutation({
    mutationFn: () => duplicateTarget ? duplicateSuite(duplicateTarget.id, duplicateName.trim()) : Promise.reject(new Error('未选择套件')),
    onSuccess: suite => {
      qc.invalidateQueries({ queryKey: ['suites'] })
      setDuplicateTarget(null)
      navigate(suite.source_format === 'independent_tree' ? `/suites/${suite.id}/step-tree` : `/suites/${suite.id}`)
    },
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(e)
      alert(`复制失败：${msg}`)
    },
  })

  const handleFile = (file: File) => uploadMut.mutate(file)

  const importJsonRef = useRef<HTMLInputElement>(null)
  const importMut = useMutation({
    mutationFn: importSuite,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['suites'] }),
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(e)
      alert(`导入失败：${msg}`)
    },
  })
  const handleImportFile = async (file: File) => {
    try {
      const data = JSON.parse(await file.text())
      importMut.mutate(data)
    } catch (e) {
      alert(`解析 JSON 失败：${e}`)
    }
  }

  const selectTag = (t: string) => { setTag(t); setPage(1) }

  return (
    <div className="mx-auto max-w-[1500px] space-y-6">
      <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-[#175CD3] via-[#2878E8] to-[#38A6D9] px-5 py-6 text-white shadow-[0_18px_45px_rgba(37,99,235,0.18)] sm:px-6"><div className="pointer-events-none absolute -right-12 -top-20 h-64 w-64 rounded-full border-[36px] border-white/10"/><div className="relative"><div className="mb-3 inline-flex rounded-full border border-white/20 bg-white/10 px-3 py-1 text-xs font-semibold text-blue-50">AI 终端 · 用例管理</div><h1 className="text-xl font-bold tracking-tight sm:text-2xl">用例套件</h1><p className="mt-3 max-w-2xl text-sm leading-6 text-blue-50/90">集中管理测试套件，支持手动创建、智能导入、标签分类与用例维护。</p></div></div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200/80 bg-white p-4 shadow-[0_6px_22px_rgba(31,75,135,0.04)]">
        <h1 className="text-xl font-bold">用例套件</h1>
        <div className="flex gap-2 flex-wrap">
          <button className="rounded-xl bg-gradient-to-r from-blue-600 to-blue-500 px-4 py-2.5 text-sm font-semibold text-white shadow-sm shadow-blue-500/20 transition hover:-translate-y-0.5" onClick={() => { setCreating(true); setCreatingStepTree(false); setCreateError('') }}>+ 创建用例套件</button>
          <button className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm font-semibold text-emerald-700 transition hover:bg-emerald-100" onClick={() => { setCreatingStepTree(true); setCreating(false); setCreateError('') }}>+ 创建步骤树套件</button>
          <AISuiteImport />
          <input
            ref={fileRef}
            type="file"
            accept=".xmind,.md,.markdown"
            className="hidden"
            onChange={e => { if (e.target.files?.[0]) handleFile(e.target.files[0]) }}
          />
          <input
            ref={importJsonRef}
            type="file"
            accept=".json"
            className="hidden"
            onChange={e => { if (e.target.files?.[0]) handleImportFile(e.target.files[0]) }}
          />
          <button
            className="rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-600 transition hover:border-blue-200 hover:bg-blue-50 disabled:opacity-50"
            onClick={() => importJsonRef.current?.click()}
            disabled={importMut.isPending}
          >
            {importMut.isPending ? '导入中…' : '导入 JSON'}
          </button>
          <button
            className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2.5 text-sm font-medium text-blue-700 transition hover:bg-blue-100 disabled:opacity-50"
            onClick={() => fileRef.current?.click()}
            disabled={uploadMut.isPending}
          >
            {uploadMut.isPending ? 'Uploading…' : '+ 原样导入 .xmind / .md'}
          </button>
        </div>
      </div>

      {(creating || creatingStepTree) && <form className="rounded-2xl border border-blue-100 bg-white p-5 shadow-[0_8px_28px_rgba(31,75,135,0.05)] space-y-3" onSubmit={e => { e.preventDefault(); if (name.trim()) (creatingStepTree ? createStepTreeMut : createMut).mutate() }}>
        <h2 className="text-lg font-semibold text-slate-900">{creatingStepTree ? '创建步骤树套件' : '创建用例套件'}</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="text-sm">套件名称（必填）<input autoFocus required maxLength={120} value={name} onChange={e => setName(e.target.value)} className="mt-1 block w-full rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2.5 text-sm outline-none transition focus:border-blue-400 focus:bg-white focus:ring-4 focus:ring-blue-500/10" /></label>
          <label className="text-sm">所属项目（可选）<select value={projectId} onChange={e => setProjectId(e.target.value)} className="block w-full border rounded px-3 py-2 mt-1">
            <option value="">未关联项目</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select></label>
          <label className="text-sm">标签（可选）<input value={newTag} onChange={e => setNewTag(e.target.value)} className="block w-full border rounded px-3 py-2 mt-1" /></label>
        </div>
        {!creatingStepTree && !projectId && <label className="block text-sm mt-3">旧版 Android 包名（可选）<input value={appPackage} onChange={e => setAppPackage(e.target.value)} placeholder="com.example.app" className="mt-1 block w-full rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2.5 text-sm outline-none focus:border-blue-400 focus:ring-4 focus:ring-blue-500/10" /></label>}
        <p className="text-sm text-gray-500 mt-3">{creatingStepTree ? '创建后直接进入原始多根节点步骤树编辑器，不创建测试用例，也不配置执行流程。' : '创建后进入套件详情，可管理测试用例、单根节点步骤树和执行流程。'}</p>
        {createError && <p role="alert" className="text-sm text-red-600 mt-2">{createError}</p>}
        <div className="flex gap-2 mt-3">
          <button type="submit" disabled={!name.trim() || createMut.isPending || createStepTreeMut.isPending} className="bg-primary text-white rounded px-4 py-2 text-sm disabled:opacity-50">{createMut.isPending || createStepTreeMut.isPending ? '创建中…' : '创建并编辑'}</button>
          <button type="button" disabled={createMut.isPending || createStepTreeMut.isPending} onClick={() => { setCreating(false); setCreatingStepTree(false) }} className="border rounded px-4 py-2 text-sm">取消</button>
        </div>
      </form>}

      {/* Search */}
      <input
        type="text"
        value={q}
        onChange={e => setQ(e.target.value)}
        placeholder="搜索套件名称…"
        className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-700 shadow-sm outline-none transition placeholder:text-slate-400 focus:border-blue-400 focus:ring-4 focus:ring-blue-500/10"
      />

      {/* Tag grouping chips */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200/80 bg-white p-4 shadow-[0_6px_22px_rgba(31,75,135,0.04)]">
        <button
          onClick={() => selectTag('')}
          className={`text-xs px-3 py-1 rounded-full border ${tag === '' ? 'bg-primary text-white border-transparent' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
        >
          全部 ({total})
        </button>
        {tags.map(t => (
          <button
            key={t}
            onClick={() => selectTag(t)}
            className={`text-xs px-3 py-1 rounded-full border ${tag === t ? 'bg-primary text-white border-transparent' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
          >
            {t}
          </button>
        ))}
      </div>

      {isLoading && <p className="text-gray-500">Loading…</p>}

      {suites.length === 0 && !isLoading && (
        <div className="text-center py-16 text-gray-400">
          <p className="text-lg">暂无用例套件</p>
          <p className="text-sm mt-1">手动创建用例套件、导入文件，或调整搜索与标签筛选。</p>
        </div>
      )}

      <div className="grid gap-3">
        {suites.map(s => (
          <div key={s.id} className="bg-white border rounded-lg p-4 flex items-center gap-4 shadow-sm">
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <Link
                  to={s.source_format === 'independent_tree' ? `/suites/${s.id}/step-tree` : `/suites/${s.id}`}
                  className="font-medium text-primary hover:underline truncate block"
                >
                  {s.name}
                </Link>
                <TagEdit suite={s} />
                {s.project_id && <span className="text-xs text-gray-500">项目：{projects.find(p => p.id === s.project_id)?.name || '不可用'}</span>}
              </div>
              <div className="text-xs text-gray-400 mt-0.5">
                {s.source_format} · {s.case_count} cases · {new Date(s.created_at).toLocaleString()}
              </div>
            </div>
            <Link
              to={s.source_format === 'independent_tree' ? `/suites/${s.id}/step-tree` : `/suites/${s.id}`}
              className="rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white transition hover:bg-blue-700"
            >
              Run
            </Link>
            <button
              className="rounded-lg border border-blue-200 px-3 py-2 text-sm font-medium text-blue-700 transition hover:bg-blue-50 disabled:opacity-50"
              disabled={duplicateMut.isPending}
              onClick={() => {
                setDuplicateTarget(s)
                setDuplicateName(`${s.name} - 副本`)
              }}
            >
              复制
            </button>
            <a
              href={`/api/suites/${s.id}/export?token=${encodeURIComponent(getToken() || '')}`}
              download
              className="rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium text-slate-600 transition hover:bg-slate-50"
            >
              导出
            </a>
            <button
              className="rounded-lg border border-rose-200 px-3 py-2 text-sm font-medium text-rose-600 transition hover:bg-rose-50"
              onClick={() => {
                if (confirm(`Delete suite "${s.name}"?`)) deleteMut.mutate(s.id)
              }}
            >
              Delete
            </button>
          </div>
        ))}
      </div>

      {duplicateTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" onMouseDown={e => { if (e.target === e.currentTarget) setDuplicateTarget(null) }}>
          <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl">
            <h2 className="text-base font-semibold text-slate-900">复制用例套件</h2>
            <p className="mt-1 text-sm text-slate-500">将复制用例、步骤树和当前执行流程，不复制历史执行记录。</p>
            <label className="mt-4 block text-sm font-medium text-slate-700">副本名称</label>
            <input
              autoFocus
              value={duplicateName}
              maxLength={120}
              onChange={e => setDuplicateName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && duplicateName.trim() && !duplicateMut.isPending) duplicateMut.mutate() }}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500"
            />
            <div className="mt-5 flex justify-end gap-2">
              <button className="rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-600" onClick={() => setDuplicateTarget(null)}>取消</button>
              <button
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
                disabled={!duplicateName.trim() || duplicateMut.isPending}
                onClick={() => duplicateMut.mutate()}
              >
                {duplicateMut.isPending ? '正在复制…' : '确认复制'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Pagination */}
      {total > 0 && (
        <div className="flex flex-wrap items-center justify-center gap-3 mt-6">
          <label className="flex items-center gap-2 text-sm text-gray-500">每页显示
            <select value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setPage(1) }} className="border rounded px-2 py-1 text-sm text-gray-700">
              {PAGE_SIZE_OPTIONS.map(size => <option key={size} value={size}>{size} 条</option>)}
            </select>
          </label>
          <span className="text-sm text-gray-500">共 {total} 条</span>
          <button
            className="px-3 py-1 text-sm border rounded disabled:opacity-40"
            disabled={page <= 1}
            onClick={() => setPage(p => p - 1)}
          >
            ‹
          </button>
          <span className="text-sm text-gray-500">第 {page} / {totalPages} 页</span>
          <button
            className="px-3 py-1 text-sm border rounded disabled:opacity-40"
            disabled={page >= totalPages}
            onClick={() => setPage(p => p + 1)}
          >
            ›
          </button>
        </div>
      )}
    </div>
  )
}
