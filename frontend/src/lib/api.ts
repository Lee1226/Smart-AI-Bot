import axios from 'axios'

export const api = axios.create({ baseURL: '/api' })

// ── 401 interceptor: auto-redirect to login ──────────────────────────────────

api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401) {
      // Clear stale token and redirect to login
      localStorage.removeItem('sab_token')
      delete api.defaults.headers.common['Authorization']
      // Only redirect if not already on login/register page
      if (!window.location.pathname.startsWith('/login') &&
          !window.location.pathname.startsWith('/register')) {
        window.location.href = '/login'
      }
    }
    return Promise.reject(error)
  }
)

// ── Types ────────────────────────────────────────────────────────────────────

export interface Device {
  id: string
  name: string
  token: string
  status: 'online' | 'offline'
  last_seen: string
  platform?: 'android' | 'harmony' | 'ios'
  connection_type: 'portal' | 'browser_usb' | 'adb_bridge' | 'hdc_bridge' | 'ios_bridge' | 'adb_usb'
  adb_serial?: string | null
  adb_auto_connect?: boolean
}

export interface Suite {
  id: string
  name: string
  source_format: string
  case_count: number
  created_at: string
  app_package?: string
  project_id?: string
  tag?: string
}

export interface SuiteListPage {
  total: number
  items: Suite[]
  tags: string[]
}

export interface Run {
  test_account_id?: string
  test_account_name?: string
  id: string
  suite_id: string
  test_case_id?: string | null
  suite_name: string | null
  suite_source_format?: string
  device_id: string
  status: string
  provider: string
  model: string
  model_id?: string
  created_at: string
  finished_at: string | null
  passed: number
  failed: number
  errored: number
  skipped: number
  total: number
  total_tokens: number
  has_recording: boolean
  recording_status: 'pending' | 'saved' | 'disabled' | 'unsupported_device' | 'failed'
  recording_message: string
}

export interface TestResult {
  id: string
  case_id: string
  node_id?: string | null
  target_name?: string
  target_path?: string
  target_expected?: string
  path: string
  expected: string
  status: string
  reason: string
  steps: number
  screenshot_b64: string
  log: string
  started_at: string | null
  finished_at: string | null
  is_starred: boolean
  total_tokens: number
  input_snapshot?: { type?: string; content?: string; source?: string; [key: string]: unknown }
  expected_output_snapshot?: { type?: string; content?: string; source?: string; [key: string]: unknown }
  actual_output_snapshot?: Record<string, unknown>
  result_capture_status?: 'not_configured' | 'pending' | 'captured' | 'failed'
  result_capture_error?: string
  result_capture_metadata?: Record<string, unknown>
}

export interface StepLog {
  id: string
  step: number
  thought: string
  action: string
  action_result: string
  screenshot_b64: string
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  perception_ms: number
  llm_ms: number
  action_ms: number
  subgoal_index: number | null
  subgoal_desc: string
}

export interface Settings {
  default_model_id: string
  verifier_model_id: string
  rating_model_id: string
  webhook_url: string
  webhook_type: string
  language: string
  recording_auto_enabled: boolean
  recording_storage_dir: string
  recording_retention_days: number
  configured_secrets: string[]
}

export interface AuthConfig {
  registration_enabled: boolean
}

export const fetchAuthConfig = () => api.get<AuthConfig>('/auth/config').then(r => r.data)

// ── Devices ──────────────────────────────────────────────────────────────────

export const fetchDevices = () => api.get<Device[]>('/devices').then(r => r.data)

export interface DeviceApp {
  id: string
  package_name: string
  app_name: string
  is_test_app: boolean
  installed: boolean
  first_seen_at?: string
  last_seen_at?: string
}
export const fetchDeviceApps = (deviceId: string) =>
  api.get<{ device_id: string; apps: DeviceApp[] }>(`/devices/${deviceId}/apps`).then(r => r.data.apps)
export const fetchAppCatalog = (deviceId?: string) =>
  api.get<{ apps: DeviceApp[] }>('/devices/apps/catalog', { params: deviceId ? { device_id: deviceId } : {} }).then(r => r.data.apps)
export const updateDeviceApp = (deviceId: string, packageName: string, data: { app_name: string; is_test_app: boolean }) =>
  api.put<DeviceApp>(`/devices/${deviceId}/apps/${encodeURIComponent(packageName)}`, data).then(r => r.data)
export const launchDeviceApp = (deviceId: string, packageName: string) =>
  api.post<{ ok: boolean; result: string }>(`/devices/${deviceId}/apps/${encodeURIComponent(packageName)}/launch`).then(r => r.data)

export const createDevice = (name: string, connection_type: Device['connection_type'] = 'portal') =>
  api.post<Device>('/devices', { name, connection_type }).then(r => r.data)
export const deleteDevice = (id: string) => api.delete(`/devices/${id}`)
export const renameDevice = (id: string, name: string) =>
  api.patch<Device>(`/devices/${id}`, { name }).then(r => r.data)

export interface LocalAdbDevice {
  serial: string
  model: string
  product: string
  state: string
}
export const fetchLocalAdbDevices = () =>
  api.get<{ available: boolean; devices: LocalAdbDevice[] }>('/devices/local-adb/discover').then(r => r.data)
export const attachLocalAdbDevice = (serial: string, name = '') =>
  api.post<Device>('/devices/local-adb/attach', { serial, name }).then(r => r.data)
export const detachLocalAdbDevice = (id: string) =>
  api.post(`/devices/${id}/local-adb/detach`)


