import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import CorpusReferencesDialog from '../components/CorpusReferencesDialog'
import {
  batchDeleteManagedCorpus, createManagedCorpus, deleteManagedCorpus, fetchManagedCorpus, fetchManagedCorpusFile,
  replaceManagedCorpusFile, updateManagedCorpus, renameManagedCorpusCategory,
  type ManagedCorpusItem, type ManagedCorpusType,
} from '../lib/api'

const field = 'w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-700 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-500/10'
const labels: Record<ManagedCorpusType, { title: string; description: string; upload: string; placeholder: string; accept: string }> = {
  text: { title: '文字语料库', description: '管理可直接提供给终端处理的文本内容，例如问答问题、翻译原文和知识查询内容。', upload: '添加文字语料', placeholder: '输入需要保存的文本内容…', accept: '' },
  image: { title: '图片语料库', description: '集中管理图像识别、OCR、场景理解等测试所需的图片素材。', upload: '上传图片', placeholder: '', accept: '.png,.jpg,.jpeg,.webp,.gif,.bmp,image/*' },
  video: { title: '视频语料库', description: '集中管理视频理解、视频摘要等测试所需的视频素材。', upload: '上传视频', placeholder: '', accept: '.mp4,.mov,.webm,.mkv,video/*' },
  file: { title: '文件语料库', description: '管理 PDF、Office 文档、文本和结构化文件等测试素材。', upload: '上传文件', placeholder: '', accept: '.pdf,.txt,.md,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.json' },
}


function ImageThumbnail({ item, onClick }: { item: ManagedCorpusItem; onClick: () => void }) {
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    let objectUrl = ''
    fetchManagedCorpusFile('image', item.id).then(blob => {
      if (!active) return
      objectUrl = URL.createObjectURL(blob)
      setSrc(objectUrl)
    }).catch(() => { if (active) setFailed(true) })
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [item.id])
  return (
    <button type="button" onClick={onClick} title="点击查看大图" className="flex h-14 w-16 items-center justify-center overflow-hidden rounded-lg border border-slate-200 bg-slate-50 hover:border-blue-400 hover:ring-2 hover:ring-blue-100">
      {src && !failed ? <img src={src} alt={item.name} className="h-full w-full object-contain" onError={() => setFailed(true)} /> : <span className="px-1 text-center text-[10px] text-slate-400">{failed ? '加载失败' : '加载中…'}</span>}
    </button>
  )
}

function sizeText(size: number) {
  if (size < 1024) return size + ' B'
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB'
  return (size / 1024 / 1024).toFixed(1) + ' MB'
}

