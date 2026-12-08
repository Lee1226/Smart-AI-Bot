import { useEffect, useState } from 'react'
import { api, type Device } from '../lib/api'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  updateExecutionPlan, ExecutionPlanStep, ExecutionPlanIntent,
  createExecutionPlan, fetchAppCatalog, fetchExecutionPlans, runExecutionPlan,
} from '../lib/api'
import { useT } from '../lib/i18n'
import LifecycleActionEditor, { type LifecycleAction } from './LifecycleActionEditor'
import AudioCorpusPicker from './AudioCorpusPicker'
import { ExecutionModelSelect, useExecutionModels } from './ExecutionModelSelect'
import type { AudioPlaybackTurn } from '../lib/api'

const STATUS_STYLE: Record<string, string> = {
  draft: 'bg-amber-100 text-amber-700',
  validated: 'bg-green-100 text-green-700',
  deprecated: 'bg-gray-100 text-gray-500',
}

const ACTIONS = [
  { value: 'tap', label: '点击控件' },
  { value: 'long_press', label: '长按屏幕位置' },
  { value: 'input_text', label: '输入文本' },
  { value: 'swipe', label: '滑动屏幕' },
  { value: 'scroll', label: '滚动页面' },
  { value: 'start_app', label: '系统启动应用' },
  { value: 'press_key', label: '按下按键' },
  { value: 'global_action', label: '系统操作' },
  { value: 'audio_play', label: '播放音频语料' },
]

const fieldClass = 'w-full min-w-0 rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2.5 text-sm text-slate-700 outline-none transition focus:border-blue-400 focus:bg-white focus:ring-4 focus:ring-blue-500/10'
const labelClass = 'mb-1.5 block text-xs font-semibold text-slate-600'

function asNumber(value: unknown): string {
  return value === undefined || value === null ? '' : String(value)
}

function hasValidTapCoordinates(step: ExecutionPlanStep): boolean {
  const fallbackCoordinates = (step.fallback?.coordinates || {}) as Record<string, unknown>
  const x = fallbackCoordinates.x !== undefined && fallbackCoordinates.x !== null && fallbackCoordinates.x !== '' ? fallbackCoordinates.x : step.args?.x
  const y = fallbackCoordinates.y !== undefined && fallbackCoordinates.y !== null && fallbackCoordinates.y !== '' ? fallbackCoordinates.y : step.args?.y
  return [x, y].every(value => value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value)))
}

function hasAnyTapCoordinate(step: ExecutionPlanStep): boolean {
  const fallbackCoordinates = (step.fallback?.coordinates || {}) as Record<string, unknown>
  const x = fallbackCoordinates.x !== undefined && fallbackCoordinates.x !== null && fallbackCoordinates.x !== '' ? fallbackCoordinates.x : step.args?.x
  const y = fallbackCoordinates.y !== undefined && fallbackCoordinates.y !== null && fallbackCoordinates.y !== '' ? fallbackCoordinates.y : step.args?.y
  return [x, y].some(value => value !== undefined && value !== null && value !== '')
}

function hasTapLocator(step: ExecutionPlanStep): boolean {
  const locator = (step.locator || {}) as Record<string, unknown>
  return ['resource_id', 'resourceId', 'text', 'content_description', 'contentDescription'].some(
    key => typeof locator[key] === 'string' && String(locator[key]).trim().length > 0,
  )
}

function hasValidLongPressDuration(step: ExecutionPlanStep): boolean {
  const duration = Number(step.args?.duration_ms ?? 1000)
  return Number.isInteger(duration) && duration >= 500 && duration <= 10000
}

function hasValidLongPressCoordinates(step: ExecutionPlanStep): boolean {
  return ['x', 'y'].every(key => {
    const value = step.args?.[key]
    return value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value))
  }) && step.args?.coordinate_space === 'device_px'
}

function hasValidSwipeCoordinates(step: ExecutionPlanStep): boolean {
  return ['x1', 'y1', 'x2', 'y2'].every(key => {
    const value = step.args?.[key]
    return value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value))
  })
}