export type DeviceControlAction = 'tap' | 'swipe' | 'back' | 'home' | 'recent' | 'power'
export const controlDevice = (id: string, data: {
  action: DeviceControlAction
  x?: number; y?: number; x2?: number; y2?: number
  source_width?: number; source_height?: number; duration_ms?: number
}) => api.post<{ ok: boolean; device_id: string; action: DeviceControlAction }>(`/devices/${id}/control`, data).then(r => r.data)

// ── App distribution (APK QR download) ───────────────────────────────────────

export interface AppInfo {
  available: boolean
  version?: string
  filename?: string
  size?: number
}

export const fetchAppInfo = () => api.get<AppInfo>('/app/latest').then(r => r.data)

export interface ServerInfo {
  lan_ip: string
  port: number  // backend's own port — phones connect here directly (not the dev-proxy port)
}

export const fetchServerInfo = () => api.get<ServerInfo>('/server/info').then(r => r.data)

// ── Live device screen ───────────────────────────────────────────────────────

export interface DeviceCapabilities {
  online: boolean
  adb_available: boolean
  adb_serials: string[]
  video_available?: boolean
}

export const fetchDeviceCapabilities = (id: string) =>
  api.get<DeviceCapabilities>(`/devices/${id}/capabilities`).then(r => r.data)

// ── Suites ───────────────────────────────────────────────────────────────────

export const fetchSuites = (params?: { q?: string; tag?: string; page?: number; page_size?: number }) =>
  api.get<SuiteListPage>('/suites', { params }).then(r => r.data)
export const fetchSuite = (id: string) => api.get<Suite>(`/suites/${id}`).then(r => r.data)
export const createSuite = (data: { name: string; app_package: string; project_id?: string; tag: string }) =>
  api.post<Suite>('/suites/manual', data).then(r => r.data)
export const createStepTreeSuite = (data: { name: string; project_id?: string; tag?: string }) =>
  api.post<Suite>('/suites/step-tree', data).then(r => r.data)
export const uploadSuite = (file: File) => {
  const form = new FormData()
  form.append('file', file)
  return api.post<Suite>('/suites', form).then(r => r.data)
}
export const deleteSuite = (id: string) => api.delete(`/suites/${id}`)
export const duplicateSuite = (id: string, name?: string) =>
  api.post<Suite>(`/suites/${id}/duplicate`, { name }).then(r => r.data)
export const importSuite = (data: any) =>
  api.post<Suite>('/suites/import', data).then(r => r.data)

export interface SuiteImportDraft {
  name: string
  platform: 'android' | 'ios' | 'harmony'
  project_id?: string
  app_package: string
  model: string
  sources: { id: string; path: string; expected: string; steps: { action: string; expected: string }[] }[]
  cases: { title: string; preconditions: string[]; steps: { action: string; assertions: { text: string; source_ids: string[] }[] }[] }[]
  changes: string[]
  review_notes: string[]
}
export const previewSuiteImport = (file: File, platform: string) => {
  const form = new FormData()
  form.append('file', file)
  form.append('platform', platform)
  return api.post<SuiteImportDraft>('/suites/import/ai-preview', form, { timeout: 150000 }).then(r => r.data)
}
export const previewSuiteOrganization = (suiteId: string, platform: string) =>
  api.post<SuiteImportDraft>(`/suites/${suiteId}/organize/preview`, { platform }, { timeout: 150000 }).then(r => r.data)
export const confirmSuiteImport = (draft: SuiteImportDraft) =>
  api.post<Suite>('/suites/import/ai-confirm', draft).then(r => r.data)
export const fetchSuiteImportMetadata = (suiteId: string) =>
  api.get<{ parameters: string }[]>(`/suites/${suiteId}/cases`).then(r => {
    const parsed = JSON.parse(r.data[0]?.parameters || '{}')
    return parsed as { source_cases?: SuiteImportDraft['sources']; changes?: string[]; review_notes?: string[]; platform?: string }
  })

// ── Automation catalog (SAB Cases and Test Plans) ────────────────────────

export type AutomationKind = 'cases' | 'plans'

export interface AutomationListItem {
  id: string
  name: string
  description: string
  tags: string[]
  target_package: string
  updated_at: string
  latest_version: number
}

export interface AutomationStep {
  index: number
  kind: 'action' | 'wait' | 'guard' | string
  action: string
  action_name?: string
  wait_ms?: number
  recorded_step?: string
  before_screenshot?: string
  screenshot?: string
  popup_guard?: { title: string; mode: string }
}

export interface AutomationDependency {
  caseID: string
  version: number
  sha256: string
}

export interface AutomationVersion {
  version: number
  sha256: string
  content_sha256?: string
  created_at: string
  updated_at?: string
  uploaded_by?: string
  change_note?: string
  validation?: Record<string, unknown>
  screenshots?: string[]
  steps?: AutomationStep[]
  flow_yaml?: string
  dependencies?: AutomationDependency[]
  plan_yaml?: string
}

export interface AutomationDetail extends AutomationListItem {
  versions: AutomationVersion[]
}

export interface AutomationListResponse {
  items: AutomationListItem[]
}

export const fetchAutomationResources = (kind: AutomationKind, q = '') =>
  api.get<AutomationListResponse>(`/automation/${kind}`, { params: { q } }).then(r => r.data)

export const fetchAutomationResource = (kind: AutomationKind, id: string) =>
  api.get<AutomationDetail>(`/automation/${kind}/${encodeURIComponent(id)}`).then(r => r.data)

