import { useEffect, useMemo, useState } from 'react'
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
type InputConfig = { version: number; items: InputItem[] }

const fieldClass = 'rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-500/10'

function readConfig(raw: string): InputConfig {
  try {
    const parsed = JSON.parse(raw || '{}') as { version?: number; items?: InputItem[] }
    return { version: 1, items: Array.isArray(parsed.items) ? parsed.items.filter(item => item && item.media_type === 'audio' && item.source === 'audio_corpus' && item.asset_id) : [] }
  } catch {
    return { version: 1, items: [] }
  }
}

export default function InputAssetsEditor({ value, onSave, saving = false }: {
  value: string
  onSave: (json: string) => void
  saving?: boolean
}) {
  const [config, setConfig] = useState<InputConfig>(() => readConfig(value))
  const [search, setSearch] = useState('')
  const [selectedAssetId, setSelectedAssetId] = useState('')
  const [selectedRole, setSelectedRole] = useState<InputRole>('processing_content')
  const [dirty, setDirty] = useState(false)
  const assetsQuery = useQuery({
    queryKey: ['corpus-assets', 'audio', search],
    queryFn: () => fetchCorpusAssets({ media_type: 'audio', q: search, limit: 200 }),
  })
  const assets = assetsQuery.data?.items || []

  useEffect(() => {
    setConfig(readConfig(value))
    setDirty(false)
  }, [value])

  const availableAssets = useMemo(() => assets.filter(asset =>
    !config.items.some(item => item.asset_id === asset.asset_id && item.role === selectedRole),
  ), [assets, config.items, selectedRole])

  const addAsset = () => {
    const asset = assets.find(item => item.asset_id === selectedAssetId)
    if (!asset) return
    setConfig(current => ({
      version: 1,
      items: [...current.items, {
        media_type: 'audio', source: 'audio_corpus', asset_id: asset.asset_id,
        name: asset.name, role: selectedRole,
      }],
    }))
    setSelectedAssetId('')
    setDirty(true)
  }

  const updateItem = (index: number, patch: Partial<InputItem>) => {
    setConfig(current => ({ ...current, items: current.items.map((item, i) => i === index ? { ...item, ...patch } : item) }))
    setDirty(true)
  }
  const moveItem = (index: number, offset: number) => {
    setConfig(current => {
      const next = [...current.items]
      const target = index + offset
      if (target < 0 || target >= next.length) return current
      ;[next[index], next[target]] = [next[target], next[index]]
      return { ...current, items: next }
    })
    setDirty(true)
  }
  const removeItem = (index: number) => {
    setConfig(current => ({ ...current, items: current.items.filter((_, i) => i !== index) }))
    setDirty(true)
  }

  return (
    <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5">
      <div>
        <h2 className="text-sm font-semibold text-slate-800">输入素材</h2>
        <p className="mt-1 text-xs leading-5 text-slate-500">为当前测试用例指定任务输入。这里只引用语料库素材，不上传或修改原始语料，也不会改变执行流程中的音频播放步骤。</p>
      </div>

      <div className="grid gap-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3 md:grid-cols-[minmax(0,1fr)_180px_auto]">
        <div className="min-w-0 space-y-2">
          <input className={fieldClass + ' w-full'} value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索音频名称或转写内容" />
          <select className={fieldClass + ' w-full'} value={selectedAssetId} onChange={e => setSelectedAssetId(e.target.value)} disabled={assetsQuery.isLoading}>
            <option value="">{assetsQuery.isLoading ? '正在加载音频语料…' : '选择音频语料'}</option>
            {assets.map(asset => <option key={asset.asset_id} value={asset.asset_id}>{asset.name || asset.asset_id}</option>)}
          </select>
          {assetsQuery.isError && <p className="text-xs text-red-600">音频语料加载失败，请稍后重试。</p>}
          {!assetsQuery.isLoading && !assetsQuery.isError && assets.length === 0 && <p className="text-xs text-slate-400">没有找到音频语料，可先到左侧「音频语料库」添加素材。</p>}
        </div>
        <select className={fieldClass + ' h-fit'} value={selectedRole} onChange={e => setSelectedRole(e.target.value as InputRole)}>
          <option value="task_instruction">任务指令</option>
          <option value="processing_content">待处理内容</option>
        </select>
        <button type="button" disabled={!selectedAssetId} onClick={addAsset} className="h-fit rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300">添加素材</button>
      </div>

      {config.items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 px-4 py-8 text-center text-sm text-slate-400">尚未配置输入素材</div>
      ) : (
        <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
          {config.items.map((item, index) => {
            const asset: CorpusAssetRef | undefined = assets.find(row => row.asset_id === item.asset_id)
            return <div key={item.asset_id + ':' + index} className="space-y-2 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="flex h-6 w-6 items-center justify-center rounded-md bg-slate-100 text-xs text-slate-600">{index + 1}</span>
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-800">{asset?.name || item.name || '音频语料'}</span>
                <select className={fieldClass + ' py-1.5'} value={item.role} onChange={e => updateItem(index, { role: e.target.value as InputRole })}>
                  <option value="task_instruction">任务指令</option>
                  <option value="processing_content">待处理内容</option>
                </select>
                <div className="flex items-center gap-1">
                  <button type="button" title="上移" disabled={index === 0} onClick={() => moveItem(index, -1)} className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-500 disabled:opacity-30">↑</button>
                  <button type="button" title="下移" disabled={index === config.items.length - 1} onClick={() => moveItem(index, 1)} className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-500 disabled:opacity-30">↓</button>
                  <button type="button" onClick={() => removeItem(index)} className="rounded border border-rose-200 px-2 py-1 text-xs text-rose-600 hover:bg-rose-50">移除</button>
                </div>
              </div>
              {asset?.transcript && <div className="ml-8 rounded-md bg-slate-50 px-3 py-2 text-xs leading-5 text-slate-600"><span className="font-medium text-slate-500">音频转写：</span>{asset.transcript}</div>}
              {!asset && <p className="ml-8 text-xs text-amber-600">该素材当前未出现在查询结果中，保存时服务端会再次校验语料引用。</p>}
            </div>
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
        <p className="text-xs text-slate-400">素材顺序会保留；语料库的「参考响应」不会自动作为本用例预期输出。</p>
        <button type="button" disabled={!dirty || saving} onClick={() => onSave(JSON.stringify({ version: 1, items: config.items }, null, 2))} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300">{saving ? '保存中…' : '保存输入配置'}</button>
      </div>
    </section>
  )
}
