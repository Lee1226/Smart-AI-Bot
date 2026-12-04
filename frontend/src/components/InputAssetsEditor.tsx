import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { fetchCorpusAssets, type CorpusAssetRef } from '../lib/api'

type InputRole = 'task_instruction' | 'processing_content'
type InputItem = {
  media_type: 'audio'
  source: 'audio_corpus'
  asset_id: string
  name: string
  role: InputRole
}
type InstructionMode = 'text' | 'audio'
type InputConfig = { version: number; instruction_mode: InstructionMode; instruction_text: string; items: InputItem[] }

const fieldClass = 'rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-700 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-500/10'

function readConfig(raw: string): InputConfig {
  try {
    const parsed = JSON.parse(raw || '{}') as { version?: number; instruction_mode?: InstructionMode; instruction_text?: string; items?: InputItem[] }
    const items = Array.isArray(parsed.items)
      ? parsed.items.filter(item =>
          item && item.media_type === 'audio' && item.source === 'audio_corpus' &&
          !!item.asset_id && (item.role === 'task_instruction' || item.role === 'processing_content'))
      : []
    const hasVoiceInstruction = items.some(item => item.role === 'task_instruction')
    const instruction_mode: InstructionMode = parsed.instruction_mode === 'audio' || (!parsed.instruction_mode && hasVoiceInstruction) ? 'audio' : 'text'
    return {
      version: 1,
      instruction_mode,
      instruction_text: instruction_mode === 'text' && typeof parsed.instruction_text === 'string' ? parsed.instruction_text : '',
      items: instruction_mode === 'audio' ? items : items.filter(item => item.role !== 'task_instruction'),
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
  const [dirty, setDirty] = useState(false)
  const assetsQuery = useQuery({
    queryKey: ['corpus-assets', 'audio'],
    queryFn: () => fetchCorpusAssets({ media_type: 'audio', limit: 200 }),
  })
  const assets = assetsQuery.data?.items || []
  const filteredAssets = assets.filter(asset => `${asset.name} ${asset.transcript || ''}`.toLowerCase().includes(search.trim().toLowerCase()))
  const instructionAudios = config.items.filter(item => item.role === 'task_instruction')
  const contentItems = config.items.filter(item => item.role === 'processing_content')

  useEffect(() => {
    setConfig(readConfig(value))
    setDirty(false)
  }, [value])

  const updateInstructionMode = (instruction_mode: InstructionMode) => {
    setConfig(current => ({
      ...current,
      instruction_mode,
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

  const addAudio = (assetId: string, role: InputRole) => {
    const asset = assets.find(item => item.asset_id === assetId)
    if (!asset || config.items.some(item => item.asset_id === assetId && item.role === role)) return
    setConfig(current => ({
      ...current,
      items: [...(role === 'task_instruction' ? current.items.filter(item => item.role !== 'task_instruction') : current.items), {
        media_type: 'audio',
        source: 'audio_corpus',
        asset_id: asset.asset_id,
        name: asset.name,
        role,
      }],
    }))
    if (role === 'task_instruction') setInstructionAssetId('')
    else setContentAssetId('')
    setDirty(true)
  }

  const removeItem = (assetId: string, role: InputRole) => {
    setConfig(current => ({
      ...current,
      items: current.items.filter(item => !(item.asset_id === assetId && item.role === role)),
    }))
    setDirty(true)
  }

  const moveContentItem = (assetId: string, offset: number) => {
    setConfig(current => {
      const indexes = current.items.map((item, index) => item.role === 'processing_content' ? index : -1).filter(index => index >= 0)
      const currentIndex = current.items.findIndex(item => item.asset_id === assetId && item.role === 'processing_content')
      const position = indexes.indexOf(currentIndex)
      const targetPosition = position + offset
      if (position < 0 || targetPosition < 0 || targetPosition >= indexes.length) return current
      const next = [...current.items]
      const targetIndex = indexes[targetPosition]
      ;[next[currentIndex], next[targetIndex]] = [next[targetIndex], next[currentIndex]]
      return { ...current, items: next }
    })
    setDirty(true)
  }

  const renderAudioRows = (items: InputItem[], role: InputRole, reorder = false) => items.map((item, index) => {
    const asset: CorpusAssetRef | undefined = assets.find(row => row.asset_id === item.asset_id)
    return (
      <div key={item.asset_id + ':' + role + ':' + index} className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-white p-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-slate-800">{asset?.name || item.name || '音频语料'}</div>
          {asset?.transcript
            ? <p className="mt-1 line-clamp-2 text-xs leading-5 text-slate-500">转写文本：{asset.transcript}</p>
            : <p className="mt-1 text-xs text-slate-400">{asset ? '该音频尚未填写转写文本' : '该素材暂未出现在当前查询结果中'}</p>}
        </div>
        {reorder && <div className="flex items-center gap-1">
          <button type="button" title="上移" disabled={index === 0} onClick={() => moveContentItem(item.asset_id, -1)} className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-500 disabled:opacity-30">↑</button>
          <button type="button" title="下移" disabled={index === items.length - 1} onClick={() => moveContentItem(item.asset_id, 1)} className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-500 disabled:opacity-30">↓</button>
        </div>}
        <button type="button" onClick={() => removeItem(item.asset_id, role)} className="rounded border border-rose-200 px-2.5 py-1.5 text-xs text-rose-600 hover:bg-rose-50">移除</button>
      </div>
    )
  })

  const audioPicker = (selectedId: string, onSelect: (id: string) => void, onAdd: () => void, label: string) => (
    <div className="flex flex-col gap-2 sm:flex-row">
      <select className={fieldClass + ' min-w-0 flex-1'} value={selectedId} onChange={event => onSelect(event.target.value)} disabled={assetsQuery.isLoading}>
        <option value="">{assetsQuery.isLoading ? '正在加载音频语料…' : label}</option>
        {filteredAssets.map(asset => <option key={asset.asset_id} value={asset.asset_id}>{asset.name || asset.asset_id}</option>)}
      </select>
      <button type="button" disabled={!selectedId} onClick={onAdd} className="rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300">引用音频</button>
    </div>
  )

  return (
    <section className="space-y-5 rounded-xl border border-slate-200 bg-white p-5">
      <div>
        <h2 className="text-sm font-semibold text-slate-800">测试输入配置</h2>
        <p className="mt-1 text-xs leading-5 text-slate-500">将设备需要执行的指令与设备需要处理的内容分开配置。这里只引用语料库素材或填写文本，不负责上传和管理原始素材，也不会改变执行流程中的音频播放步骤。</p>
      </div>

      <section className="space-y-3 rounded-xl border border-blue-200 bg-blue-50/30 p-4">
        <div className="flex items-start gap-3">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-blue-100 text-xs font-semibold text-blue-700">01</span>
          <div>
            <h3 className="text-sm font-semibold text-slate-800">指令输入</h3>
            <p className="mt-1 text-xs leading-5 text-slate-500">定义本次测试要求终端执行的任务，例如“打开对话翻译”或“介绍下光合作用”。</p>
          </div>
        </div>
        <div className="space-y-2">
          <div className="text-xs font-medium text-slate-600">选择指令输入方式</div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => updateInstructionMode('text')} className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors ${config.instruction_mode === 'text' ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'}`}>文本</button>
            <button type="button" onClick={() => updateInstructionMode('audio')} className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors ${config.instruction_mode === 'audio' ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'}`}>语音</button>
          </div>
        </div>
        {config.instruction_mode === 'text' ? (
          <label className="block text-xs font-medium text-slate-600">
            指令文本
            <textarea className={fieldClass + ' mt-1.5 w-full'} rows={3} value={config.instruction_text} onChange={event => updateInstructionText(event.target.value)} placeholder="填写本次测试要发送给终端的任务指令…" />
          </label>
        ) : (
          <div className="space-y-2">
            <div className="text-xs font-medium text-slate-600">从音频语料库选择语音指令</div>
            {audioPicker(instructionAssetId, setInstructionAssetId, () => addAudio(instructionAssetId, 'task_instruction'), '选择一条语音指令')}
            {instructionAudios.length > 0
              ? <div className="space-y-2">{renderAudioRows(instructionAudios, 'task_instruction')}</div>
              : <p className="rounded-lg border border-dashed border-slate-300 bg-white px-3 py-4 text-center text-xs text-slate-400">尚未选择语音指令</p>}
            {instructionAudios.length > 0 && (() => {
              const selected = assets.find(asset => asset.asset_id === instructionAudios[0].asset_id)
              return (
                <div className="rounded-lg border border-slate-200 bg-white p-3">
                  <div className="text-xs font-medium text-slate-600">音频文字内容（语料库转写）</div>
                  <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">{selected?.transcript || '该音频语料尚未填写转写文本。请到音频语料库管理界面补充。'}</p>
                  <p className="mt-2 text-xs text-slate-400">此处仅展示语料库中已保存的转写内容，不支持在本配置中编辑。</p>
                </div>
              )
            })()}
          </div>
        )}
      </section>

      <input className={fieldClass + ' w-full'} value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索音频语料名称或转写内容…" />

      <section className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/30 p-4">
        <div className="flex items-start gap-3">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-100 text-xs font-semibold text-emerald-700">02</span>
          <div>
            <h3 className="text-sm font-semibold text-slate-800">内容输入</h3>
            <p className="mt-1 text-xs leading-5 text-slate-500">定义终端需要识别、翻译、总结或处理的素材。可以添加多条素材并调整处理顺序。</p>
          </div>
        </div>
        {audioPicker(contentAssetId, setContentAssetId, () => addAudio(contentAssetId, 'processing_content'), '从音频语料库选择待处理音频')}
        {assetsQuery.isError && <p className="text-xs text-rose-600">音频语料加载失败，请稍后重试。</p>}
        {!assetsQuery.isLoading && !assetsQuery.isError && filteredAssets.length === 0 && <p className="text-xs text-slate-400">没有匹配的音频语料。可以先到左侧「语料库 → 音频语料库」添加素材。</p>}
        {contentItems.length > 0
          ? <div className="space-y-2">{renderAudioRows(contentItems, 'processing_content', true)}</div>
          : <div className="rounded-lg border border-dashed border-slate-300 bg-white/70 px-4 py-7 text-center text-sm text-slate-400">尚未添加待处理内容</div>}
      </section>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
        <p className="max-w-2xl text-xs leading-5 text-slate-400">当前可引用的语料类型为音频；文字可直接填写在指令输入中。图片、视频和文件语料库接入后，将沿用内容输入区的素材列表结构。语料库的「参考响应」不会自动作为本用例预期输出。</p>
        <button type="button" disabled={!dirty || saving} onClick={() => onSave(JSON.stringify(config, null, 2))} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300">{saving ? '保存中…' : '保存输入配置'}</button>
      </div>
    </section>
  )
}