export const uploadAutomationCase = (manifest: string, packageFile: File, screenshots: File[]) => {
  const form = new FormData()
  form.append('manifest', manifest)
  form.append('file', packageFile)
  screenshots.forEach(file => {
    // Preserve directory uploads when the browser exposes the relative path.
    form.append('screenshots', file, file.webkitRelativePath || file.name)
  })
  return api.post('/automation/cases', form).then(r => r.data)
}

export const uploadAutomationCaseWorkspace = (input: {
  caseId: string
  name: string
  description: string
  tags: string
  flowPath: string
  files: File[]
}) => {
  const form = new FormData()
  form.append('case_id', input.caseId)
  form.append('name', input.name)
  form.append('description', input.description)
  form.append('tags', input.tags)
  form.append('flow_path', input.flowPath)
  input.files.forEach(file => {
    form.append('files', file, file.webkitRelativePath || file.name)
  })
  return api.post('/automation/cases/workspace', form).then(r => r.data)
}

export const uploadAutomationPlan = (manifest: string, packageFile: File) => {
  const form = new FormData()
  form.append('manifest', manifest)
  form.append('file', packageFile)
  return api.post('/automation/plans', form).then(r => r.data)
}

export const deleteAutomationResource = (kind: AutomationKind, id: string) =>
  api.delete(`/automation/${kind}/${encodeURIComponent(id)}`)

function automationAuthHeaders() {
  const token = getToken()
  return token ? { Authorization: `Bearer ${token}` } : undefined
}

export const downloadAutomationVersion = (kind: AutomationKind, id: string, version: number) =>
  api.get<Blob>(`/automation/${kind}/${encodeURIComponent(id)}/versions/${version}/download`, {
    responseType: 'blob',
    headers: automationAuthHeaders(),
  }).then(r => r.data)

export const fetchAutomationScreenshot = (caseId: string, version: number, fileName: string) =>
  api.get<Blob>(
    `/automation/cases/${encodeURIComponent(caseId)}/versions/${version}/screenshots/${fileName
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`,
    { responseType: 'blob', headers: automationAuthHeaders() },
  ).then(r => r.data)

export interface TrendPoint {
  run_id: string
  created_at: string
  provider: string
  model: string
  passed: number
  failed: number
  errored: number
  total: number
  pass_rate: number
}

export const fetchTrends = (suiteId: string) =>
  api.get<TrendPoint[]>(`/suites/${suiteId}/trends`).then(r => r.data)

// ── Runs ─────────────────────────────────────────────────────────────────────

export interface RunPage { items: Run[]; total: number; has_active: boolean }
export interface RunQueryParams {
  suite_id?: string
  status?: 'all' | 'active' | 'done' | 'problem'
  device_id?: string
  q?: string
  page?: number
  page_size?: number
}

/** Paginated API used by the Runs page. */
export const fetchRunsPage = (params: RunQueryParams = {}) =>
  api.get<RunPage>('/runs', { params }).then(r => r.data)

/**
 * Backward-compatible array API for dashboards and detail pages.
 * Fetch every page so existing callers keep seeing the complete run history.
 */
export const fetchRuns = async (suiteId?: string): Promise<Run[]> => {
  const pageSize = 100
  const first = await fetchRunsPage({ suite_id: suiteId, page: 1, page_size: pageSize })
  if (first.total <= first.items.length) return first.items
  const pageCount = Math.ceil(first.total / pageSize)
  const remaining = await Promise.all(
    Array.from({ length: pageCount - 1 }, (_, index) =>
      fetchRunsPage({ suite_id: suiteId, page: index + 2, page_size: pageSize })
    )
  )
  return [...first.items, ...remaining.flatMap(page => page.items)]
}
export const fetchRun = (id: string) => api.get<Run>(`/runs/${id}`).then(r => r.data)
export interface RecordingItem {
  run_id: string
  task_name: string
  device_id: string
  device_name: string
  created_at: string | null
  finished_at: string | null
  status: string
  file_name: string
  size_bytes: number
  download_url: string
}
export interface RecordingLibrary { items: RecordingItem[]; total: number; total_bytes: number; storage_dir: string }
export const fetchRecordings = (params: { q?: string; page?: number; page_size?: number } = {}) => api.get<RecordingLibrary>("/runs/recordings", { params }).then(r => r.data)
export const deleteRecording = (runId: string) => api.delete(`/runs/recordings/${runId}`)

export const fetchResults = (runId: string) =>
  api.get<TestResult[]>(`/runs/${runId}/results`).then(r => r.data)
export const startRun = (body: {
  suite_id: string
  device_id: string
  model_id: string
  provider?: string
  model?: string
  test_account_id?: string
  max_steps?: number
  max_retries?: number
  isolated?: boolean
  mode?: string
}) => api.post<Run>('/runs', body).then(r => r.data)
export const quickRun = (body: {
  goal: string
  expected?: string
  device_id: string
  model_id: string
  provider?: string
  model?: string
  test_account_id?: string
  max_steps?: number
  app_package?: string
  project_id?: string
  mode?: string
}) => api.post<Run>('/runs/quick', body).then(r => r.data)
export const cancelRun = (id: string) => api.post(`/runs/${id}/cancel`)
export const deleteRun = (id: string) => api.delete(`/runs/${id}`)
export const starResult = (runId: string, resultId: string) =>
  api.post<{ id: string; is_starred: boolean }>(`/runs/${runId}/results/${resultId}/star`).then(r => r.data)
