import { useQuery } from '@tanstack/react-query'
import {
  fetchAudioCorpusReferences,
  fetchManagedCorpusReferences,
  type CorpusReferenceCase,
  type ManagedCorpusType,
} from '../lib/api'

type CorpusReferenceType = ManagedCorpusType | 'audio'

export default function CorpusReferencesDialog({
  type,
  assetId,
  assetName,
  onClose,
}: {
  type: CorpusReferenceType
  assetId: string
  assetName: string
  onClose: () => void
}) {
  const query = useQuery({
    queryKey: ['corpus-references', type, assetId],
    queryFn: () => type === 'audio'
      ? fetchAudioCorpusReferences(assetId)
      : fetchManagedCorpusReferences(type, assetId),
    enabled: !!assetId,
  })
  const items: CorpusReferenceCase[] = query.data || []

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-label="语料引用详情" onClick={onClose}>
      <div className="max-h-[80vh] w-full max-w-xl overflow-hidden rounded-2xl bg-white shadow-2xl" onClick={event => event.stopPropagation()}>
        <div className="flex items-start justify-between border-b border-slate-100 px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-800">引用该语料的测试用例</h2>
            <p className="mt-1 truncate text-xs text-slate-500" title={assetName}>{assetName}</p>
          </div>
          <button type="button" onClick={onClose} className="ml-3 rounded-lg px-2 py-1 text-slate-400 hover:bg-slate-100">✕</button>
        </div>
        <div className="max-h-[60vh] overflow-y-auto p-5">
          {query.isLoading ? (
            <p className="py-8 text-center text-sm text-slate-400">正在查询引用关系…</p>
          ) : query.isError ? (
            <p className="py-8 text-center text-sm text-rose-600">引用关系加载失败，请关闭后重试。</p>
          ) : items.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-400">当前没有测试用例引用该语料。</p>
          ) : (
            <div className="space-y-2">
              <p className="mb-3 text-xs text-slate-500">共被 {items.length} 个测试用例引用。同一用例内无论引用几次，均只显示一次。</p>
              {items.map(item => (
                <div key={item.test_case_id} className="rounded-xl border border-slate-200 px-4 py-3">
                  <div className="text-sm font-medium text-slate-800">{item.test_case_name}</div>
                  <div className="mt-1 text-xs text-slate-500">所属套件：{item.suite_name}</div>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="flex justify-end border-t border-slate-100 px-5 py-3">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-xs text-slate-600 hover:bg-slate-50">关闭</button>
        </div>
      </div>
    </div>
  )
}