export default function ExecutionPlanManager({ caseId, expectedResult, platform, device }: { caseId: string; expectedResult: string; platform: string; device: Device | null }) {
  const t = useT()
  const qc = useQueryClient()
  const [planId, setPlanId] = useState('')
  const [editing, setEditing] = useState(false)
  const [draftSteps, setDraftSteps] = useState<ExecutionPlanStep[]>([])
  const [draftPreActions, setDraftPreActions] = useState<LifecycleAction[]>([])
  const [draftPostActions, setDraftPostActions] = useState<LifecycleAction[]>([])
  const [draftExpected, setDraftExpected] = useState('')
  const [editError, setEditError] = useState('')
  const [targetStepIndex, setTargetStepIndex] = useState(0)
  const [draggingStepIndex, setDraggingStepIndex] = useState<number | null>(null)
  const [dropIndicator, setDropIndicator] = useState<{ index: number; position: 'before' | 'after' } | null>(null)
  const [executingStep, setExecutingStep] = useState<number | null>(null)
  const [executionLogs, setExecutionLogs] = useState<Array<{ id: string; time: string; step: number; status: 'success' | 'error'; message: string }>>([])
  const [modelId, setModelId] = useState('')
  const { models } = useExecutionModels()
  const selectedModel = models.find(item => item.id === modelId)

  useEffect(() => {
    if (draggingStepIndex === null) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDraggingStepIndex(null)
        setDropIndicator(null)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [draggingStepIndex])

  const { data: plans = [], isLoading: plansLoading } = useQuery({
    queryKey: ['case-execution-plans', caseId],
    queryFn: () => fetchExecutionPlans(caseId),
    enabled: !!caseId,
  })
  const selectedPlan = plans.find(p => p.id === planId) || plans[0]
  const { data: testApps = [], isLoading: appsLoading, isError: appsError } = useQuery({
    queryKey: ['app-catalog', device?.id || 'account'],
    // The catalog is account-scoped; it can be loaded even before a device is selected.
    // When a device is selected, the same endpoint also returns its installation state.
    queryFn: () => fetchAppCatalog(device?.platform === 'android' && device.connection_type === 'adb_usb' ? device.id : undefined),
    enabled: !device || (device.platform === 'android' && device.connection_type === 'adb_usb'),
    staleTime: 0,
    refetchOnWindowFocus: true,
  })
  const selectableTestApps = testApps.filter(app => app.is_test_app)
  const invalidate = async () => {
    await qc.invalidateQueries({ queryKey: ['case-execution-plans', caseId] })
  }
  const createMut = useMutation({
    mutationFn: () => createExecutionPlan(caseId, platform),
    onSuccess: async plan => {
      setPlanId(plan.id)
      setDraftSteps([])
      setDraftPreActions([])
      setDraftPostActions([])
      setDraftExpected('')
      setEditing(true)
      await invalidate()
    },
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(e)
      alert(t(`创建执行流程失败：${msg}`, `Failed to create execution flow: ${msg}`))
    },
  })
  const saveMut = useMutation({
    mutationFn: (body: { steps: ExecutionPlanStep[]; metadata: Record<string, unknown>; warnings: string[]; platform: string }) =>
      updateExecutionPlan(selectedPlan!.id, body),
    onSuccess: async plan => {
      setPlanId(plan.id)
      setEditing(false)
      setEditError('')
      await invalidate()
    },
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(e)
      alert(t(`保存执行流程失败：${msg}`, `Failed to save execution flow: ${msg}`))
    },
  })

  const runMut = useMutation({
    mutationFn: () => {
      if (!selectedPlan || !device) throw new Error('请先选择已连接的测试设备')
      if (!selectedModel) throw new Error('请先从模型仓库选择一个可用模型')
      return runExecutionPlan(selectedPlan.id, { device_id: device.id, model_id: modelId, max_steps: 8 })
    },
    onSuccess: run => {
      alert(t(`执行任务已创建：${run.id}，可在测试运行记录中查看进度和结果。`, `Run created: ${run.id}. Track progress and results in Run History.`))
      qc.invalidateQueries({ queryKey: ['runs'] })
    },
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || String(e)
      alert(t(`执行流程启动失败：${msg}`, `Failed to start execution flow: ${msg}`))
    },
  })

  const beginEdit = () => {
    if (!selectedPlan) return
    setTargetStepIndex(0)
    setDraftPreActions(Array.isArray(selectedPlan.metadata?.pre_actions) ? selectedPlan.metadata.pre_actions as LifecycleAction[] : [])
    setDraftPostActions(Array.isArray(selectedPlan.metadata?.post_actions) ? selectedPlan.metadata.post_actions as LifecycleAction[] : [])
    setDraftExpected(String(selectedPlan.metadata?.expected || ''))
    setDraftSteps(selectedPlan.steps.map(step => {
      const normalized: ExecutionPlanStep = {
        ...step,
        args: { ...(step.args || {}) },
        locator: { ...(step.locator || {}) },
        intent: step.intent ? { ...step.intent } : { description: '', expected_result: '', source: 'legacy_import', status: 'needs_confirmation' },
        fallback: step.action === 'swipe' ? null : step.fallback ? { ...step.fallback } : null,
        wait_condition: step.wait_condition ? { ...step.wait_condition } : null,
        verification: step.verification ? { ...step.verification } : null,
      }
      // Older coordinate-only taps had no explicit mode flag.
      if (['tap', 'tap_element'].includes(normalized.action) && !hasTapLocator(normalized) && hasValidTapCoordinates(normalized)) {
        normalized.force_coordinate = true
      }
      if (normalized.action === 'long_press') {
        normalized.locator = {}
        normalized.fallback = null
        normalized.force_coordinate = undefined
      }
      return normalized
    }))
    setEditError('')
    setEditing(true)
  }

  const patchStep = (index: number, patch: Partial<ExecutionPlanStep>) => {
    setDraftSteps(current => current.map((step, i) => i === index ? { ...step, ...patch } : step))
  }
  const patchArgs = (index: number, key: string, value: unknown) => {
    const step = draftSteps[index]
    patchStep(index, { args: { ...(step.args || {}), [key]: value } })
  }
  const patchLocator = (index: number, key: string, value: unknown) => {
    const step = draftSteps[index]
    patchStep(index, { locator: { ...(step.locator || {}), [key]: value } })
  }
  const patchIntent = (index: number, patch: Partial<ExecutionPlanIntent>) => {
    const step = draftSteps[index]
    const current: ExecutionPlanIntent = step.intent || { description: '', expected_result: '', source: 'legacy_import', status: 'needs_confirmation' }
    const contentEdited = patch.description !== undefined || patch.expected_result !== undefined
    patchStep(index, { intent: { ...current, ...patch, ...(contentEdited ? { source: 'user_edited', status: 'needs_confirmation' } : {}) } })
  }
  const patchCoordinate = (index: number, key: string, value: string) => {
    const step = draftSteps[index]
    if (step.action === 'long_press') {
      patchStep(index, {
        args: { ...(step.args || {}), [key]: value === '' ? '' : Number(value), coordinate_space: 'device_px' },
        fallback: null,
      })
      return
    }
    const fallback = (step.fallback || { type: 'coordinate', coordinates: {} }) as Record<string, unknown>
    const coordinates = { ...((fallback.coordinates as Record<string, unknown>) || {}), [key]: value === '' ? '' : Number(value) }
    // New and edited coordinates in execution flows always use native device pixels.
    patchStep(index, {
      args: { ...(step.args || {}), [key]: value === '' ? '' : Number(value), coordinate_space: 'device_px' },
      fallback: { ...fallback, type: 'coordinate', coordinates, coordinate_space: 'device_px' },
    })
  }
  const patchSwipeCoordinate = (index: number, key: 'x1' | 'y1' | 'x2' | 'y2', value: string) => {
    const step = draftSteps[index]
    const nextValue = value === '' ? '' : Number(value)
    patchStep(index, {
      args: { ...(step.args || {}), [key]: nextValue, coordinate_space: 'device_px' },
      fallback: null,
    })
  }
  const patchWait = (index: number, value: string) => {
    patchStep(index, { wait_condition: value === '' ? null : { type: 'delay', duration_ms: Math.max(0, Number(value) || 0) } })
  }
  const moveStep = (index: number, delta: number) => {
    const target = index + delta
    if (target < 0 || target >= draftSteps.length) return
    setTargetStepIndex(current => current === index ? target : current === target ? index : current)
    setDraftSteps(current => {
      const next = [...current]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next.map((step, i) => ({ ...step, sequence: i + 1 }))
    })
  }
  const reorderStep = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || from >= draftSteps.length || to >= draftSteps.length) return
    setDraftSteps(current => {
      const next = [...current]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      return next.map((step, index) => ({ ...step, sequence: index + 1 }))
    })
    setTargetStepIndex(current =>
      current === from ? to
        : current > from && current <= to ? current - 1
          : current < from && current >= to ? current + 1
            : current
    )
  }

  const addStep = () => {
    setTargetStepIndex(draftSteps.length)
    setDraftSteps(current => [...current, {
      step_id: `manual_${Date.now()}`, sequence: current.length + 1,
      action: 'tap', args: { coordinate_space: 'device_px' }, executor: 'deterministic',
      locator: {}, fallback: null, precondition: null,
      wait_condition: null, verification: null, on_failure: 'fail',
      intent: { description: '', expected_result: '', source: 'manual', status: 'needs_confirmation' },
      import_status: 'manual',
    }])
  }
  const removeStep = (index: number) => {
    setDraftSteps(current => current.filter((_, i) => i !== index).map((step, i) => ({ ...step, sequence: i + 1 })))
    setTargetStepIndex(current => Math.max(0, current > index ? current - 1 : current === index ? Math.min(index, draftSteps.length - 2) : current))
  }
  const executeDeviceStep = async (step: ExecutionPlanStep, index: number) => {
    if (!device || device.platform !== 'android' || device.connection_type !== 'adb_usb') {
      setExecutionLogs(current => [{ id: String(Date.now()), time: new Date().toLocaleTimeString(), step: index + 1, status: 'error', message: '仅支持已连接的 Android 本机 ADB 设备' }, ...current])
      return
    }
    if (executingStep !== null) return
    setExecutingStep(index)
    const addLog = (status: 'success' | 'error', message: string) =>
      setExecutionLogs(current => [{ id: String(Date.now()) + Math.random(), time: new Date().toLocaleTimeString(), step: index + 1, status, message }, ...current].slice(0, 30))
    try {
      const args = { ...(step.args || {}) } as Record<string, any>
      const locator = (step.locator || {}) as Record<string, any>
      let action = step.action
      if (['tap', 'tap_element'].includes(action)) {
        if (step.force_coordinate && !hasValidTapCoordinates(step)) throw new Error('坐标优先模式必须填写有效的 X/Y 坐标。')
        if (!step.force_coordinate && !hasTapLocator(step)) throw new Error('控件优先模式必须填写 Resource ID、控件文本或控件描述。')
        if (!step.force_coordinate && hasAnyTapCoordinate(step) && !hasValidTapCoordinates(step)) throw new Error('坐标兜底必须同时填写有效的 X/Y 坐标。')
        if (action === 'long_press' && (!Number.isFinite(Number(args.duration_ms ?? 1000)) || Number(args.duration_ms ?? 1000) < 500 || Number(args.duration_ms ?? 1000) > 10000)) throw new Error('长按时长必须在 500–10000 毫秒之间。')
      }
      if (action === 'long_press') {
        if (!hasValidLongPressCoordinates(step)) throw new Error('长按必须填写有效的设备物理像素 X/Y 坐标。')
        if (!hasValidLongPressDuration(step)) throw new Error('长按时长必须为 500–10000 毫秒的整数。')
        const { data } = await api.post('/recorder/gesture', {
          device_id: device.id,
          action: 'long_press',
          args: { x: Number(args.x), y: Number(args.y), duration_ms: Number(args.duration_ms ?? 1000), coordinate_space: 'device_px' },
        })
        addLog('success', data.description || `已在设备物理像素坐标 (${args.x}, ${args.y}) 长按 ${args.duration_ms ?? 1000} ms`)
        return
      }
      if (action === 'wait') {
        const ms = Number(step.wait_condition?.duration_ms || args.duration_ms || 0)
        await new Promise(resolve => window.setTimeout(resolve, Math.max(0, Math.min(ms, 60000))))
        addLog('success', `等待 ${ms} ms 完成`)
        return
      }
      if (action === 'swipe') {
        if (!hasValidSwipeCoordinates(step)) throw new Error('滑动步骤必须在 args 中填写有效的起点和终点坐标。')
        if (args.coordinate_space !== 'device_px') throw new Error('滑动坐标必须使用设备物理像素，请重新录入滑动坐标。')
      }
      if (['tap', 'tap_element'].includes(action) && step.force_coordinate) {
        const coordinates = (step.fallback?.coordinates || {}) as Record<string, unknown>
        const x = coordinates.x !== undefined && coordinates.x !== null && coordinates.x !== '' ? coordinates.x : args.x
        const y = coordinates.y !== undefined && coordinates.y !== null && coordinates.y !== '' ? coordinates.y : args.y
        if (x === undefined || y === undefined || x === null || y === null || x === '' || y === '') {
          throw new Error(action === 'long_press' ? '已启用长按坐标优先，但该步骤没有有效的 X/Y 坐标。' : '已启用强制坐标点击，但该步骤没有有效的 X/Y 坐标。')
        }
        const coordinateSpace = (step.fallback?.coordinate_space || args.coordinate_space) === 'device_px' ? 'device_px' : 'model_image_px'
        const gestureAction = action === 'long_press' ? 'long_press' : 'tap'
        const { data } = await api.post('/recorder/gesture', {
          device_id: device.id, action: gestureAction,
          args: { x: Number(x), y: Number(y), coordinate_space: coordinateSpace, ...(action === 'long_press' ? { duration_ms: Number(args.duration_ms ?? 1000) } : {}) },
        })
        addLog('success', data.description || (action === 'long_press' ? `已长按坐标 (${x}, ${y})` : `已直接点击坐标 (${x}, ${y})`))
        return
      }
      if (action === 'tap' || action === 'tap_element' || action === 'input_text') {
        let elements: Array<Record<string, any>> = []
        try {
          const { data: tree } = await api.get<{ elements: Array<Record<string, any>> }>(`/recorder/elements?device_id=${encodeURIComponent(device.id)}`)
          elements = Array.isArray(tree.elements) ? tree.elements : []
        } catch (error) {
          if (action === 'input_text' || !hasValidTapCoordinates(step)) throw error
        }
        const keys = [
          ['resourceId', locator.resource_id || locator.resourceId],
          ['text', locator.text],
          ['contentDescription', locator.content_description || locator.contentDescription],
        ].filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !!entry[1].trim())
        let matches: Array<Record<string, any>> = []
        let matchedBy = ''
        let ambiguousLocator = false
        for (const [key, value] of keys) {
          const found = elements.filter(element => String(element[key] || '').includes(value) && element.visible !== false && element.enabled !== false)
          if (found.length === 1) { matches = found; matchedBy = key; break }
          if (found.length > 1) ambiguousLocator = true
        }
        if (action === 'input_text') {
          if (!matchedBy || matches.length !== 1) throw new Error(matches.length > 1 ? '输入目标定位存在歧义，请补充 Resource ID。' : '输入步骤未找到唯一的目标控件。')
          const target = matches[0]
          if (target.visible === false || target.enabled === false) throw new Error('目标控件不可见或已禁用，已阻止操作。')
          if (typeof args.text !== 'string' || !args.text.length) throw new Error('输入步骤缺少文本内容。')
          await api.post('/recorder/action', { device_id: device.id, action: 'tap_element', args: { index: target.index } })
          const { data } = await api.post('/recorder/action', { device_id: device.id, action: 'input_text', args: { text: args.text, clear: !!args.clear } })
          addLog('success', data.description || '控件已聚焦并输入文本')
          return
        }
        if (matchedBy && matches.length === 1) {
          const target = matches[0]
          if (target.visible === false || target.enabled === false) throw new Error('目标控件不可见或已禁用，已阻止操作。')
          if (matchedBy === 'contentDescription') {
            await api.post('/recorder/action', { device_id: device.id, action: 'tap_element', args: { index: target.index } })
          } else if (Number.isFinite(Number(target.cx)) && Number.isFinite(Number(target.cy)) && !(Number(target.cx) === 0 && Number(target.cy) === 0)) {
            // Resource ID/Text replay taps the matched element center in the formal runner.
            await api.post('/recorder/action', {
              device_id: device.id, action: 'tap',
              args: { x: Number(target.cx), y: Number(target.cy), coordinate_space: 'device_px' },
            })
          } else {
            matchedBy = ''
          }
          if (matchedBy) {
            addLog('success', `已通过${matchedBy}定位并点击控件：${target.text || target.contentDescription || target.resourceId || target.className}`)
            return
          }
        }
        const coordinates = (step.fallback?.coordinates || {}) as Record<string, unknown>
        const x = coordinates.x !== undefined && coordinates.x !== null && coordinates.x !== '' ? coordinates.x : args.x
        const y = coordinates.y !== undefined && coordinates.y !== null && coordinates.y !== '' ? coordinates.y : args.y
        if (x !== undefined && y !== undefined && x !== null && y !== null && x !== '' && y !== '') {
          const coordinateSpace = (step.fallback?.coordinate_space || args.coordinate_space) === 'device_px' ? 'device_px' : 'model_image_px'
          const { data } = await api.post('/recorder/gesture', {
            device_id: device.id, action: 'tap',
            args: { x: Number(x), y: Number(y), coordinate_space: coordinateSpace },
          })
          addLog('success', data.description || `控件定位未命中，已使用坐标兜底 (${x}, ${y})`)
          return
        }
        if (ambiguousLocator) throw new Error('定位到多个同名控件，且未配置坐标兜底；请补充 Resource ID。')
        throw new Error(keys.length ? '当前页面未找到目标控件，且未配置坐标兜底。' : '该步骤没有控件定位条件或有效坐标。')
      } else if (action === 'start_app') {
        const pkg = String(args.package_name || args.package || '').trim()
        if (!pkg) throw new Error('启动应用步骤缺少 Package 名称。')
        const { data } = await api.post('/recorder/action', { device_id: device.id, action: 'start_app', args: { package: pkg, activity: args.activity || '' } })
        if (String(data.result || '').startsWith('ERROR:')) throw new Error(String(data.result))
        addLog('success', data.description || data.result || `已发送启动请求：${pkg}`)
        return
      } else if (action === 'global_action' || action === 'press_key') {
        const { data } = await api.post('/recorder/action', { device_id: device.id, action, args })
        addLog('success', data.description || data.result || '设备操作已返回')
        return
      } else if (action === 'scroll' || action === 'swipe') {
        const { data } = await api.post('/recorder/action', { device_id: device.id, action, args })
        addLog('success', data.description || data.result || '设备操作已返回')
        return
      }
      throw new Error(`暂不支持单步调试动作：${action}`)
    } catch (error: any) {
      addLog('error', error?.response?.data?.detail || error?.message || String(error))
    } finally {
      setExecutingStep(null)
    }
  }

  const checkFlow = () => {
    if (draftSteps.length === 0) {
      setEditError(t('至少添加一个执行步骤。', 'Add at least one execution step.'))
      return
    }
    const invalid = draftSteps.findIndex(step =>
      !step.action || !step.executor ||
      (['deterministic', 'hybrid'].includes(step.executor) && ['tap', 'tap_element'].includes(step.action) && (step.force_coordinate ? !hasValidTapCoordinates(step) : (!hasTapLocator(step) || (hasAnyTapCoordinate(step) && !hasValidTapCoordinates(step))))) ||
      (step.action === 'long_press' && (step.executor !== 'deterministic' || !hasValidLongPressCoordinates(step) || !hasValidLongPressDuration(step))) ||
      (['ai', 'hybrid'].includes(step.executor) && (step.intent?.status !== 'confirmed' || !step.intent?.description?.trim() || !step.intent?.expected_result?.trim())) ||
      (step.action === 'swipe' && (!hasValidSwipeCoordinates(step) || step.args?.coordinate_space !== 'device_px')) ||
      (step.action === 'audio_play' && (!Array.isArray(step.args?.turns) || step.args.turns.length === 0 || step.args.turns.some((turn: any) => !String(turn?.corpus_id || '').trim())))
    )
    if (invalid >= 0) {
      const step = draftSteps[invalid]
      setTargetStepIndex(invalid)
      setEditError(step.action === 'audio_play'
        ? '第 ' + (invalid + 1) + ' 步尚未选择有效的音频语料。'
        : step.action === 'long_press'
          ? (step.executor !== 'deterministic'
            ? '第 ' + (invalid + 1) + ' 步的长按仅支持 UI 确定性自动执行。'
            : !hasValidLongPressCoordinates(step)
              ? '第 ' + (invalid + 1) + ' 步的长按必须填写设备物理像素 X/Y 坐标。'
              : '第 ' + (invalid + 1) + ' 步的长按时长必须为 500–10000 毫秒的整数。')
        : step.action === 'swipe'
          ? '第 ' + (invalid + 1) + ' 步必须填写有效的起点和终点坐标，并使用设备物理像素。'
          : ['tap', 'tap_element'].includes(step.action)
            ? (step.force_coordinate
              ? '第 ' + (invalid + 1) + ' 步选择了坐标优先，但没有有效的 X/Y 坐标。'
              : !hasTapLocator(step)
                ? '第 ' + (invalid + 1) + ' 步选择了控件优先，但没有填写控件定位条件。'
                : '第 ' + (invalid + 1) + ' 步的坐标兜底必须同时填写有效的 X/Y。')
            : '第 ' + (invalid + 1) + ' 步缺少操作类型或执行策略。')
      return
    }
    setEditError('')
    setExecutionLogs(current => [{
      id: String(Date.now()),
      time: new Date().toLocaleTimeString(),
      step: 0,
      status: 'success' as const,
      message: '流程配置检查通过，共 ' + draftSteps.length + ' 个步骤。'
    }, ...current].slice(0, 30))
  }

  const saveVersion = () => {
    if (draftSteps.length === 0) {
      setEditError(t('至少保留一个执行步骤。', 'Keep at least one execution step.'))
      return
    }
    const invalid = draftSteps.findIndex(step =>
      !step.action || !step.executor ||
      (['deterministic', 'hybrid'].includes(step.executor) && ['tap', 'tap_element'].includes(step.action) && (step.force_coordinate ? !hasValidTapCoordinates(step) : (!hasTapLocator(step) || (hasAnyTapCoordinate(step) && !hasValidTapCoordinates(step))))) ||
      (step.action === 'long_press' && (step.executor !== 'deterministic' || !hasValidLongPressCoordinates(step) || !hasValidLongPressDuration(step))) ||
      (step.action === 'swipe' && (!hasValidSwipeCoordinates(step) || step.args?.coordinate_space !== 'device_px')) ||
      (step.action === 'audio_play' && (!Array.isArray(step.args?.turns) || step.args.turns.length === 0 || step.args.turns.some((turn: any) => !String(turn?.corpus_id || '').trim())))
    )
    if (invalid >= 0) {
      const invalidStep = draftSteps[invalid]
      setEditError(invalidStep.action === 'audio_play'
        ? `第 ${invalid + 1} 步尚未选择有效的音频语料。`
        : invalidStep.action === 'long_press'
          ? (invalidStep.executor !== 'deterministic'
            ? `第 ${invalid + 1} 步的长按仅支持 UI 确定性自动执行。`
            : !hasValidLongPressCoordinates(invalidStep)
              ? `第 ${invalid + 1} 步的长按必须填写设备物理像素 X/Y 坐标。`
              : `第 ${invalid + 1} 步的长按时长必须为 500–10000 毫秒的整数。`)
        : invalidStep.action === 'swipe'
          ? `第 ${invalid + 1} 步是坐标滑动，必须填写有效的起点 X/Y、终点 X/Y，并使用设备物理像素。`
          : ['tap', 'tap_element'].includes(invalidStep.action)
          ? (invalidStep.force_coordinate
            ? `第 ${invalid + 1} 步选择了坐标优先，但没有有效的 X/Y 坐标。`
            : !hasTapLocator(invalidStep)
              ? `第 ${invalid + 1} 步选择了控件优先，但没有填写控件定位条件。`
              : `第 ${invalid + 1} 步的坐标兜底必须同时填写有效的 X/Y。`)
          : `第 ${invalid + 1} 步缺少操作类型或执行策略。`)
      return
    }
    setEditError('')
    saveMut.mutate({
      steps: draftSteps.map((step, i) => ({ ...step, sequence: i + 1 })),
      metadata: { ...(selectedPlan?.metadata || {}), expected: draftExpected.trim(), pre_actions: draftPreActions, post_actions: draftPostActions },
      warnings: selectedPlan?.warnings || [],
      platform: selectedPlan?.platform || platform,
    })
  }

  if (plansLoading) return <div className="mt-6 text-sm text-gray-400">{t('加载执行流程…', 'Loading execution flow…')}</div>

  return (
    <section className="mt-6 overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-[0_10px_32px_rgba(31,75,135,0.06)]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 bg-slate-50/80 px-5 py-4">
        <div>
          <h2 className="text-sm font-semibold text-gray-800">{t('自动化操作 · 执行流程', 'Automation · Execution flow')}</h2>
          <p className="mt-0.5 text-xs text-gray-500">{t('组织执行步骤、配置操作参数并进行单步调试。', 'Organize actions, configure steps, and debug execution.')}</p>
        </div>
        <span className="rounded-full bg-blue-50 px-2.5 py-1 text-[11px] text-blue-700">{t('可视化编辑', 'Visual editor')}</span>
      </div>
      <div className="space-y-5 p-5">
        <div className="flex flex-wrap items-center gap-2">
          {selectedPlan ? (
            <span className="text-xs text-gray-500">{selectedPlan.source === 'legacy_import' ? t('来源：录制自动生成', 'Source: automatically generated from recording') : t('来源：手动编排', 'Source: manual authoring')}</span>
          ) : (
            <>
              <span className="flex-1 text-xs text-gray-500">{t('该套件尚未创建执行流程。', 'This suite does not have an execution flow yet.')}</span>
              <button className="rounded-md bg-blue-600 px-3 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                disabled={createMut.isPending} onClick={() => createMut.mutate()}>
                {createMut.isPending ? t('创建中…', 'Creating…') : t('创建执行流程', 'Create flow')}
              </button>
            </>
          )}
        </div>

        {plansLoading ? <div className="text-sm text-gray-400">{t('读取执行流程…', 'Loading execution flow…')}</div> : (
          <>
            {plans.length > 0 && selectedPlan && (
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-blue-100 bg-blue-50/50 p-4">
                <span className="text-xs font-medium text-gray-700">{t('当前执行流程', 'Current execution flow')}</span>
                <span className={`rounded-full px-2 py-1 text-[11px] ${STATUS_STYLE[selectedPlan.status] || 'bg-gray-100 text-gray-600'}`}>{selectedPlan.status}</span>
                <span className="text-xs text-gray-400">{selectedPlan.steps.length} {t('个步骤', 'steps')}</span>
                {!editing && <div className="ml-auto flex items-center gap-2">
                  <div className="mb-3 max-w-md">
                    <ExecutionModelSelect value={modelId} onChange={setModelId} disabled={runMut.isPending} />
                    <p className="mt-1 text-[11px] text-gray-500">执行计划严格使用所选模型及其连接凭据，不启用隐式模型切换。</p>
                  </div>
                  <button className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                    disabled={!device || !selectedModel || runMut.isPending || selectedPlan.steps.length === 0 || selectedPlan.steps.some(step => ['ai', 'hybrid'].includes(step.executor) && (step.intent?.status !== 'confirmed' || !step.intent?.description?.trim() || !step.intent?.expected_result?.trim()))}
                    onClick={() => runMut.mutate()}>
                    {runMut.isPending ? t('启动中…', 'Starting…') : t('运行执行流程', 'Run flow')}
                  </button>
                  <button className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs hover:bg-gray-50" onClick={beginEdit}>{t('编辑步骤', 'Edit steps')}</button>
                </div>}
              </div>
            )}

            {!selectedPlan && !plansLoading && (
              <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50/70 px-4 py-8 text-center">
                <div className="text-sm font-medium text-gray-700">{t('还没有执行流程', 'No execution flow yet')}</div>
                <p className="mt-1 text-xs text-gray-500">{t('可以在这里手动编排执行步骤。', 'Create steps manually, or import recorded actions for a recorded suite.')}</p>
              </div>
            )}
          </>
        )}



        {selectedPlan && !editing && (
          <div className="space-y-3">
            {selectedPlan.warnings.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
                <div className="mb-1 text-xs font-semibold text-amber-800">{t('需要关注', 'Needs attention')}</div>
                <ul className="list-disc space-y-1 pl-4 text-xs text-amber-800">
                  {selectedPlan.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              </div>
            )}
            {(selectedPlan.metadata?.expected || expectedResult) && <div className="rounded-lg border border-blue-100 bg-blue-50/50 px-3 py-2.5 text-xs"><span className="font-semibold text-gray-700">{t('最终预期结果：', 'Final expected result: ')}</span><span className="text-gray-600">{String(selectedPlan.metadata?.expected || expectedResult)}</span></div>}
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              {(['pre_actions', 'post_actions'] as const).map((phase) => {
                const actions = Array.isArray(selectedPlan.metadata?.[phase]) ? selectedPlan.metadata[phase] as LifecycleAction[] : []
                return <div key={phase} className="rounded-xl border border-slate-200/80 bg-white p-4 shadow-sm">
                  <div className="text-xs font-semibold text-gray-700">{phase === 'pre_actions' ? '执行前处理' : '执行后处理'}</div>
                  {actions.filter(action => action.enabled !== false).length ? <div className="mt-2 space-y-1">{actions.filter(action => action.enabled !== false).map((action, index) => <div key={action.id || index} className="text-xs text-gray-600">{index + 1}. {({ stop_app: '强制停止应用', start_app: '启动应用', global_action: '系统导航', press_key: '按键操作', tap: '点击坐标', input_text: '输入文本', swipe: '滑动屏幕', scroll: '滚动页面', wait: '等待', audio_play: '播放音频语料' } as Record<string, string>)[action.action] || action.action} · {String(action.args?.package_name || action.args?.package || action.args?.action || action.args?.key || action.args?.duration_ms || '')}</div>)}</div> : <p className="mt-2 text-xs text-gray-400">未配置，不执行任何处理</p>}
                </div>
              })}
            </div>
            <div className="space-y-2">
              {selectedPlan.steps.map((step, i) => (
                <div key={step.step_id || i} className="flex items-start gap-3 rounded-xl border border-slate-200/80 bg-white px-4 py-4 shadow-sm">
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-100 text-[11px] font-semibold text-slate-600">{i + 1}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-gray-800">{ACTIONS.find(a => a.value === step.action)?.label || (step.action === 'tap_element' ? '点击控件（兼容旧步骤）' : step.action)}</span>
                      <span className={`rounded px-1.5 py-0.5 text-[10px] ${step.executor === 'system' ? 'bg-sky-50 text-sky-700' : step.executor === 'deterministic' ? 'bg-green-50 text-green-700' : step.executor === 'hybrid' ? 'bg-blue-50 text-blue-700' : 'bg-amber-50 text-amber-700'}`}>{step.executor === 'system' ? t('系统 API', 'System API') : step.executor === 'deterministic' ? t('UI 自动化', 'UI automation') : step.executor === 'hybrid' ? t('混合执行', 'Hybrid') : 'AI'}</span>
                      {typeof step.import_status === 'string' && step.import_status !== 'ready' && <span className="text-[10px] text-amber-600">{step.import_status === 'needs_locator' ? t('需要补充定位', 'Locator needed') : t('待检查', 'Review')}</span>}
                    </div>
                    <p className="mt-1 text-xs text-gray-600">{String(step.intent?.description || t('尚未填写操作意图', 'No operation intent defined'))}</p>
                    <p className="mt-1 truncate text-[11px] text-gray-400">{String(step.locator?.text || step.locator?.resource_id || step.args?.text || step.args?.package_name || step.args?.package || t('尚未设置目标控件或参数', 'Target or arguments not configured'))}</p>
                    {step.intent?.status !== 'confirmed' && <span className="mt-1 inline-block rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-700">{t('操作意图待确认', 'Intent needs confirmation')}</span>}
                    <button type="button" disabled={!device || executingStep !== null || step.executor === 'ai' || step.executor === 'hybrid' || step.action === 'audio_play'} onClick={() => void executeDeviceStep(step, i)} title={step.action === 'audio_play' ? '音频播放请通过运行整份计划执行，以便逐轮等待并保存截图证据' : step.executor === 'ai' || step.executor === 'hybrid' ? t('AI / 混合策略请通过“运行执行计划”执行，单步调试暂不支持', 'Run the full plan for AI / hybrid steps; single-step debug does not support these strategies yet') : undefined} className="mt-2 rounded-md border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-[11px] font-medium text-blue-700 disabled:opacity-40">{step.action === 'audio_play' || step.executor === 'ai' || step.executor === 'hybrid' ? t('请运行整份流程', 'Run full flow') : executingStep === i ? '执行中…' : '单步执行'}</button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}


        {editing && selectedPlan && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900">流程编辑工作区</h3>
                <p className="mt-1 text-xs text-slate-500">左侧管理流程步骤，右侧配置当前选中的步骤。</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={addStep} className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-medium text-blue-700 hover:bg-blue-100">＋ 添加步骤</button>
                <button type="button" onClick={checkFlow} className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50">检查流程</button>
              </div>
            </div>

            <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-[minmax(280px,0.82fr)_minmax(0,1.55fr)]">
              <section className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white">
                <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
                  <div>
                    <h4 className="text-sm font-semibold text-slate-900">流程总览</h4>
                    <p className="mt-0.5 text-[11px] text-slate-500">共 {draftSteps.length} 个执行步骤</p>
                  </div>
                  <button type="button" onClick={addStep} className="rounded-md px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50">＋ 添加</button>
                </div>
                <div className="space-y-3 p-3">
                  <details className="group rounded-lg border border-blue-100 bg-blue-50/40" >
                    <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-xs font-semibold text-slate-700">
                      <span>流程最终预期结果 <span className="font-normal text-slate-500">（流程级）</span>{draftExpected.trim() && <span className="ml-2 font-normal text-emerald-700">已填写</span>}</span>
                      <span className="text-slate-400 group-open:rotate-180">⌄</span>
                    </summary>
                    <div className="border-t border-blue-100 bg-white px-3 py-3">
                      <textarea rows={3} className={fieldClass} value={draftExpected} onChange={e => setDraftExpected(e.target.value)} placeholder="描述全部步骤执行完成后，设备最终应达到的状态或呈现的结果" />
                      <p className="mt-1 text-[11px] text-slate-500">运行结束后由最终验证器统一判断，不属于当前步骤的操作意图。</p>
                    </div>
                  </details>
                  <details className="group rounded-lg border border-slate-200 bg-slate-50/70" open={draftPreActions.length > 0}>
                    <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-xs font-semibold text-slate-700">
                      <span>执行前处理 <span className="font-normal text-slate-400">（{draftPreActions.filter(action => action.enabled !== false).length} 个启用）</span></span>
                      <span className="text-slate-400 group-open:rotate-180">⌄</span>
                    </summary>
                    <div className="border-t border-slate-200 bg-white px-3 py-2">
                      <LifecycleActionEditor title="执行前处理" description="可选；不添加操作则跳过。" actions={draftPreActions} onChange={setDraftPreActions} />
                    </div>
                  </details>

                  <div className="space-y-1">
                    <div className="px-1 pb-1 text-xs font-semibold text-slate-700">执行步骤</div>
                    {draftSteps.map((step, index) => {
                      const selected = targetStepIndex === index
                      const actionLabel = ACTIONS.find(action => action.value === step.action)?.label || (step.action === 'tap_element' ? '点击控件（兼容旧步骤）' : step.action)
                      const summary = step.intent?.description || step.locator?.text || step.locator?.resource_id || step.args?.package_name || step.args?.text || ''
                      return (
                        <div
                          key={step.step_id || index}
                          onDragOver={event => {
                            event.preventDefault()
                            event.dataTransfer.dropEffect = 'move'
                            const bounds = event.currentTarget.getBoundingClientRect()
                            setDropIndicator({ index, position: event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after' })
                          }}
                          onDrop={event => {
                            event.preventDefault()
                            if (draggingStepIndex !== null && dropIndicator) {
                              const insertionIndex = dropIndicator.index + (dropIndicator.position === 'after' ? 1 : 0)
                              const finalIndex = insertionIndex > draggingStepIndex ? insertionIndex - 1 : insertionIndex
                              reorderStep(draggingStepIndex, finalIndex)
                            }
                            setDraggingStepIndex(null)
                            setDropIndicator(null)
                          }}
                          className={'group relative ' + (selected ? 'rounded-lg border border-blue-500 bg-blue-50/60 shadow-sm' : 'rounded-lg border border-slate-200 bg-white hover:border-slate-300') + (draggingStepIndex === index ? ' opacity-45' : '')}
                        >
                          {dropIndicator?.index === index && dropIndicator.position === 'before' && <div className="absolute -top-1 left-3 right-3 z-10 h-0.5 rounded-full bg-blue-600 shadow-[0_0_0_2px_rgba(59,130,246,0.12)]" />}
                          <button type="button" onClick={() => setTargetStepIndex(index)} className="flex w-full min-w-0 items-center gap-2 px-3 py-3 text-left">
                            <span
                              draggable
                              onDragStart={event => {
                                event.stopPropagation()
                                setDraggingStepIndex(index)
                                event.dataTransfer.effectAllowed = 'move'
                                event.dataTransfer.setData('text/plain', String(index))
                              }}
                              onDragEnd={() => { setDraggingStepIndex(null); setDropIndicator(null) }}
                              onClick={event => event.stopPropagation()}
                              className="cursor-grab select-none rounded px-1 text-slate-400 opacity-0 transition-opacity hover:bg-blue-100 hover:text-blue-600 group-hover:opacity-100 group-focus-within:opacity-100 active:cursor-grabbing"
                              title="悬停后按住此处拖动；按 Esc 取消"
                            >⠿</span>
                            <span className={selected ? 'flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-blue-600 text-xs font-semibold text-white' : 'flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-100 text-xs font-semibold text-slate-600'}>{String(index + 1).padStart(2, '0')}</span>
                            <span className="min-w-0 flex-1">
                              <span className={selected ? 'block truncate text-xs font-semibold text-blue-800' : 'block truncate text-xs font-semibold text-slate-800'}>{actionLabel}</span>
                              <span className="mt-1 block truncate text-[11px] text-slate-500">{String(summary || '尚未配置操作内容')}</span>
                            </span>
                            <span className={step.intent?.status === 'confirmed' || step.import_status === 'ready' ? 'h-2 w-2 shrink-0 rounded-full bg-emerald-500' : 'h-2 w-2 shrink-0 rounded-full bg-amber-400'} title={step.intent?.status === 'confirmed' ? '已确认' : '待检查'} />
                          </button>
                          {dropIndicator?.index === index && dropIndicator.position === 'after' && <div className="absolute -bottom-1 left-3 right-3 z-10 h-0.5 rounded-full bg-blue-600 shadow-[0_0_0_2px_rgba(59,130,246,0.12)]" />}
                          <div className="flex items-center justify-end gap-1 border-t border-slate-100 px-2 py-1">
                            <button type="button" title="上移" disabled={index === 0} onClick={() => moveStep(index, -1)} className="rounded px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100 disabled:opacity-30">↑</button>
                            <button type="button" title="下移" disabled={index === draftSteps.length - 1} onClick={() => moveStep(index, 1)} className="rounded px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100 disabled:opacity-30">↓</button>
                            <button type="button" title="复制步骤" onClick={() => {
                              const copied = { ...step, step_id: 'copy_' + Date.now(), args: { ...(step.args || {}) }, locator: { ...(step.locator || {}) }, sequence: index + 2 }
                              setDraftSteps(current => [...current.slice(0, index + 1), copied, ...current.slice(index + 1)].map((item, i) => ({ ...item, sequence: i + 1 })))
                              setTargetStepIndex(index + 1)
                            }} className="rounded px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100">复制</button>
                            <button type="button" title="删除步骤" onClick={() => removeStep(index)} className="rounded px-2 py-1 text-[11px] text-red-600 hover:bg-red-50">删除</button>
                          </div>
                        </div>
                      )
                    })}
                    {draftSteps.length === 0 && <p className="rounded-lg border border-dashed border-slate-200 px-3 py-6 text-center text-xs text-slate-400">还没有步骤，点击上方「添加步骤」开始编排。</p>}
                  </div>

                  <details className="group rounded-lg border border-slate-200 bg-slate-50/70" open={draftPostActions.length > 0}>
                    <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-xs font-semibold text-slate-700">
                      <span>执行后处理 <span className="font-normal text-slate-400">（{draftPostActions.filter(action => action.enabled !== false).length} 个启用）</span></span>
                      <span className="text-slate-400 group-open:rotate-180">⌄</span>
                    </summary>
                    <div className="border-t border-slate-200 bg-white px-3 py-2">
                      <LifecycleActionEditor title="执行后处理" description="可选；不添加操作则跳过。" actions={draftPostActions} onChange={setDraftPostActions} />
                    </div>
                  </details>
                </div>
              </section>

              <section className="min-w-0 rounded-xl border border-slate-200 bg-white">
                <div className="border-b border-slate-100 px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold text-slate-900">步骤配置</h4>
                      <p className="mt-0.5 text-[11px] text-slate-500">配置当前选中步骤的操作参数</p>
                    </div>
                    <span className="rounded-md bg-slate-100 px-2 py-1 text-[11px] text-slate-600">步骤 {draftSteps.length ? targetStepIndex + 1 : 0} / {draftSteps.length}</span>
                  </div>
                </div>
                <div className="space-y-3 p-4">
                  {draftSteps.length > 0 ? (
                                draftSteps.map((step, index) => { if (index !== targetStepIndex) return null;
              const fallback = (step.fallback || {}) as Record<string, unknown>
              const coords = (fallback.coordinates || {}) as Record<string, unknown>
              const coordinateX = coords.x !== undefined && coords.x !== null && coords.x !== '' ? coords.x : step.args?.x
              const coordinateY = coords.y !== undefined && coords.y !== null && coords.y !== '' ? coords.y : step.args?.y
              const swipeCoordinates = {
                x1: step.args?.x1,
                y1: step.args?.y1,
                x2: step.args?.x2,
                y2: step.args?.y2,
              }
              const swipeDuration = step.args?.duration_ms ?? ''
               const waitMs = step.wait_condition?.type === 'delay' ? step.wait_condition.duration_ms : ''
              return (
                <div key={step.step_id || index} className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-sm">
                  <div className="flex items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/80 px-4 py-3">
                    <div className="flex items-center gap-2">
                      <button type="button" onClick={() => setTargetStepIndex(index)} title="将真机控件绑定到此步骤" className={targetStepIndex === index ? "flex h-6 w-6 items-center justify-center rounded-full bg-blue-600 text-xs font-semibold text-white" : "flex h-6 w-6 items-center justify-center rounded-full bg-blue-100 text-xs font-semibold text-blue-700"}>{index + 1}</button>
                      <span className="text-xs font-semibold text-gray-700">{ACTIONS.find(a => a.value === step.action)?.label || (step.action === 'tap_element' ? '点击控件（兼容旧步骤）' : step.action)}</span>
                    </div>
                    <div className="flex items-center gap-1">
                      <button type="button" title={step.action === 'audio_play' ? '请运行整份计划执行' : step.executor === 'ai' || step.executor === 'hybrid' ? 'AI / 混合计划执行器尚未接入' : '在真机上执行当前步骤'} disabled={!device || executingStep !== null || step.executor === 'ai' || step.executor === 'hybrid' || step.action === 'audio_play'} onClick={() => void executeDeviceStep(step, index)} className="rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] text-blue-700 disabled:opacity-40">{step.action === 'audio_play' || step.executor === 'ai' || step.executor === 'hybrid' ? '请运行整份计划' : executingStep === index ? '执行中…' : '单步执行'}</button>
                      <button title={t('上移', 'Move up')} disabled={index === 0} onClick={() => moveStep(index, -1)} className="rounded border px-2 py-1 text-xs disabled:opacity-30">↑</button>
                      <button title={t('下移', 'Move down')} disabled={index === draftSteps.length - 1} onClick={() => moveStep(index, 1)} className="rounded border px-2 py-1 text-xs disabled:opacity-30">↓</button>
                      <button title={t('删除步骤', 'Delete step')} onClick={() => removeStep(index)} className="rounded border border-red-200 px-2 py-1 text-xs text-red-600 hover:bg-red-50">×</button>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-4 p-4 md:grid-cols-2">
                    


                    <div>
                      <label className={labelClass}>{t('操作类型', 'Action')}</label>
                      <select className={fieldClass} value={step.action} onChange={e => { const action = e.target.value; patchStep(index, { action, ...(action === 'long_press' ? { executor: 'deterministic' as const, args: { ...(step.args || {}), duration_ms: step.args?.duration_ms ?? 1000, coordinate_space: 'device_px' }, locator: {}, fallback: null, force_coordinate: undefined } : ['start_app', 'global_action', 'press_key', 'audio_play'].includes(action) ? { executor: 'system' } : step.executor === 'system' ? { executor: 'deterministic' } : {}) }) }}>
                        {ACTIONS.map(a => <option key={a.value} value={a.value}>{a.label}</option>)}
                        {step.action === 'tap_element' && <option value="tap_element">兼容旧步骤（点击页面元素）</option>}
                      </select>
                    </div>
                    <div>
                      <label className={labelClass}>{t('执行方式', 'Execution strategy')}</label>
                      <select className={fieldClass} value={step.executor} onChange={e => patchStep(index, { executor: e.target.value as ExecutionPlanStep['executor'] })}>
                        <option value="system" disabled={!["start_app", "global_action", "press_key", "audio_play"].includes(step.action)}>{t('系统 API / Package 执行', 'System API / Package')}</option>
                        <option value="deterministic">{t('UI 确定性自动执行（优先）', 'Deterministic UI automation (preferred)')}</option>
                        <option value="hybrid" disabled={step.action === 'long_press'}>{t('混合执行（必要时调用 AI）', 'Hybrid (AI fallback)')}</option>
                        <option value="ai" disabled={step.action === 'long_press'}>{t('AI 执行', 'AI execution')}</option>
                      </select>
                    </div>
                    {(step.action === 'tap' || step.action === 'tap_element') && (
                      <>
                        {step.executor !== 'ai' ? (
                        <div className="md:col-span-2 space-y-3">
                          <label className={labelClass}>{step.action === 'long_press' ? t('长按执行方式', 'Long-press execution mode') : t('点击执行方式', 'Tap execution mode')}</label>
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            <button type="button" onClick={() => patchStep(index, { force_coordinate: false })} className={`rounded-xl border p-3 text-left transition ${!step.force_coordinate ? 'border-blue-500 bg-blue-50 ring-2 ring-blue-500/10' : 'border-slate-200 bg-white hover:border-slate-300'}`}>
                              <span className="flex items-center gap-2 text-xs font-semibold text-slate-800"><span className={`flex h-4 w-4 items-center justify-center rounded-full border ${!step.force_coordinate ? 'border-blue-600' : 'border-slate-300'}`}>{!step.force_coordinate && <span className="h-2 w-2 rounded-full bg-blue-600" />}</span>{t('控件优先（推荐）', 'Element first (recommended)')}</span>
                              <span className="mt-1 block pl-6 text-[11px] leading-5 text-slate-500">{t('先识别控件；定位失败后使用坐标兜底。', 'Find the element first, then use coordinates if lookup fails.')}</span>
                            </button>
                            <button type="button" onClick={() => patchStep(index, { force_coordinate: true })} className={`rounded-xl border p-3 text-left transition ${step.force_coordinate ? 'border-blue-500 bg-blue-50 ring-2 ring-blue-500/10' : 'border-slate-200 bg-white hover:border-slate-300'}`}>
                              <span className="flex items-center gap-2 text-xs font-semibold text-slate-800"><span className={`flex h-4 w-4 items-center justify-center rounded-full border ${step.force_coordinate ? 'border-blue-600' : 'border-slate-300'}`}>{step.force_coordinate && <span className="h-2 w-2 rounded-full bg-blue-600" />}</span>{t('坐标优先', 'Coordinate first')}</span>
                              <span className="mt-1 block pl-6 text-[11px] leading-5 text-slate-500">{step.action === 'long_press' ? t('跳过控件识别，直接在指定坐标按住。', 'Skip element lookup and hold at the specified coordinates.') : t('跳过控件识别，直接点击指定坐标。', 'Skip element lookup and tap the specified coordinates.')}</span>
                            </button>
                          </div>
                        </div>
                        ) : (
                          <div className="md:col-span-2 rounded-xl border border-amber-200 bg-amber-50/60 p-3 text-xs leading-5 text-amber-800">
                            {t('当前步骤由 AI 执行，AI 会根据实时页面观察决定如何操作。下方控件属性和坐标仅作为参考线索，不会强制采用坐标点击。', 'This step is AI-driven. The agent decides from the live screen; locator and coordinate values below are hints, not forced tap instructions.')}
                          </div>
                        )}
                        {(step.executor === 'ai' || !step.force_coordinate) && (
                          <div className="md:col-span-2 grid grid-cols-1 gap-3 md:grid-cols-2">
                            <div>
                              <label className={labelClass}>{t('控件文本', 'Visible text')}</label>
                              <input className={fieldClass} value={String(step.locator?.text || '')} onChange={e => patchLocator(index, 'text', e.target.value)} placeholder={t('例如：搜索、确定、登录', 'e.g. Search, Confirm, Login')} />
                            </div>
                            <div>
                              <label className={labelClass}>Resource ID</label>
                              <input className={fieldClass} value={String(step.locator?.resource_id || '')} onChange={e => patchLocator(index, 'resource_id', e.target.value)} placeholder="com.example:id/search" />
                            </div>
                            <div className="md:col-span-2">
                              <label className={labelClass}>{t('控件描述', 'Content description')}</label>
                              <input className={fieldClass} value={String(step.locator?.content_description || '')} onChange={e => patchLocator(index, 'content_description', e.target.value)} placeholder={t('例如：开始翻译按钮', 'e.g. Start translation button')} />
                            </div>
                          </div>
                        )}
                        {step.action === 'long_press' && (
                          <div className="md:col-span-2">
                            <label className={labelClass}>{t('长按时长（毫秒）', 'Long-press duration (ms)')}</label>
                            <input type="number" min="500" max="10000" step="100" className={fieldClass} value={asNumber(step.args?.duration_ms ?? 1000)} onChange={e => patchArgs(index, 'duration_ms', Number(e.target.value) || 0)} />
                            <p className="mt-1 text-[11px] text-slate-500">{t('建议使用 1000 ms；系统通常需要约 500 ms 才会识别为长按。', '1000 ms is recommended; Android typically needs about 500 ms to recognize a long press.')}</p>
                          </div>
                        )}
                        <div className="md:col-span-2 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                          <div className="text-xs font-semibold text-slate-700">{step.executor === 'ai' ? t('参考坐标（可选）', 'Reference coordinates (optional)') : step.force_coordinate ? (step.action === 'long_press' ? t('直接长按坐标', 'Long-press coordinates directly') : t('直接点击坐标', 'Tap coordinates directly')) : t('坐标兜底（可选）', 'Coordinate fallback (optional)')}</div>
                          <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div>
                              <label className={labelClass}>X</label>
                              <input type="number" className={fieldClass} value={asNumber(coordinateX)} onChange={e => patchCoordinate(index, 'x', e.target.value)} placeholder="X" />
                            </div>
                            <div>
                              <label className={labelClass}>Y</label>
                              <input type="number" className={fieldClass} value={asNumber(coordinateY)} onChange={e => patchCoordinate(index, 'y', e.target.value)} placeholder="Y" />
                            </div>
                            <div className="sm:col-span-2">
                              <p className="text-[11px] text-slate-500">{(fallback.coordinate_space || step.args?.coordinate_space) !== 'device_px' ? t('这是历史坐标步骤，保留原执行方式；重新录入坐标后将按设备物理像素处理。', 'This legacy step retains its original coordinate behavior; re-entered coordinates use native device pixels.') : t('坐标统一使用设备物理像素（px），直接对应设备原生屏幕分辨率。', 'Coordinates use native physical device pixels (px).')}</p>
                            </div>
                          </div>
                          {!step.force_coordinate && <p className="mt-2 text-[11px] text-slate-500">{t('仅当控件定位失败时使用；留空则定位失败后停止该步骤。', 'Used only if element lookup fails. If empty, the step stops when lookup fails.')}</p>}
                        </div>
                      </>
                    )}
                    {step.action === 'long_press' && (
                      <div className="md:col-span-2 space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                        <div className="text-xs font-semibold text-slate-700">{t('长按坐标（设备物理像素）', 'Long-press coordinates (device pixels)')}</div>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <label className={labelClass}>X</label>
                            <input type="number" className={fieldClass} value={asNumber(step.args?.x)} onChange={e => patchCoordinate(index, 'x', e.target.value)} placeholder="X" />
                          </div>
                          <div>
                            <label className={labelClass}>Y</label>
                            <input type="number" className={fieldClass} value={asNumber(step.args?.y)} onChange={e => patchCoordinate(index, 'y', e.target.value)} placeholder="Y" />
                          </div>
                          <div className="sm:col-span-2">
                            <label className={labelClass}>{t('长按时长（毫秒）', 'Long-press duration (ms)')}</label>
                            <input type="number" min="500" max="10000" step="100" className={fieldClass} value={asNumber(step.args?.duration_ms ?? 1000)} onChange={e => patchArgs(index, 'duration_ms', Number(e.target.value) || 0)} />
                            <p className="mt-1 text-[11px] text-slate-500">{t('默认 1000 ms；坐标直接对应设备原生屏幕分辨率。', 'Default 1000 ms; coordinates map directly to the native device resolution.')}</p>
                          </div>
                        </div>
                      </div>
                    )}
                    {step.action === 'audio_play' && (
                      <AudioCorpusPicker
                        mode={step.args?.mode === 'conversation' ? 'conversation' : 'single'}
                        turns={Array.isArray(step.args?.turns) ? step.args.turns as AudioPlaybackTurn[] : []}
                        volumePercent={Number(step.args?.volume_percent ?? 80)}
                        outputDeviceIndex={step.args?.output_device_index === undefined || step.args?.output_device_index === null ? null : Number(step.args.output_device_index)}
                        onModeChange={mode => patchArgs(index, 'mode', mode)}
                        onTurnsChange={turns => patchArgs(index, 'turns', turns)}
                        onVolumeChange={value => patchArgs(index, 'volume_percent', value)}
                        onOutputDeviceChange={value => patchArgs(index, 'output_device_index', value)}
                      />
                    )}
                    {step.action === 'input_text' && (
                      <div className="md:col-span-2">
                        <label className={labelClass}>{t('输入内容', 'Text to enter')}</label>
                        <input className={fieldClass} value={String(step.args?.text || '')} onChange={e => patchArgs(index, 'text', e.target.value)} placeholder={t('输入要填写的文本', 'Enter text to type')} />
                      </div>
                    )}
                    {step.action === 'start_app' && (
                      <div className="md:col-span-2 space-y-2">
                        <label className={labelClass}>选择已标记应用</label>
                        <select className={fieldClass} value={String(step.args?.package_name || step.args?.package || '')} onChange={e => { const pkg = e.target.value; patchStep(index, { args: { ...(step.args || {}), package_name: pkg, package: pkg } }) }}>
                          <option value="">选择已加入测试应用的应用…</option>
                          {selectableTestApps.map(app => <option key={app.package_name} value={app.package_name} disabled={!app.installed}>{app.app_name || app.package_name} · {app.package_name}{app.installed ? '' : '（当前设备未安装）'}</option>)}
                        </select>
                        {appsLoading ? <p className="text-[10px] text-gray-500">正在读取账号应用库…</p> : appsError ? <p className="text-[10px] text-red-600">应用库读取失败，请检查登录状态或刷新页面。</p> : selectableTestApps.length === 0 ? <p className="text-[10px] text-amber-700">账号应用库中还没有已标记的测试应用，请先到「设备应用库」加入测试应用。</p> : !device ? <p className="text-[10px] text-amber-700">已显示账号内标记的应用；请先在右侧选择 Android ADB 设备，才能选择已安装的应用。</p> : null}
                        <div className="text-[10px] text-gray-400">执行时使用包名直接启动；未安装在当前设备的应用不可选择。</div>
                      </div>
                    )}
                    {step.action === 'scroll' && (
                      <>
                        <div>
                          <label className={labelClass}>{t('滚动方向', 'Scroll direction')}</label>
                          <select className={fieldClass} value={String(step.args?.direction || 'up')} onChange={e => patchArgs(index, 'direction', e.target.value)}>
                            <option value="up">{t('向上', 'Up')}</option><option value="down">{t('向下', 'Down')}</option><option value="left">{t('向左', 'Left')}</option><option value="right">{t('向右', 'Right')}</option>
                          </select>
                        </div>
                        <div>
                          <label className={labelClass}>{t('持续时间（毫秒）', 'Duration (ms)')}</label>
                          <input type="number" min="0" className={fieldClass} value={asNumber(step.args?.duration_ms)} onChange={e => patchArgs(index, 'duration_ms', Number(e.target.value) || 0)} />
                        </div>
                      </>
                    )}
                    {step.action === 'swipe' && (
                      <>
                        <div className="md:col-span-2 rounded-md border border-blue-100 bg-blue-50/50 p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-gray-700">{t('滑动坐标', 'Swipe coordinates')}</span>
                            <span className="text-[10px] text-gray-500">{t('设备物理像素（px）', 'Physical device pixels (px)')}</span>
                          </div>
                          <p className="mt-1 text-[11px] text-gray-500">{t('起点、终点和持续时间统一保存在执行参数中，坐标按设备原生物理像素（px）解释。', 'Start, end, and duration are stored in action arguments; coordinates use native physical device pixels (px).')}</p>
                          <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
                            {([
                              ['x1', t('起点 X', 'Start X')],
                              ['y1', t('起点 Y', 'Start Y')],
                              ['x2', t('终点 X', 'End X')],
                              ['y2', t('终点 Y', 'End Y')],
                            ] as const).map(([key, label]) => (
                              <div key={key}>
                                <label className={labelClass}>{label}</label>
                                <input type="number" className={fieldClass} value={asNumber(swipeCoordinates[key])} onChange={e => patchSwipeCoordinate(index, key, e.target.value)} placeholder={key.toUpperCase()} />
                              </div>
                            ))}
                          </div>
                        </div>
                        <div>
                          <label className={labelClass}>{t('持续时间（毫秒）', 'Duration (ms)')}</label>
                          <input type="number" min="0" className={fieldClass} value={asNumber(swipeDuration)} onChange={e => patchArgs(index, 'duration_ms', Number(e.target.value) || 0)} />
                        </div>
                      </>
                    )}
                    {step.action === 'press_key' && (
                      <div>
                        <label className={labelClass}>{t('按键名称', 'Key name')}</label>
                        <select className={fieldClass} value={String(step.args?.key || 'ENTER')} onChange={e => patchArgs(index, 'key', e.target.value)}>
                          {['ENTER', 'BACK', 'HOME', 'TAB', 'BACKSPACE'].map(key => <option key={key} value={key}>{key}</option>)}
                        </select>
                      </div>
                    )}
                    {step.action === 'global_action' && (
                      <div>
                        <label className={labelClass}>{t('系统操作', 'System action')}</label>
                        <select className={fieldClass} value={String(step.args?.action || 'back')} onChange={e => patchArgs(index, 'action', e.target.value)}>
                          {['back', 'home', 'recent', '通知栏', '快捷设置'].map(key => <option key={key} value={key}>{key}</option>)}
                        </select>
                      </div>
                    )}
                    <details className="md:col-span-2 rounded-xl border border-blue-100 bg-blue-50/40 p-3" open={['ai', 'hybrid'].includes(step.executor)}>
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-xs font-semibold text-slate-800">
                        <span>AI 操作意图与业务说明 <span className="ml-1 font-normal text-slate-500">{['ai', 'hybrid'].includes(step.executor) ? '（AI / 混合执行必填）' : '（选填）'}</span></span>
                        <span className={step.intent?.status === 'confirmed' ? 'rounded-full bg-green-100 px-2 py-1 text-[10px] text-green-700' : 'rounded-full bg-amber-100 px-2 py-1 text-[10px] text-amber-700'}>{step.intent?.status === 'confirmed' ? t('已确认', 'Confirmed') : t('待确认', 'Needs confirmation')}</span>
                      </summary>
                      <div className="mt-3 space-y-3">
                        <div><label className={labelClass}>{t('这一步要做什么', 'What should this step do?')}</label><textarea rows={2} className={fieldClass} value={String(step.intent?.description || '')} onChange={e => patchIntent(index, { description: e.target.value })} placeholder={t('例如：点击搜索入口，进入应用搜索页面', 'e.g. Open the app search page by selecting its search entry')} /></div>
                        <div><label className={labelClass}>{t('业务预期结果', 'Business expected result')}</label><textarea rows={2} className={fieldClass} value={String(step.intent?.expected_result || '')} onChange={e => patchIntent(index, { expected_result: e.target.value })} placeholder={t('例如：搜索页面显示，搜索输入框可见', 'e.g. Search page opens and the search field is visible')} /></div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[10px] text-gray-500">{t('来源', 'Source')}: {String(step.intent?.source || 'legacy_import')}</span>
                          <label className="flex items-center gap-2 text-xs text-gray-600"><input type="checkbox" checked={step.intent?.status === 'confirmed'} disabled={!String(step.intent?.description || '').trim() || !String(step.intent?.expected_result || '').trim()} onChange={e => patchIntent(index, { status: e.target.checked ? 'confirmed' : 'needs_confirmation' })} />{t('我已确认操作意图和预期结果', 'I confirm this intent and expected result')}</label>
                        </div>
                      </div>
                    </details>
                    <div className="md:col-span-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
                      <div className="mb-2 text-xs font-semibold text-slate-800">执行设置</div>
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        <div>
                          <label className={labelClass}>{t('操作后等待（毫秒）', 'Wait after action (ms)')}</label>
                          <input type="number" min="0" className={fieldClass} value={asNumber(waitMs)} onChange={e => patchWait(index, e.target.value)} placeholder="不额外等待" />
                        </div>
                        <details className="rounded-lg border border-slate-200 bg-white p-2">
                          <summary className="cursor-pointer text-xs font-semibold text-slate-700">失败处理策略</summary>
                          <div className="mt-2">
                            <label className={labelClass}>{t('失败时处理', 'On failure')}</label>
                            <select className={fieldClass} value={step.on_failure || 'fail'} onChange={e => patchStep(index, { on_failure: e.target.value })}>
                              <option value="fail">{t('终止并报告失败', 'Stop and report failure')}</option>
                              <option value="ai_recovery">{t('调用 AI 尝试恢复', 'Ask AI to recover')}</option>
                              <option value="reexplore">{t('重新探索当前页面', 'Re-explore current page')}</option>
                            </select>
                          </div>
                        </details>
                      </div>
                    </div>
                    <div className="md:col-span-2 rounded-xl border border-emerald-100 bg-emerald-50/30 p-3">
                      <div className="mb-2 text-xs font-semibold text-slate-800">完成条件与结果验证 <span className="font-normal text-slate-500">（选填）</span></div>
                      <label className={labelClass}>{t('页面需要出现的文本', 'Expected visible text')}</label>
                      <input className={fieldClass} value={String(step.verification?.text || '')} onChange={e => patchStep(index, { verification: e.target.value ? { ...(step.verification || {}), type: 'text_present', text: e.target.value } : null })} placeholder={t('例如：搜索结果、登录成功', 'e.g. Search results, Login successful')} />
                    </div>
                  </div>
                </div>
              )
            })
                  ) : (
                    <div className="rounded-xl border border-dashed border-slate-200 px-4 py-12 text-center text-sm text-slate-400">请先从左侧添加一个执行步骤。</div>
                  )}
                </div>
              </section>
            </div>

            {editError && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{editError}</div>}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-3">
              <span className="text-xs text-slate-500">{draftSteps.length} 个步骤 · 配置修改尚未保存</span>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs text-slate-600 hover:bg-slate-50" onClick={() => { setEditing(false); setEditError('') }}>取消</button>
                <button type="button" disabled={!draftSteps[targetStepIndex] || !device || executingStep !== null || draftSteps[targetStepIndex]?.executor === 'ai' || draftSteps[targetStepIndex]?.executor === 'hybrid' || draftSteps[targetStepIndex]?.action === 'audio_play'} onClick={() => { const step = draftSteps[targetStepIndex]; if (step) void executeDeviceStep(step, targetStepIndex) }} className="rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2 text-xs font-medium text-blue-700 disabled:opacity-40">{executingStep === targetStepIndex ? '执行中…' : '单步调试'}</button>
                <button type="button" disabled={saveMut.isPending} onClick={saveVersion} className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50">{saveMut.isPending ? '保存中…' : '保存流程'}</button>
              </div>
            </div>
          </div>
        )}

        <section className="rounded-2xl border border-slate-200/80 bg-slate-50/40 p-4">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-gray-700">调试与执行结果</h3>
            <button type="button" onClick={() => setExecutionLogs([])} className="text-[11px] text-gray-400 hover:text-gray-700">清空</button>
          </div>
          {executionLogs.length === 0 ? <p className="py-3 text-center text-[11px] text-gray-400">尚无执行记录。点击步骤右侧“单步执行”后，这里会显示设备实际返回结果。</p> : (
            <div className="max-h-40 space-y-1.5 overflow-auto">
              {executionLogs.map(log => <div key={log.id} className="flex items-start gap-2 text-[11px]">
                <span className="shrink-0 text-gray-400">{log.time}</span>
                <span className="shrink-0 text-gray-500">{log.step > 0 ? "第 " + log.step + " 步" : "流程检查"}</span>
                <span className={log.status === 'success' ? 'text-green-700' : 'text-red-700'}>{log.status === 'success' ? '成功' : '失败'}</span>
                <span className="min-w-0 break-all text-gray-600">{log.message}</span>
              </div>)}
            </div>
          )}
        </section>

        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs leading-5 text-gray-500">
          <strong className="text-gray-700">{t('说明：', 'Note: ')}</strong>{t('操作意图会随执行流程保存；AI / 混合步骤必须先确认操作意图和预期结果。运行时按步骤分发确定性、AI、混合或系统执行器。', 'Step intent is saved with the execution flow. AI / hybrid steps require a confirmed intent and expected result. The runner dispatches each step to the selected executor.')}
        </div>
      </div>
    </section>
  )
}