export const fetchSteps = (runId: string, resultId: string) =>
  api.get<StepLog[]>(`/runs/${runId}/results/${resultId}/steps`).then(r => r.data)

// ── Run Comparison ───────────────────────────────────────────────────────────

export interface CompareItem {
  target_id: string
  target_type: 'case' | 'node' | 'flow'
  case_id?: string | null
  node_id?: string | null
  path: string
  expected: string
  status_a: string | null
  status_b: string | null
  reason_a: string
  reason_b: string
  steps_a: number
  steps_b: number
}

export interface CompareOut {
  run_a: Run
  run_b: Run
  cases: CompareItem[]
  summary: { improved: number; regressed: number; unchanged: number }
}

export const compareRuns = (a: string, b: string) =>
  api.get<CompareOut>('/runs/compare', { params: { a, b } }).then(r => r.data)

// ── Run records (per node — memory hygiene) ───────────────────────────────────

export interface CaseResult {
  id: string
  run_id: string
  status: string
  reason: string
  steps: number
  total_tokens: number
  is_starred: boolean
  provider: string
  model: string
  created_at: string
  finished_at: string | null
}

export const fetchNodeResults = (nodeId: string) =>
  api.get<CaseResult[]>(`/nodes/${nodeId}/results`).then(r => r.data)
export const deleteNodeResult = (nodeId: string, resultId: string) =>
  api.delete(`/nodes/${nodeId}/results/${resultId}`)
export const purgeNodeResults = (nodeId: string, scope: 'all' | 'failed') =>
  api.delete<{ deleted: number }>(`/nodes/${nodeId}/results`, { params: { scope } }).then(r => r.data)

export interface NodeListItem {
  node_id: string
  suite_id: string
  suite_name: string
  action: string
  expected: string
  path: string
  reuse_count: number
  child_count: number
  is_link: boolean
}
export interface NodeListPage { total: number; items: NodeListItem[] }
export interface NodeUsageRef {
  node_id: string
  suite_id: string
  suite_name: string
  path: string
  kind: 'link' | 'copy'
}
export interface NodeBrief { node_id: string; action: string; expected: string }
export interface NodeContext {
  node_id: string
  suite_id: string
  suite_name: string
  path: string
  parent: NodeBrief | null
  children: NodeBrief[]
  referrers: NodeUsageRef[]
  reuses: NodeUsageRef | null
}
export const fetchAllNodes = (params: { q?: string; suite_id?: string; include_derived?: boolean; offset?: number; limit?: number }) =>
  api.get<NodeListPage>('/nodes/all', { params }).then(r => r.data)
export const fetchNodeContext = (nodeId: string) =>
  api.get<NodeContext>(`/nodes/${nodeId}/context`).then(r => r.data)


// ── Test-case step-tree nodes ─────────────────────────────────────────────────

export interface StepNode {
  id: string
  suite_id: string
  test_case_id?: string | null
  parent_id: string | null
  action: string
  expected: string
  order: number
  reversible: boolean
  loop_task: boolean
  ref_id?: string | null
  ref_path?: string
}

const caseNodesPath = (suiteId: string, caseId: string) => caseId ? `/suites/${suiteId}/cases/${caseId}/nodes` : `/suites/${suiteId}/suite-tree-nodes`
export const fetchNodes = (suiteId: string, caseId: string) =>
  api.get<StepNode[]>(caseNodesPath(suiteId, caseId)).then(r => r.data)
export const addNode = (suiteId: string, caseId: string, data: { parent_id: string | null; action: string; expected?: string; loop_task?: boolean }) =>
  api.post<StepNode>(caseNodesPath(suiteId, caseId), data).then(r => r.data)
export const updateNode = (suiteId: string, caseId: string, nodeId: string, data: { action?: string; expected?: string; loop_task?: boolean; reversible?: boolean }) =>
  api.put<StepNode>(`${caseNodesPath(suiteId, caseId)}/${nodeId}`, data).then(r => r.data)
export const moveNode = (suiteId: string, caseId: string, nodeId: string, newParentId: string | null) =>
  api.post<StepNode>(`${caseNodesPath(suiteId, caseId)}/${nodeId}/move`, { new_parent_id: newParentId }).then(r => r.data)
export const deleteNode = (suiteId: string, caseId: string, nodeId: string) =>
  api.delete(`${caseNodesPath(suiteId, caseId)}/${nodeId}`)
export const runTree = (data: { suite_id: string; test_case_id: string; device_id: string; model_id: string; provider?: string; model?: string; max_steps: number; test_account_id?: string }) =>
  api.post<Run>('/runs/tree', data).then(r => r.data)
export const runIndependentTree = (data: { tree_id: string; device_id: string; model_id: string; max_steps: number; test_account_id?: string }) => api.post<Run>('/runs/suite-tree', data).then(r => r.data)
export const runIndependentTreeNode = (data: { tree_id: string; node_id: string; device_id: string; model_id: string; max_steps: number; test_account_id?: string }) => api.post<Run>('/runs/suite-tree/node', data).then(r => r.data)
export const runNode = (data: { suite_id: string; test_case_id: string; device_id: string; node_id: string; model_id: string; provider?: string; model?: string; max_steps: number; test_account_id?: string }) =>
  api.post<Run>('/runs/node', data).then(r => r.data)
export const startBatchRun = (data: { suite_id: string; device_id: string; model_id: string; case_ids: string[]; base_path?: string; max_steps?: number; test_account_id?: string; provider?: string; model?: string }) =>
  api.post<Run>('/runs/batch', data).then(r => r.data)

