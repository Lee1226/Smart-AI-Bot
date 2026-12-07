import { useEffect, useMemo, useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { fetchCorpusAssets, type CorpusAssetRef } from '../lib/api'

type MediaType = 'text' | 'image' | 'audio' | 'video' | 'file'
type InputRole = 'task_instruction' | 'processing_content'
type InputItem = {
  media_type: MediaType
  source: string
  asset_id: string
  name: string
  role: InputRole
}
type InstructionMode = 'text' | 'audio'
type InputConfig = { version: number; instruction_mode: InstructionMode; instruction_text: string; items: InputItem[] }

const mediaTypes: MediaType[] = ['text', 'image', 'audio', 'video', 'file']
const mediaLabels: Record<MediaType, string> = { text: '文字', image: '图片', audio: '音频', video: '视频', file: '文件' }
const fieldClass = 'rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-700 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-500/10'

function readConfig(raw: string): InputConfig {
  try {
    const parsed = JSON.parse(raw || '{}') as { version?: number; instruction_mode?: InstructionMode; instruction_text?: string; items?: InputItem[] }
    const items = Array.isArray(parsed.items) ? parsed.items.filter(item =>
      item && mediaTypes.includes(item.media_type) && !!item.asset_id &&
      (item.role === 'task_instruction' || item.role === 'processing_content') &&
      (item.role !== 'task_instruction' || item.media_type === 'audio')
    ) : []
    const hasVoiceInstruction = items.some(item => item.role === 'task_instruction')
    const instruction_mode: InstructionMode = parsed.instruction_mode === 'audio' || (!parsed.instruction_mode && hasVoiceInstruction) ? 'audio' : 'text'
    return {
      version: 1, instruction_mode,
      instruction_text: instruction_mode === 'text' && typeof parsed.instruction_text === 'string' ? parsed.instruction_text : '',
      items: instruction_mode === 'text' ? items.filter(item => item.role !== 'task_instruction') : items,
    }
  } catch {
    return { version: 1, instruction_mode: 'text', instruction_text: '', items: [] }
  }
}

export default function InputAssetsEditor({ value, onSave, saving = false }: {
  value: string
  onSave: (json: string) => void
  saving?: boolean
}) {
  const [config, setConfig] = useState<InputConfig>(() => readConfig(value))
  const [search, setSearch] = useState('')
  const [instructionAssetId, setInstructionAssetId] = useState('')
  const [contentAssetId, setContentAssetId] = useState('')
  const [contentType, setContentType] = useState<MediaType>('audio')
  const [dirty, setDirty] = useState(false)
  const queries = useQueries({
    queries: mediaTypes.map(mediaType => ({
      queryKey: ['corpus-assets', mediaType],
      queryFn: () => fetchCorpusAssets({ media_type: mediaType, limit: 200 }),
    })),
  })
  const assetsByType = useMemo(() => Object.fromEntries(mediaTypes.map((type, index) => [type, queries[index]?.data?.items || []])) as Record<MediaType, CorpusAssetRef[]>, [queries])
  const allAssets = mediaTypes.flatMap(type => assetsByType[type])
  const assetMap = new Map(allAssets.map(asset => [asset.media_type + ':' + asset.asset_id, asset]))
  const filteredAudio = (assetsByType.audio || []).filter(asset => `${asset.name} ${asset.transcript || ''}`.toLowerCase().includes(search.trim().toLowerCase()))
  const filteredContent = (assetsByType[contentType] || []).filter(asset => `${asset.name} ${asset.content || ''} ${asset.transcript || ''}`.toLowerCase().includes(search.trim().toLowerCase()))
  const instructionAudios = config.items.filter(item => item.role === 'task_instruction')
  const contentItems = config.items.filter(item => item.role === 'processing_content')
  const isLoading = queries.some(query => query.isLoading)
  const hasError = queries.some(query => query.isError)

  useEffect(() => {
    setConfig(readConfig(value))
    setDirty(false)
  }, [value])

  const updateInstructionMode = (instruction_mode: InstructionMode) => {
    setConfig(current => ({
      ...current, instruction_mode,
      instruction_text: instruction_mode === 'text' ? current.instruction_text : '',
      items: current.items.filter(item => item.role !== 'task_instruction'),
    }))
    setInstructionAssetId('')
    setDirty(true)
  }
  const updateInstructionText = (instruction_text: string) => {
    setConfig(current => ({ ...current, instruction_text }))
    setDirty(true)
  }
  const addAsset = (assetId: string, mediaType: MediaType, role: InputRole) => {
    const asset = assetMap.get(mediaType + ':' + assetId)
    if (!asset || config.items.some(item => item.asset_id === assetId && item.media_type === mediaType && item.role === role)) return
    const item: InputItem = {
      media_type: mediaType, source: asset.source || `${mediaType}_corpus`,
      asset_id: asset.asset_id, name: asset.name, role,
    }
    setConfig(current => ({
      ...current,
      items: [...(role === 'task_instruction' ? current.items.filter(item => item.role !== 'task_instruction') : current.items), item],
    }))
    if (role === 'task_instruction') setInstructionAssetId('')
    else setContentAssetId('')
    setDirty(true)
  }
  const removeItem = (assetId: string, mediaType: MediaType, role: InputRole) => {
    setConfig(current => ({ ...current, items: current.items.filter(item => !(item.asset_id === assetId && item.media_type === mediaType && item.role === role)) }))
    setDirty(true)
  }
  const moveContentItem = (assetId: string, mediaType: MediaType, offset: number) => {
    setConfig(current => {
      const indexes = current.items.map((item, index) => item.role === 'processing_content' ? index : -1).filter(index => index >= 0)
      const currentIndex = current.items.findIndex(item => item.asset_id === assetId && item.media_type === mediaType && item.role === 'processing_content')
      const position = indexes.indexOf(currentIndex), targetPosition = position + offset
      if (position < 0 || targetPosition < 0 || targetPosition >= indexes.length) return current
      const next = [...current.items], targetIndex = indexes[targetPosition]
      ;[next[currentIndex], next[targetIndex]] = [next[targetIndex], next[currentIndex]]
      return { ...current, items: next }
    })
    setDirty(true)
  }
  const renderRows = (items: InputItem[], role: InputRole, reorder = false) => items.map((item, index) => {
    const asset = assetMap.get(item.media_type + ':' + item.asset_id)
    return <div key={item.media_type + ':' + item.asset_id + ':' + role} className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-white p-3">
      <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium text-slate-800">{asset?.name || item.name || mediaLabels[item.media_type] + '语料'}</div><div className="mt-1 text-[11px] text-slate-400">{mediaLabels[item.media_type]}语料</div>{item.media_type === 'text' && asset?.content && <p className="mt-2 line-clamp-2 whitespace-pre-wrap text-xs leading-5 text-slate-500">{asset.content}</p>}</div>
      {reorder && <div className="flex items-center gap-1"><button type="button" title="上移" disabled={index === 0} onClick={() => moveContentItem(item.asset_id, item.media_type, -1)} className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-500 disabled:opacity-30">↑</button><button type="button" title="下移" disabled={index === items.length - 1} onClick={() => moveContentItem(item.asset_id, item.media_type, 1)} className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-500 disabled:opacity-30">↓</button></div>}
      <button type="button" onClick={() => removeItem(item.asset_id, item.media_type, role)} className="rounded border border-rose-200 px-2.5 py-1.5 text-xs text-rose-600 hover:bg-rose-50">移除</button>
    </div>
  })

  const audioPicker = <div className="flex flex-col gap-2 sm:flex-row">
    <select className={fieldClass + ' min-w-0 flex-1'} value={instructionAssetId} onChange={e => setInstructionAssetId(e.target.value)} disabled={isLoading}>
      <option value="">{isLoading ? '正在加载语料…' : '选择一条语音指令'}</option>
      {filteredAudio.map(asset => <option key={asset.asset_id} value={asset.asset_id}>{asset.name || asset.asset_id}</option>)}
    </select>
    <button type="button" disabled={!instructionAssetId} onClick={() => addAsset(instructionAssetId, 'audio', 'task_instruction')} className="rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-700 disabled:bg-slate-300">引用音频</button>
  </div>

  return <section className="space-y-5 rounded-xl border border-slate-200 bg-white p-5">
    <div><h2 className="text-sm font-semibold text-slate-800">测试输入配置</h2><p className="mt-1 text-xs leading-5 text-slate-500">将设备需要执行的指令与设备需要处理的内容分开配置。这里只引用语料库素材，不负责上传和管理原始素材，也不会改变执行流程中的音频播放步骤。</p></div>
    <section className="space-y-3 rounded-xl border border-blue-200 bg-blue-50/30 p-4">
      <div className="flex items-start gap-3"><span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-blue-100 text-xs font-semibold text-blue-700">01</span><div><h3 className="text-sm font-semibold text-slate-800">指令输入</h3><p className="mt-1 text-xs leading-5 text-slate-500">定义本次测试要求终端执行的任务，例如“打开对话翻译”或“介绍下光合作用”。</p></div></div>
      <div className="space-y-2"><div className="text-xs font-medium text-slate-600">选择指令输入方式</div><div className="grid grid-cols-2 gap-2"><button type="button" onClick={() => updateInstructionMode('text')} className={`rounded-lg border px-3 py-2.5 text-sm font-medium ${config.instruction_mode === 'text' ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600'}`}>文本</button><button type="button" onClick={() => updateInstructionMode('audio')} className={`rounded-lg border px-3 py-2.5 text-sm font-medium ${config.instruction_mode === 'audio' ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600'}`}>语音</button></div></div>
      {config.instruction_mode === 'text' ? <label className="block text-xs font-medium text-slate-600">指令文本<textarea className={fieldClass + ' mt-1.5 w-full'} rows={3} value={config.instruction_text} onChange={e => updateInstructionText(e.target.value)} placeholder="填写本次测试要发送给终端的任务指令…" /></label> : <div className="space-y-2"><div className="text-xs font-medium text-slate-600">从音频语料库选择语音指令</div>{audioPicker}{instructionAudios.length ? <div className="space-y-2">{renderRows(instructionAudios, 'task_instruction')}</div> : <p className="rounded-lg border border-dashed border-slate-300 bg-white px-3 py-4 text-center text-xs text-slate-400">尚未选择语音指令</p>}{instructionAudios.length > 0 && <div className="rounded-lg border border-slate-200 bg-white p-3"><div className="text-xs font-medium text-slate-600">音频文字内容</div><p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">{assetMap.get('audio:' + instructionAudios[0].asset_id)?.transcript || '该音频语料尚未填写转写文本。请到音频语料库管理界面补充。'}</p></div>}</div>}
    </section>
    <input className={fieldClass + ' w-full'} value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索语料名称或内容…" />
    <section className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/30 p-4">
      <div className="flex items-start gap-3"><span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-100 text-xs font-semibold text-emerald-700">02</span><div><h3 className="text-sm font-semibold text-slate-800">内容输入</h3><p className="mt-1 text-xs leading-5 text-slate-500">定义终端需要识别、翻译、总结或处理的素材。可以混合添加不同类型素材并调整处理顺序。</p></div></div>
      <div className="flex flex-col gap-2 sm:flex-row"><select className={fieldClass} value={contentType} onChange={e => { setContentType(e.target.value as MediaType); setContentAssetId('') }}>{mediaTypes.map(type => <option key={type} value={type}>{mediaLabels[type]}语料</option>)}</select><select className={fieldClass + ' min-w-0 flex-1'} value={contentAssetId} onChange={e => setContentAssetId(e.target.value)} disabled={isLoading}><option value="">{isLoading ? '正在加载语料…' : '选择待处理素材'}</option>{filteredContent.map(asset => <option key={asset.asset_id} value={asset.asset_id}>{asset.name || asset.asset_id}</option>)}</select><button type="button" disabled={!contentAssetId} onClick={() => addAsset(contentAssetId, contentType, 'processing_content')} className="rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-700 disabled:bg-slate-300">引用素材</button></div>
      {hasError && <p className="text-xs text-rose-600">部分语料类型加载失败，请稍后刷新重试。</p>}
      {!isLoading && filteredContent.length === 0 && <p className="text-xs text-slate-400">当前类型没有匹配的语料，可先到对应语料库添加素材。</p>}
      {contentItems.length ? <div className="space-y-2">{renderRows(contentItems, 'processing_content', true)}</div> : <div className="rounded-lg border border-dashed border-slate-300 bg-white/70 px-4 py-7 text-center text-sm text-slate-400">尚未添加待处理内容</div>}
    </section>
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3"><p className="max-w-2xl text-xs leading-5 text-slate-400">文字、图片、音频、视频和文件均可作为内容输入；只有音频支持作为语音指令。语料库的参考响应不会自动作为本用例预期输出。</p><button type="button" disabled={!dirty || saving} onClick={() => onSave(JSON.stringify(config, null, 2))} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:bg-slate-300">{saving ? '保存中…' : '保存输入配置'}</button></div>
  </section>
}