export default function CorpusLibrary({ mediaType }: { mediaType: ManagedCorpusType }) {
  const config = labels[mediaType]
  const qc = useQueryClient()
  const [keyword, setKeyword] = useState('')
  const [category, setCategory] = useState('all')
  const [page, setPage] = useState(1)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<ManagedCorpusItem | null>(null)
  const [detail, setDetail] = useState<ManagedCorpusItem | null>(null)
  const [referenceItem, setReferenceItem] = useState<ManagedCorpusItem | null>(null)
  const [name, setName] = useState('')
  const [content, setContent] = useState('')
  const [categoryValue, setCategoryValue] = useState('general')
  const [tags, setTags] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [replacement, setReplacement] = useState<File | null>(null)
  const [previewUrl, setPreviewUrl] = useState('')
  const pageSize = 20
  const query = useQuery({
    queryKey: ['managed-corpus', mediaType, keyword, category, page],
    queryFn: () => fetchManagedCorpus(mediaType, { q: keyword.trim(), category, page, page_size: pageSize }),
    placeholderData: previous => previous,
  })
  const rows = query.data?.items ?? []
  const categories = query.data?.categories ?? []

  const createMutation = useMutation({
    mutationFn: () => createManagedCorpus(mediaType, { name, content, category: categoryValue, tags: tags.split(/[，,]/).map(x => x.trim()).filter(Boolean), file: file || undefined }),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['managed-corpus', mediaType] }); resetForm() },
    onError: (error: any) => alert(error?.response?.data?.detail || error?.message || '创建失败'),
  })
  const updateMutation = useMutation({
    mutationFn: () => {
      if (!editing) throw new Error('未选择语料')
      return updateManagedCorpus(mediaType, editing.id, { name, content, category: categoryValue, tags: tags.split(/[，,]/).map(x => x.trim()).filter(Boolean) })
    },
    onSuccess: async () => { setEditing(null); await qc.invalidateQueries({ queryKey: ['managed-corpus', mediaType] }) },
    onError: (error: any) => alert(error?.response?.data?.detail || error?.message || '保存失败'),
  })
  const replaceMutation = useMutation({
    mutationFn: () => {
      if (!editing || !replacement) throw new Error('请选择替换文件')
      return replaceManagedCorpusFile(mediaType, editing.id, replacement)
    },
    onSuccess: async item => { setEditing(item); setReplacement(null); await qc.invalidateQueries({ queryKey: ['managed-corpus', mediaType] }) },
    onError: (error: any) => alert(error?.response?.data?.detail || error?.message || '替换文件失败'),
  })
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteManagedCorpus(mediaType, id),
    onSuccess: async (_data, id) => { if (detail?.id === id) setDetail(null); setSelectedIds(current => current.filter(value => value !== id)); await qc.invalidateQueries({ queryKey: ['managed-corpus', mediaType] }) },
    onError: (error: any) => alert(error?.response?.data?.detail || error?.message || '删除失败'),
  })
  const batchDeleteMutation = useMutation({
    mutationFn: (ids: string[]) => batchDeleteManagedCorpus(mediaType, ids),
    onSuccess: async () => {
      setSelectedIds([])
      setPage(1)
      await qc.invalidateQueries({ queryKey: ['managed-corpus', mediaType] })
    },
    onError: (error: any) => alert(error?.response?.data?.detail || error?.message || '批量删除失败'),
  })

  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl) }, [previewUrl])
  useEffect(() => { setSelectedIds([]) }, [mediaType])
  function resetForm() {
    setCreating(false); setEditing(null); setName(''); setContent(''); setCategoryValue('general'); setTags(''); setFile(null); setReplacement(null)
  }
  function beginEdit(item: ManagedCorpusItem) {
    setEditing(item); setName(item.name); setContent(item.content || ''); setCategoryValue(item.category || 'general'); setTags(item.tags.join(', ')); setReplacement(null)
  }
  async function showPreview(item: ManagedCorpusItem) {
    if (mediaType === 'text') { setDetail(item); return }
    try {
      const blob = await fetchManagedCorpusFile(mediaType, item.id)
      setPreviewUrl(current => { if (current) URL.revokeObjectURL(current); return URL.createObjectURL(blob) })
      setDetail(item)
    } catch (error: any) { alert(error?.response?.data?.detail || '预览加载失败') }
  }
  async function downloadFile(item: ManagedCorpusItem) {
    try {
      const blob = await fetchManagedCorpusFile(mediaType, item.id)
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url; anchor.download = item.original_filename || item.name; anchor.click()
      URL.revokeObjectURL(url)
    } catch (error: any) { alert(error?.response?.data?.detail || '文件下载失败') }
  }
  async function renameCategory() {
    const next = window.prompt('请输入新的分类名称', category)?.trim()
    if (!next || next === category) return
    try { await renameManagedCorpusCategory(mediaType, category, next); setCategory('all'); await qc.invalidateQueries({ queryKey: ['managed-corpus', mediaType] }) }
    catch (error: any) { alert(error?.response?.data?.detail || '分类重命名失败') }
  }

  return (
    <div className="mx-auto max-w-[1600px] space-y-5">
      <section className="rounded-2xl bg-gradient-to-br from-[#175CD3] via-[#2878E8] to-[#38A6D9] px-6 py-6 text-white shadow-sm">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div><div className="mb-2 inline-flex rounded-full border border-white/20 bg-white/10 px-3 py-1 text-xs font-semibold">测试素材管理</div><h1 className="text-xl font-bold">{config.title}</h1><p className="mt-2 max-w-3xl text-sm leading-6 text-blue-50/90">{config.description}</p></div>
          <button onClick={() => { resetForm(); setCreating(true) }} className="rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-blue-700 shadow-sm hover:bg-blue-50">＋ {config.upload}</button>
        </div>
      </section>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs text-slate-500">语料总数</div><div className="mt-2 text-2xl font-semibold text-slate-800">{query.data?.total ?? 0}<span className="ml-1 text-xs font-normal text-slate-400">条</span></div></div>
        <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs text-slate-500">分类数量</div><div className="mt-2 text-2xl font-semibold text-slate-800">{categories.length}<span className="ml-1 text-xs font-normal text-slate-400">类</span></div></div>
        <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs text-slate-500">已被引用</div><div className="mt-2 text-2xl font-semibold text-slate-800">{query.data?.referenced_count ?? 0}<span className="ml-1 text-xs font-normal text-slate-400">条</span></div></div>
      </div>

      {(creating || editing) && <section className="rounded-xl border border-blue-100 bg-white p-5 shadow-sm">
        <div className="mb-4 flex items-center justify-between"><div className="text-sm font-semibold text-slate-800">{editing ? '编辑语料' : config.upload}</div><button onClick={resetForm} className="text-xs text-slate-400 hover:text-slate-700">关闭</button></div>
        <div className="grid gap-3 md:grid-cols-2">
          <label className="text-xs font-medium text-slate-600">语料名称<input className={field + ' mt-1.5'} value={name} onChange={e => setName(e.target.value)} placeholder="输入便于识别的名称" /></label>
          <label className="text-xs font-medium text-slate-600">分类<input className={field + ' mt-1.5'} list={'corpus-categories-' + mediaType} value={categoryValue} onChange={e => setCategoryValue(e.target.value)} /><datalist id={'corpus-categories-' + mediaType}>{Array.from(new Set(['general', 'AI学习', 'AI办公', 'AI生活', 'AI影像', 'AI社交', ...categories])).map(value => <option key={value} value={value} />)}</datalist></label>
          <label className="text-xs font-medium text-slate-600 md:col-span-2">标签（逗号分隔）<input className={field + ' mt-1.5'} value={tags} onChange={e => setTags(e.target.value)} placeholder="例如：OCR、中文、复杂背景" /></label>
          {mediaType === 'text' ? <label className="text-xs font-medium text-slate-600 md:col-span-2">文字内容<textarea className={field + ' mt-1.5'} rows={7} value={content} onChange={e => setContent(e.target.value)} placeholder={config.placeholder} /></label> : !editing ? <label className="text-xs font-medium text-slate-600 md:col-span-2">选择文件<input className="mt-2 block w-full text-sm text-slate-600" type="file" accept={config.accept} onChange={e => setFile(e.target.files?.[0] || null)} /></label> : <div className="md:col-span-2 rounded-xl border border-dashed border-slate-200 p-3"><div className="text-xs font-semibold text-slate-700">替换文件</div><input className="mt-2 block w-full text-sm text-slate-600" type="file" accept={config.accept} onChange={e => setReplacement(e.target.files?.[0] || null)} /><button type="button" disabled={!replacement || replaceMutation.isPending} onClick={() => replaceMutation.mutate()} className="mt-2 rounded-lg border border-blue-200 px-3 py-1.5 text-xs text-blue-700 disabled:opacity-40">{replaceMutation.isPending ? '替换中…' : '确认替换文件'}</button><p className="mt-1 text-[11px] text-slate-400">替换后保留语料 ID、名称、分类和标签。</p></div>}
        </div>
        <div className="mt-4 flex justify-end gap-2"><button onClick={resetForm} className="rounded-lg border border-slate-200 px-4 py-2 text-xs text-slate-600">取消</button><button disabled={!name.trim() || (mediaType === 'text' ? !content.trim() : !editing && !file) || createMutation.isPending || updateMutation.isPending} onClick={() => editing ? updateMutation.mutate() : createMutation.mutate()} className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white disabled:opacity-40">{createMutation.isPending || updateMutation.isPending ? '保存中…' : '保存语料'}</button></div>
      </section>}

      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-3"><input className="min-w-[220px] flex-1 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm outline-none focus:border-blue-400" value={keyword} onChange={e => { setKeyword(e.target.value); setPage(1); setSelectedIds([]) }} placeholder="搜索名称、内容、文件名或标签…" /><select className="rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-700" value={category} onChange={e => { setCategory(e.target.value); setPage(1); setSelectedIds([]) }}><option value="all">全部分类</option>{categories.map(value => <option key={value} value={value}>{value}</option>)}</select>{category !== 'all' && <button onClick={renameCategory} className="rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs text-slate-600">重命名分类</button>}<button onClick={() => qc.invalidateQueries({ queryKey: ['managed-corpus', mediaType] })} className="rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs text-slate-600">刷新</button></div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs text-slate-500">已选择 {selectedIds.length} 条（翻页时保留选择）</div>
          <button disabled={!selectedIds.length || batchDeleteMutation.isPending} onClick={() => { if (window.confirm('确定删除选中的 ' + selectedIds.length + ' 条语料吗？被引用的语料将阻止本次批量删除。')) batchDeleteMutation.mutate(selectedIds) }} className="rounded-lg border border-rose-200 bg-white px-3 py-2 text-xs text-rose-600 disabled:cursor-not-allowed disabled:opacity-40">{batchDeleteMutation.isPending ? '删除中…' : '批量删除'}</button>
        </div>
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <div className={`hidden gap-3 border-b border-slate-100 bg-slate-50 px-4 py-3 text-[11px] font-semibold text-slate-500 lg:grid ${mediaType === 'image' ? 'grid-cols-[minmax(200px,1.3fr)_100px_minmax(130px,1fr)_110px_90px_150px]' : 'grid-cols-[minmax(220px,1.4fr)_minmax(160px,1fr)_120px_100px_150px]'}`}><span className="flex items-center gap-2"><input type="checkbox" aria-label="选择当前页全部语料" checked={rows.length > 0 && rows.every(item => selectedIds.includes(item.id))} onChange={e => setSelectedIds(current => e.target.checked ? Array.from(new Set([...current, ...rows.map(item => item.id)])) : current.filter(id => !rows.some(item => item.id === id)))} />语料信息</span>{mediaType === 'image' && <span>预览图</span>}<span>{mediaType === 'text' ? '内容摘要' : '文件信息'}</span><span>分类</span><span>引用用例</span><span className="text-right">操作</span></div>
          {query.isLoading && <div className="p-8 text-center text-sm text-slate-400">正在加载语料…</div>}
          {query.isError && <div className="p-8 text-center text-sm text-rose-600">加载失败，请刷新重试。</div>}
          {!query.isLoading && rows.length === 0 && <div className="p-10 text-center text-sm text-slate-500">{query.data?.total ? '没有匹配的语料' : '语料库还是空的，添加第一条素材吧'}</div>}
          {rows.map(item => <div key={item.id} className={`grid gap-3 border-b border-slate-100 px-4 py-4 last:border-0 lg:items-center ${mediaType === 'image' ? 'lg:grid-cols-[minmax(200px,1.3fr)_100px_minmax(130px,1fr)_110px_90px_150px]' : 'lg:grid-cols-[minmax(220px,1.4fr)_minmax(160px,1fr)_120px_100px_150px]'}`}>
            <div className="min-w-0 flex items-start gap-2"><input type="checkbox" aria-label={'选择' + item.name} checked={selectedIds.includes(item.id)} onChange={e => setSelectedIds(current => e.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))} className="mt-1" /><div className="min-w-0"><button onClick={() => showPreview(item)} className="block max-w-full truncate text-left text-sm font-semibold text-blue-700 hover:underline">{item.name}</button><div className="mt-1 truncate text-[11px] text-slate-400">{item.original_filename || '文字内容'} · {new Date(item.created_at).toLocaleString()}</div><div className="mt-1 flex flex-wrap gap-1">{item.tags.map(tag => <span key={tag} className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] text-blue-700">{tag}</span>)}</div></div></div>
            {mediaType === 'image' && <div className="flex items-center"><ImageThumbnail item={item} onClick={() => showPreview(item)} /></div>}
            <div className="min-w-0 text-xs text-slate-500">{mediaType === 'text' ? <span className="line-clamp-2 whitespace-pre-wrap">{item.content}</span> : <span>{item.mime_type} · {sizeText(item.size_bytes)}</span>}</div>
            <div className="text-xs text-slate-600">{item.category}</div><div className="text-xs text-slate-600">{item.usage_count ? <button type="button" onClick={() => setReferenceItem(item)} className="font-medium text-blue-700 hover:underline">{item.usage_count} 个用例</button> : '未引用'}</div>
            <div className="flex flex-wrap justify-start gap-2 lg:justify-end"><button onClick={() => beginEdit(item)} className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50">编辑</button>{mediaType === 'file' && <button onClick={() => downloadFile(item)} className="rounded-lg border border-blue-200 px-2.5 py-1.5 text-xs text-blue-700">下载</button>}<button disabled={item.usage_count > 0 || deleteMutation.isPending} title={item.usage_count ? '该语料仍被测试用例引用，请先解除引用' : '删除语料'} onClick={() => { if (window.confirm('确定删除这条语料吗？')) deleteMutation.mutate(item.id) }} className="rounded-lg border border-rose-200 px-2.5 py-1.5 text-xs text-rose-600 disabled:cursor-not-allowed disabled:opacity-40">{item.usage_count ? '已引用' : '删除'}</button></div>
          </div>)}
        </div>
        <div className="flex items-center justify-between text-xs text-slate-500"><span>共 {query.data?.total ?? 0} 条</span><div className="flex items-center gap-2"><button disabled={page <= 1} onClick={() => setPage(value => value - 1)} className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 disabled:opacity-30">上一页</button><span>{page} / {query.data?.total_pages ?? 1}</span><button disabled={page >= (query.data?.total_pages ?? 1)} onClick={() => setPage(value => value + 1)} className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 disabled:opacity-30">下一页</button></div></div>
      </section>

      {referenceItem && <CorpusReferencesDialog type={mediaType} assetId={referenceItem.id} assetName={referenceItem.name} onClose={() => setReferenceItem(null)} />}
      {detail && <div className={`fixed inset-0 z-50 flex items-center justify-center p-4 ${mediaType === 'image' ? 'bg-black/55' : 'bg-slate-900/40'}`} role="dialog" aria-modal="true" aria-label={mediaType === 'image' ? '图片预览' : '语料详情'} onClick={mediaType === 'image' ? () => { setDetail(null); setPreviewUrl(current => { if (current) URL.revokeObjectURL(current); return '' }) } : undefined}><div className={mediaType === 'image' ? 'relative max-h-[86vh] max-w-[90vw] rounded-xl bg-white p-3 shadow-2xl' : 'max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl'} onClick={event => event.stopPropagation()}>{mediaType === 'image' ? <><button type="button" aria-label="关闭图片预览" onClick={() => { setDetail(null); setPreviewUrl(current => { if (current) URL.revokeObjectURL(current); return '' }) }} className="absolute -right-3 -top-3 z-10 flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-lg text-slate-600 shadow hover:bg-slate-100">✕</button>{previewUrl && <img src={previewUrl} alt="图片预览" className="block max-h-[78vh] max-w-[86vw] rounded-lg object-contain" />}</> : <><div className="mb-4 flex items-center justify-between"><h2 className="text-base font-semibold text-slate-800">{detail.name}</h2><button onClick={() => { setDetail(null); setPreviewUrl(current => { if (current) URL.revokeObjectURL(current); return '' }) }} className="rounded-lg px-2 py-1 text-slate-400 hover:bg-slate-100">✕</button></div>{mediaType === 'video' && previewUrl && <video src={previewUrl} controls className="max-h-[55vh] w-full rounded-lg bg-black" />}{mediaType === 'text' && <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-4 text-sm leading-6 text-slate-700">{detail.content}</pre>}{mediaType === 'file' && <div className="rounded-lg bg-slate-50 p-4 text-sm text-slate-600">{detail.original_filename} · {sizeText(detail.size_bytes)}<button onClick={() => downloadFile(detail)} className="ml-3 text-blue-700 hover:underline">下载文件</button></div>}<div className="mt-4 grid gap-3 sm:grid-cols-2"><div className="text-xs text-slate-500">分类：{detail.category}</div><div className="text-xs text-slate-500">类型 / 大小：{detail.mime_type} · {sizeText(detail.size_bytes)}</div><div className="sm:col-span-2"><div className="text-xs text-slate-400">标签</div><div className="mt-1 flex flex-wrap gap-1">{detail.tags.length ? detail.tags.map(tag => <span key={tag} className="rounded bg-blue-50 px-2 py-1 text-xs text-blue-700">{tag}</span>) : <span className="text-xs text-slate-400">暂无标签</span>}</div></div></div></>}</div></div>}
    </div>
  )
}