export interface NodeSearchHit { node_id: string; suite_id: string; suite_name: string; path: string; expected: string }
export const searchNodes = (q: string) => api.get<NodeSearchHit[]>('/nodes/search', { params: { q } }).then(r => r.data)
export const copyNode = (suiteId: string, caseId: string, sourceNodeId: string, parentId: string | null, link = false) =>
  api.post<StepNode[]>(`${caseNodesPath(suiteId, caseId)}/copy`, { source_node_id: sourceNodeId, parent_id: parentId, link }).then(r => r.data)

// ── Settings ─────────────────────────────────────────────────────────────────

export const fetchSettings = () => api.get<Settings>('/settings').then(r => r.data)

export interface LLMProvider {
  id: string; provider_id: string; name: string; protocol_type: string; adapter_id: string
  default_base_url: string; auth_type: string; enabled: boolean
  model_presets: string[]
}
export interface LLMProviderInput {
  provider_id: string; name: string; protocol_type: string; adapter_id: string
  default_base_url?: string; auth_type: string; enabled: boolean
  model_presets?: string[]
}
export const fetchLLMProviders = (includeDisabled = true) =>
  api.get<LLMProvider[]>('/settings/llm-providers', { params: { include_disabled: includeDisabled } }).then(r => r.data)
export const createLLMProvider = (data: LLMProviderInput) =>
  api.post<LLMProvider>('/settings/llm-providers', data).then(r => r.data)
export const updateLLMProvider = (id: string, data: LLMProviderInput) =>
  api.put<LLMProvider>(`/settings/llm-providers/${id}`, data).then(r => r.data)
export const deleteLLMProvider = (id: string) => api.delete(`/settings/llm-providers/${id}`)
export interface LLMConnection {
  id: string; name: string; provider: string; provider_catalog_id?: string | null; base_url: string
  has_api_key: boolean; has_aws_credentials: boolean; aws_region_name: string; notes: string
  last_test_status: 'untested' | 'success' | 'failed'; last_test_message: string
  last_tested_at: string | null; model_count: number
}
export interface LLMModel {
  id: string; connection_id: string; model_name: string; description: string
  connection_name?: string; provider?: string
  capabilities: string[]; enabled: boolean; created_at: string | null
  fallback_model_ids: string[]
}
export const fetchEnabledLLMModels = () =>
  api.get<LLMModel[]>('/settings/llm-models').then(r => r.data)
export const fetchLLMConnections = () => api.get<LLMConnection[]>('/settings/llm-connections').then(r => r.data)
export const createLLMConnection = (data: {
  name: string; provider: string; base_url?: string; api_key?: string
  aws_access_key_id?: string; aws_secret_access_key?: string; aws_region_name?: string; notes?: string
}) => api.post<LLMConnection>('/settings/llm-connections', data).then(r => r.data)
export const updateLLMConnection = (id: string, data: Record<string, unknown>) =>
  api.put<LLMConnection>(`/settings/llm-connections/${id}`, data).then(r => r.data)
export const deleteLLMConnection = (id: string) => api.delete(`/settings/llm-connections/${id}`)
export const fetchLLMModels = (connectionId: string) =>
  api.get<LLMModel[]>(`/settings/llm-connections/${connectionId}/models`).then(r => r.data)
export const createLLMModel = (connectionId: string, data: {
  model_name: string; description?: string; capabilities?: string[]; enabled?: boolean; fallback_model_ids?: string[]
}) => api.post<LLMModel>(`/settings/llm-connections/${connectionId}/models`, data).then(r => r.data)
export const updateLLMModel = (id: string, data: {
  model_name: string; description?: string; capabilities?: string[]; enabled?: boolean; fallback_model_ids?: string[]
}) => api.put<LLMModel>(`/settings/llm-models/${id}`, data).then(r => r.data)
export const deleteLLMModel = (id: string) => api.delete(`/settings/llm-models/${id}`)
export const testLLMConnection = (id: string, modelId?: string) =>
  api.post<{ ok: boolean; message: string; tested_model: string }>(`/settings/llm-connections/${id}/test`, null, { params: modelId ? { model_id: modelId } : {} }).then(r => r.data)
export interface RecordingStorageStats {
  directory: string
  retention_days: number
  recording_count: number
  recording_bytes: number
  disk_total_bytes: number
  disk_used_bytes: number
  disk_free_bytes: number
}
export const fetchRecordingStorageStats = () =>
  api.get<RecordingStorageStats>('/settings/recording-storage').then(r => r.data)

export const saveSettings = (data: Partial<Settings> & { clear_secrets?: string[] }) =>
  api.put<Settings>('/settings', data).then(r => r.data)

// ── Project Profiles (external KB / skills / source) ──────────────────────────

export interface Project {
  id: string
  name: string
  app_package: string
  app_ids: Record<string, string>
  kb_path: string
  source_root: string
  kb_search_cmd: string
}

export const fetchProjects = () => api.get<Project[]>('/projects').then(r => r.data)
export const createProject = (data: Partial<Project>) =>
  api.post<Project>('/projects', data).then(r => r.data)
export const updateProject = (id: string, data: Partial<Project>) =>
  api.put<Project>(`/projects/${id}`, data).then(r => r.data)
export const deleteProject = (id: string) => api.delete(`/projects/${id}`)

export const setSuiteAppPackage = (suiteId: string, app_package: string) =>
  api.patch<Suite>(`/suites/${suiteId}`, { app_package }).then(r => r.data)

