import { useState } from 'react'

type EvaluationView = 'pending' | 'history'

const EMPTY_METRICS = [
  { label: '待评测', description: '已完成执行且符合评分条件' },
  { label: '评测中', description: '正在调用评分模型' },
  { label: '已完成', description: '已生成有效评分结果' },
  { label: '评测失败', description: '需要检查并重新评测' },
]

export default function AIRatingEvaluation() {
  const [view, setView] = useState<EvaluationView>('pending')

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">AI评测</h1>
          <p className="mt-1 text-sm text-slate-500">对测试用例的实际执行结果进行独立质量评测，查看评分结果和历史记录。</p>
        </div>
      </div>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {EMPTY_METRICS.map((item) => (
          <div key={item.label} className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
            <div className="text-xs font-medium text-slate-500">{item.label}</div>
            <div className="mt-2 text-2xl font-semibold leading-none text-slate-300">—</div>
            <div className="mt-2 text-[11px] text-slate-400">{item.description}</div>
          </div>
        ))}
      </section>

      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 pt-4">
          <div className="flex items-center gap-5" role="tablist" aria-label="AI评测列表">
            <button type="button" role="tab" aria-selected={view === 'pending'}
              onClick={() => setView('pending')}
              className={`border-b-2 px-1 pb-3 text-sm font-semibold transition-colors ${view === 'pending' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>
              待评测
            </button>
            <button type="button" role="tab" aria-selected={view === 'history'}
              onClick={() => setView('history')}
              className={`border-b-2 px-1 pb-3 text-sm font-semibold transition-colors ${view === 'history' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>
              评测记录
            </button>
          </div>
          <span className="pb-3 text-xs text-slate-400">按测试用例执行结果管理</span>
        </div>

        {view === 'pending' ? (
          <div className="px-5 py-12 text-center">
            <div className="mx-auto grid h-12 w-12 place-items-center rounded-xl bg-blue-50 text-2xl text-blue-600" aria-hidden="true">◎</div>
            <h2 className="mt-4 text-sm font-semibold text-slate-800">待评测结果</h2>
            <p className="mx-auto mt-2 max-w-lg text-xs leading-5 text-slate-500">
              这里将展示已完成执行、已配置有效评分规则，并且具备必要输入和实际输出的测试用例结果。
            </p>
            <p className="mt-3 text-[11px] text-slate-400">待评测数据将在评分数据接口接入后显示。</p>
          </div>
        ) : (
          <div className="px-5 py-12 text-center">
            <div className="mx-auto grid h-12 w-12 place-items-center rounded-xl bg-slate-100 text-2xl text-slate-500" aria-hidden="true">◷</div>
            <h2 className="mt-4 text-sm font-semibold text-slate-800">评测历史记录</h2>
            <p className="mx-auto mt-2 max-w-lg text-xs leading-5 text-slate-500">
              这里将保存每一次 AI 评测，包括评分状态、使用的规则和模型、维度得分及评测时间。同一执行结果重复评测时会生成新的历史记录。
            </p>
            <p className="mt-3 text-[11px] text-slate-400">评测记录将在评分执行能力接入后显示。</p>
          </div>
        )}
      </section>

      <div className="rounded-lg border border-blue-100 bg-blue-50/60 px-4 py-3 text-xs leading-5 text-blue-800">
        <span className="font-semibold">评测对象说明：</span>
        AI评测以单条测试用例执行结果为单位，不改变原始测试任务的执行状态；重新评测会保留新的独立评分记录，不覆盖历史结果。
      </div>
    </div>
  )
}