export const setSuiteTag = (suiteId: string, tag: string) =>
  api.patch<Suite>(`/suites/${suiteId}`, { tag }).then(r => r.data)

// ── Self knowledge base (dictated notes, LLM-organized) ──────────────────────

export interface KnowledgeNote {
  id: string
  title: string
  body: string
  keywords: string[]
  aliases: string[]
  raw_input: string
  created_at: string
  updated_at: string
}

export const fetchKnowledge = (q?: string) =>
  api.get<KnowledgeNote[]>('/knowledge', { params: q ? { q } : {} }).then(r => r.data)
export const addKnowledge = (text: string) =>
  api.post<KnowledgeNote>('/knowledge', { text }).then(r => r.data)
export const updateKnowledge = (
  id: string,
  data: Partial<Pick<KnowledgeNote, 'title' | 'body' | 'keywords' | 'aliases'>>,
) => api.put<KnowledgeNote>(`/knowledge/${id}`, data).then(r => r.data)
export const deleteKnowledge = (id: string) => api.delete(`/knowledge/${id}`)

// ── Auth ──────────────────────────────────────────────────────────────────────

export interface AuthUser {
  id: string
  email: string
  name: string
  account_id: string
  account_name: string
  role: string
}

export interface AuthResponse {
  access_token: string
  token_type: string
  user: AuthUser
}

export interface MeResponse {
  user_id: string
  email: string
  name: string
  account_id: string
  account_name: string
  role: string
}

export interface ApiKeyInfo {
  id: string
  name: string
  key_prefix: string
  created_at: string
  last_used_at: string | null
  permissions: string[]
}

export interface CreateApiKeyResponse {
  api_key: ApiKeyInfo
  full_key: string
}

export interface UserInfo {
  id: string
  email: string
  name: string
  role: string
  created_at: string
  last_login_at: string | null
}

export function getToken(): string | null {
  return localStorage.getItem('sab_token')
}

export function setToken(token: string) {
  localStorage.setItem('sab_token', token)
  api.defaults.headers.common['Authorization'] = `Bearer ${token}`
}

export function clearToken() {
  localStorage.removeItem('sab_token')
  delete api.defaults.headers.common['Authorization']
}

// Initialize auth header from stored token
const storedToken = getToken()
if (storedToken) {
  api.defaults.headers.common['Authorization'] = `Bearer ${storedToken}`
}

export const register = (data: { account_name: string; email: string; password: string; name: string }) =>
  api.post<AuthResponse>('/auth/register', data).then(r => r.data)

export const login = (data: { email: string; password: string }) =>
  api.post<AuthResponse>('/auth/login', data).then(r => r.data)

export const fetchMe = () =>
  api.get<MeResponse>('/auth/me').then(r => r.data)

export const fetchApiKeys = () =>
  api.get<ApiKeyInfo[]>('/account/api-keys').then(r => r.data)

export const createApiKey = (name: string, permissions: string[]) =>
  api.post<CreateApiKeyResponse>('/account/api-keys', { name, permissions }).then(r => r.data)

export const deleteApiKey = (id: string) =>
  api.delete(`/account/api-keys/${id}`)

export const fetchAccountUsers = () =>
  api.get<UserInfo[]>('/account/users').then(r => r.data)

export const createAccountUser = (data: { email: string; password: string; name: string; role: string }) =>
  api.post<UserInfo>('/account/users', data).then(r => r.data)

export const deleteAccountUser = (id: string) =>
  api.delete(`/account/users/${id}`)

export const setSuiteProject = (suiteId: string, project_id: string) =>
  api.patch<Suite>(`/suites/${suiteId}`, { project_id }).then(r => r.data)

export interface ProjectTestAccount {
  id: string
  project_id: string
  name: string
  environment: string
  platforms: string[]
  login_mode: 'phone' | 'email' | 'manual' | 'password'
  username_masked: string
  password_configured: boolean
  verification_code_configured: boolean
  notes: string
  is_default: boolean
}
export type TestAccountInput = Pick<ProjectTestAccount, 'name' | 'environment' | 'platforms' | 'notes' | 'is_default'> & { login_mode: 'phone' | 'email' | 'password'; username?: string; password?: string; verification_code?: string }
export const fetchTestAccounts = (projectId: string) => api.get<ProjectTestAccount[]>(`/projects/${projectId}/test-accounts`).then(r => r.data)
export const saveTestAccount = (projectId: string, body: TestAccountInput, id?: string) => id
  ? api.put<ProjectTestAccount>(`/projects/${projectId}/test-accounts/${id}`, body).then(r => r.data)
  : api.post<ProjectTestAccount>(`/projects/${projectId}/test-accounts`, body).then(r => r.data)
export const deleteTestAccount = (projectId: string, id: string) => api.delete(`/projects/${projectId}/test-accounts/${id}`)

 
// ── Interactive debug console (isolated from formal test history) ───────────
export interface DebugSessionStart {
  session_id: string
  status: string
}
export interface DebugSessionSnapshot {
  session_id: string
  device_id: string
  status: string
  logs: string[]
  next: number
}
export const startDebugSession = (body: {
  device_id: string; goal: string; expected?: string; model_id: string; max_steps: number
}) => api.post<DebugSessionStart>('/debug/sessions', body).then(r => r.data)
export const fetchDebugSession = (id: string, after = 0) =>
  api.get<DebugSessionSnapshot>(`/debug/sessions/${id}`, { params: { after } }).then(r => r.data)
export const stopDebugSession = (id: string) => api.post<DebugSessionStart>(`/debug/sessions/${id}/stop`).then(r => r.data)
 
// ── Versioned execution plans ────────────────────────────────────────────────

export interface SuiteCase {
  id: string
  order: number
  name: string
  path: string
  expected: string
  reference_answer: string
  input_config_json: string
  parameters: string
  checkpoints: string
  loop_task: boolean
}

export interface AudioCorpusItem {
  id: string
  name: string
  original_filename: string
  format: string
  mime_type: string
  size_bytes: number
  duration_seconds: number
  transcript: string
  category: string
  language: string
  created_at: string
  usage_count: number
  tags: string[]
}
export interface AudioPlaybackTurn {
  corpus_id: string
  wait_after_ms: number
}
export interface AudioOutputDevice {
  index: number
  name: string
  channels: number
  default_sample_rate: number
}
export interface AudioCorpusPage {
  items: AudioCorpusItem[]
  total: number
  page: number
  page_size: number
  total_pages: number
  categories: string[]
  total_duration_seconds: number
  referenced_count: number
}

export interface CorpusReferenceCase {
  test_case_id: string
  test_case_name: string
  suite_id: string
  suite_name: string
}
export const fetchAudioCorpusReferences = (id: string) =>
  api.get<{ items: CorpusReferenceCase[] }>(`/audio-corpus/${id}/references`).then(r => r.data.items)
export const fetchAudioCorpus = (params: { q?: string; category?: string; page?: number; page_size?: number } = {}) =>
  api.get<AudioCorpusPage>('/audio-corpus', { params }).then(r => r.data)
export const fetchAudioOutputDevices = () =>
  api.get<{ devices: AudioOutputDevice[] }>('/audio-corpus/output-devices').then(r => r.data.devices)
export const uploadAudioCorpus = async (file: File, metadata: { name?: string; transcript?: string; category?: string; language?: string; tags?: string[] } = {}) => {
  const form = new FormData()
  form.append('file', file)
  form.append('name', metadata.name || '')
  form.append('transcript', metadata.transcript || '')
  form.append('category', metadata.category || 'general')
  form.append('language', metadata.language || 'zh-CN')
  form.append('tags', JSON.stringify(metadata.tags || []))
  return api.post<AudioCorpusItem>('/audio-corpus', form).then(r => r.data)
}
export const batchUploadAudioCorpus = (files: File[], category = 'general', language = 'zh-CN') => {
  const form = new FormData()
  files.forEach(file => form.append('files', file))
  form.append('category', category)
  form.append('language', language)
  return api.post<AudioCorpusItem[]>('/audio-corpus/batch', form).then(r => r.data)
}
export const batchDeleteAudioCorpus = (ids: string[]) =>
  api.post('/audio-corpus/batch-delete', { ids })
export const fetchAudioCorpusById = (id: string) =>
  api.get<AudioCorpusItem>('/audio-corpus/' + id).then(r => r.data)
export const replaceAudioCorpusFile = (id: string, file: File) => {
  const form = new FormData()
  form.append('file', file)
  return api.put<AudioCorpusItem>('/audio-corpus/' + id + '/file', form).then(r => r.data)
}
export const renameAudioCorpusCategory = (old_name: string, new_name: string) =>
  api.put<{ updated: number; category: string }>('/audio-corpus/categories/rename', { old_name, new_name }).then(r => r.data)
export const updateAudioCorpus = (id: string, body: Pick<AudioCorpusItem, 'name' | 'transcript' | 'category' | 'language' | 'tags'>) =>
  api.put<AudioCorpusItem>(`/audio-corpus/${id}`, body).then(r => r.data)
export const fetchAudioCorpusFile = (id: string) =>
  api.get<Blob>(`/audio-corpus/${id}/file`, { responseType: 'blob' }).then(r => r.data)
export const deleteAudioCorpus = (id: string) => api.delete(`/audio-corpus/${id}`)


export type ManagedCorpusType = 'text' | 'image' | 'video' | 'file'
export interface ManagedCorpusItem {
  id: string
  media_type: ManagedCorpusType
  name: string
  content: string
  original_filename: string
  mime_type: string
  size_bytes: number
  category: string
  tags: string[]
  created_at: string
  usage_count: number
}
export interface ManagedCorpusPage {
  items: ManagedCorpusItem[]
  total: number
  page: number
  page_size: number
  total_pages: number
  categories: string[]
  referenced_count: number
}
export const fetchManagedCorpus = (type: ManagedCorpusType, params: { q?: string; category?: string; page?: number; page_size?: number } = {}) =>
  api.get<ManagedCorpusPage>(`/corpus-library/${type}`, { params }).then(r => r.data)
export const fetchManagedCorpusReferences = (type: ManagedCorpusType, id: string) =>
  api.get<{ items: CorpusReferenceCase[] }>(`/corpus-library/${type}/${id}/references`).then(r => r.data.items)
export const createManagedCorpus = (type: ManagedCorpusType, data: { name: string; content?: string; category: string; tags: string[]; file?: File }) => {
  const form = new FormData()
  form.append('name', data.name)
  form.append('content', data.content || '')
  form.append('category', data.category || 'general')
  form.append('tags', JSON.stringify(data.tags || []))
  if (data.file) form.append('file', data.file)
  return api.post<ManagedCorpusItem>(`/corpus-library/${type}`, form).then(r => r.data)
}
export const updateManagedCorpus = (type: ManagedCorpusType, id: string, data: { name: string; content?: string; category: string; tags: string[] }) =>
  api.put<ManagedCorpusItem>(`/corpus-library/${type}/${id}`, data).then(r => r.data)
export const deleteManagedCorpus = (type: ManagedCorpusType, id: string) =>
  api.delete(`/corpus-library/${type}/${id}`)
export const batchDeleteManagedCorpus = (type: ManagedCorpusType, ids: string[]) =>
  api.post(`/corpus-library/${type}/batch-delete`, { ids })
export const replaceManagedCorpusFile = (type: ManagedCorpusType, id: string, file: File) => {
  const form = new FormData()
  form.append('file', file)
  return api.put<ManagedCorpusItem>(`/corpus-library/${type}/${id}/file`, form).then(r => r.data)
}
export const fetchManagedCorpusFile = (type: ManagedCorpusType, id: string) =>
  api.get<Blob>(`/corpus-library/${type}/${id}/file`, { responseType: 'blob' }).then(r => r.data)
export const renameManagedCorpusCategory = (type: ManagedCorpusType, old_name: string, new_name: string) =>
  api.put<{ updated: number; category: string }>(`/corpus-library/categories/${type}/rename`, { old_name, new_name }).then(r => r.data)

export interface CorpusAssetRef {
  source: string
  asset_id: string
  media_type: 'text' | 'image' | 'audio' | 'video' | 'file'
  name: string
  mime_type?: string
  size_bytes?: number
  duration_seconds?: number
  transcript?: string
  content?: string
  language?: string
  category?: string
  tags?: string[]
  created_at?: string
}

export interface CorpusAssetList {
  media_type: string
  supported_media_types: string[]
  items: CorpusAssetRef[]
}

export const fetchCorpusAssets = (params: { media_type?: string; q?: string; limit?: number } = {}) =>
  api.get<CorpusAssetList>('/corpus/assets', { params }).then(r => r.data)

export interface ExecutionPlanIntent {
  description: string
  expected_result: string
  source: 'user_confirmed' | 'user_edited' | 'auto_generated' | 'ai_suggested' | 'legacy_import' | 'manual' | string
  status: 'confirmed' | 'needs_confirmation' | 'draft' | string
}

export interface ExecutionPlanStep {
  step_id: string
  sequence: number
  action: string
  args: Record<string, unknown>
  executor: 'deterministic' | 'ai' | 'hybrid' | 'system'
  intent?: ExecutionPlanIntent | null
  execution_channel?: 'system_api' | 'ui_automation' | 'ai_agent'
  locator?: Record<string, unknown> | null
  /** Skip semantic UI lookup and tap the recorded coordinate directly. */
  force_coordinate?: boolean
  fallback?: Record<string, unknown> | null
  precondition?: Record<string, unknown> | null
  wait_condition?: Record<string, unknown> | null
  verification?: Record<string, unknown> | null
  on_failure?: string
  [key: string]: unknown
}

export interface ExecutionPlan {
  id: string
  test_case_id?: string | null
  suite_id: string
  version: number
  status: 'draft' | 'validated' | 'deprecated' | string
  source: string
  platform: string
  app_package: string
  metadata: Record<string, unknown>
  steps: ExecutionPlanStep[]
  warnings: string[]
  previous_plan_id?: string | null
  validated_run_id: string
  created_at: string
  updated_at: string
}

export const fetchSuiteCases = (suiteId: string) =>
  api.get<SuiteCase[]>(`/suites/${suiteId}/cases`).then(r => r.data)
export const createSuiteCase = (suiteId: string, name: string) =>
  api.post<SuiteCase>(`/suites/${suiteId}/cases`, { name, path: name, expected: '' }).then(r => r.data)
export const updateSuiteCase = (suiteId: string, caseId: string, data: {
  name?: string
  path: string
  expected: string
  reference_answer?: string
  input_config_json: string
  parameters?: string
  checkpoints?: string
  loop_task?: boolean
}) => api.put<SuiteCase>(`/suites/${suiteId}/cases/${caseId}`, data).then(r => r.data)
export const renameSuiteCase = (suiteId: string, caseId: string, name: string) =>
  api.patch<SuiteCase>(`/suites/${suiteId}/cases/${caseId}/name`, { name }).then(r => r.data)
export const deleteSuiteCase = (suiteId: string, caseId: string) =>
  api.delete(`/suites/${suiteId}/cases/${caseId}`)
export const fetchExecutionPlans = (caseId: string) =>
  api.get<ExecutionPlan[]>(`/execution-plans/cases/${caseId}`).then(r => r.data)
export const createExecutionPlan = (caseId: string, platform: string) =>
  api.post<ExecutionPlan>(`/execution-plans/cases/${caseId}`, { platform }).then(r => r.data)
export const createExecutionPlanVersion = (planId: string, body: {
  steps: ExecutionPlanStep[]
  metadata?: Record<string, unknown>
  warnings?: string[]
  platform?: string
}) => api.post<ExecutionPlan>(`/execution-plans/${planId}/versions`, body).then(r => r.data)

export const updateExecutionPlan = (planId: string, body: {
  steps: ExecutionPlanStep[]
  metadata?: Record<string, unknown>
  warnings?: string[]
  platform?: string
}) => api.put<ExecutionPlan>(`/execution-plans/${planId}`, body).then(r => r.data)

export const runExecutionPlan = (planId: string, body: {
  device_id: string
  model_id: string
  max_steps?: number
}) => api.post<Run>(`/execution-plans/${planId}/run`, body).then(r => r.data)
