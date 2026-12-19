import type { AppearanceSettings, ConversationSettings, HarnessDefaults } from './settings'
import type { AppDiagnostics } from './diagnostics'
import type {
  AccountQuota,
  EnginePackageSnapshot,
  EngineSkillSnapshot,
  ExtensionEngine,
  McpAddInput,
  McpEngineSnapshot,
  UsageFilters,
  UsageReport,
} from './extensions'

export type { McpAddInput, UsageFilters, ExtensionEngine }

// ---------------------------------------------------------------------------
// 独立浏览器窗口 + 分享到会话
// ---------------------------------------------------------------------------

export interface BrowserWinTabInfo {
  id: string
  title: string
  url: string
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  active: boolean
  favicon?: string
}

export type SharePayloadKind = 'link' | 'text' | 'image' | 'annotation'

export interface ShareToThreadInput {
  kind: SharePayloadKind
  url?: string
  title?: string
  text?: string
  imageData?: string
  mimeType?: string
  fromUrl?: string
}

export interface ShareToComposerEvent extends ShareToThreadInput {
  threadId: string
}

export type HarnessId = 'pi' | 'omp' | 'prime' | 'claude' | 'codex' | 'acp' | 'dsh'

export const HARNESS_IDS: readonly HarnessId[] = ['pi', 'omp', 'prime', 'claude', 'codex', 'acp', 'dsh']

export const HARNESS_LABELS: Record<HarnessId, string> = {
  pi: 'Pi',
  omp: 'OMP',
  prime: 'Prime Agent',
  claude: 'Claude Code',
  codex: 'Codex',
  acp: 'ACP',
  dsh: 'dsh',
}

/** Engines whose native wire protocol is bridged into the canonical Pi-style RPC event stream. */
export const BRIDGED_HARNESS_IDS: readonly HarnessId[] = ['claude', 'codex', 'acp', 'dsh']

export function isBridgedHarness(harness: HarnessId): boolean {
  return BRIDGED_HARNESS_IDS.includes(harness)
}

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

export type PrimeImplementation = 'rust' | 'typescript'

export interface HarnessStatus {
  id: HarnessId
  name: string
  path: string | null
  version: string | null
  implementation?: PrimeImplementation
  ready: boolean
  error?: string
  agentDir: string
  sessionRoot: string
}

export function getConnectedHarnesses(harnesses: Record<HarnessId, HarnessStatus>): HarnessStatus[] {
  return HARNESS_IDS.map((id) => harnesses[id]).filter((status): status is HarnessStatus => Boolean(status?.ready))
}

export interface ModelDescriptor {
  provider: string
  id: string
  name: string
  reasoning: boolean
  contextWindow: number
  maxTokens?: number
  availableThinkingLevels: ThinkingLevel[]
  fastModeSupported?: boolean
}

export interface ModelCatalogResult {
  harness: HarnessId
  models: ModelDescriptor[]
  warning?: string
  fetchedAt: number
}

export interface ProjectEntry {
  id: string
  name: string
  path: string
  addedAt: number
  defaultHarness: HarnessId
  /** Tool-permission preset for this project; defaults to 'approval'. */
  trustPreset?: import('./tool-policy').TrustPreset
  /** Fine-grained allow/ask/deny permission rules evaluated before the preset. */
  permissionRules?: import('./tool-policy').ToolPermissionRule[]
}

export type ThreadRunStatus =
  | 'idle'
  | 'starting'
  | 'streaming'
  | 'compacting'
  | 'waiting_ui'
  | 'disconnected'
  | 'error'

export interface RuntimeDisconnectInfo {
  code: number | null
  signal: string | null
  reason: string
  stderrTail?: string
  wasStreaming: boolean
  lastPrompt?: string | null
  disconnectedAt: number
}

export interface ThreadEntry {
  id: string
  projectId: string
  title: string
  harness: HarnessId
  cwd: string
  worktreeBranch?: string | null
  sessionPath?: string | null
  parentThreadId?: string | null
  forkedFromEntryId?: string | null
  modelProvider?: string | null
  modelId?: string | null
  thinkingLevel: ThinkingLevel
  createdAt: number
  updatedAt: number
  status: ThreadRunStatus
  lastError?: string | null
  /** User-managed labels. Empty when unset. */
  tags?: string[]
  pinned?: boolean
  archived?: boolean
  /** Set by the main process when a turn actually ends. Reading history does not set this. */
  lastTurnEndedAt?: number | null
  /** Authoritative end state of the last real turn; written only by the main process, never inferred from history. */
  lastTurnOutcome?: TurnOutcomeRecord | null
  taskStartedAt?: number | null
  /** The last unexpected loss of the engine process, kept across restarts so the interruption can be shown with its reason. */
  lastDisconnect?: { reason: string; at: number; wasStreaming: boolean } | null
}

export type TurnOutcome = 'success' | 'failed' | 'aborted' | 'disconnected'

export const TURN_OUTCOME_LABELS: Record<TurnOutcome, string> = {
  success: '成功',
  failed: '失败',
  aborted: '已停止',
  disconnected: '断线',
}

export interface TurnOutcomeRecord {
  turnId: string
  outcome: TurnOutcome
  endedAt: number
  /** Engine or runtime reason for a failed / disconnected turn; null otherwise. */
  reason: string | null
}

export interface ImageAttachment {
  id: string
  type: 'image'
  data: string
  mimeType: string
  name?: string
  sizeBytes?: number
}

export interface WorkspaceFileEntry {
  path: string
  name: string
}

export interface WorkspaceDirEntry {
  name: string
  path: string
  isDirectory: boolean
  sizeBytes?: number
}

export interface WorkspaceFileContent {
  path: string
  content: string
  sizeBytes: number
  truncated: boolean
  binary: boolean
  language?: string
  /** SHA-256 of the original file bytes. Absent when the file is too large to hash here. */
  revision?: string | null
}

export type ExternalEditorId = 'vscode' | 'cursor' | 'explorer'

export interface ExternalEditorInfo {
  id: ExternalEditorId
  label: string
  available: boolean
  path?: string | null
}

export interface TerminalOutputEvent {
  runId: string
  stream: 'stdout' | 'stderr' | 'system'
  text: string
}

export interface TerminalExitEvent {
  runId: string
  code: number | null
  signal: string | null
  timedOut: boolean
  /** True when the run ended because it was stopped by the user or the app, not on its own. */
  cancelled: boolean
}

export interface BrowserEgoStatus {
  available: boolean
  path: string | null
  version: string | null
  error?: string
}

export interface BrowserMcpServer {
  name: string
  /** Config file the server was discovered in. */
  source: string
  command?: string
  args?: string[]
  url?: string
  browserLike: boolean
}

export interface BrowserStatus {
  ego: BrowserEgoStatus
  mcpServers: BrowserMcpServer[]
  fetchedAt: number
}

export interface BrowserSpaceInfo {
  id: number
  name: string
  ownership?: string
}

export interface BrowserTabInfo {
  label?: string
  title: string
  url: string
  active: boolean
}

export interface BrowserOpenResult {
  url: string
  title: string
  spaceId: number | null
  /** Tab list captured in the same script round (saves a second ego-browser spawn). */
  tabs?: BrowserTabInfo[]
}

export interface BrowserScreenshotResult {
  data: string
  mimeType: string
  url: string
  title: string
}

export interface SlashCommandDescriptor {
  name: string
  description?: string
  source: 'builtin' | 'extension' | 'prompt' | 'skill'
  argsHint?: string
}

export interface SessionForkMessage {
  entryId: string
  parentId: string | null
  text: string
  timestamp?: number
  assistantPreview?: string
  model?: string
  depth: number
}

export interface SessionTreeSnapshot {
  sessionPath: string | null
  leafId: string | null
  messages: SessionForkMessage[]
  supportsNativeFork: boolean
}

export interface ForkThreadInput {
  threadId: string
  entryId?: string | null
  mode: 'new-thread' | 'in-place'
  harness?: HarnessId
  title?: string
}

export interface ForkThreadResult {
  thread: ThreadEntry
  prefillText?: string
  cancelled?: boolean
}

export interface TokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  costTotal?: number
}

export interface ContextUsageInfo {
  tokens: number | null
  contextWindow: number
  percent: number | null
}

export interface ToolCallItem {
  id: string
  name: string
  argsText: string
  args?: Record<string, unknown>
  status: 'running' | 'success' | 'error'
  output: string
  isError: boolean
  durationMs?: number
}

export type AssistantPart =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; toolCallId: string }

export type TimelineItem =
  | {
      id: string
      role: 'user'
      text: string
      images?: ImageAttachment[]
      timestamp: number
    }
  | {
      id: string
      role: 'assistant'
      parts: AssistantPart[]
      toolCalls: Record<string, ToolCallItem>
      streaming: boolean
      stopReason?: string
      errorMessage?: string
      model?: string
      usage?: TokenUsage
      timestamp: number
    }
  | {
      id: string
      role: 'notice'
      kind: 'info' | 'warning' | 'error' | 'compaction'
      text: string
      details?: string
      timestamp: number
    }
  | {
      id: string
      role: 'change-summary'
      turnId?: string
      changes: GitTurnChanges
      timestamp: number
    }

export interface GitTurnChanges {
  files: number
  added: number
  removed: number
}

export interface ExtensionUiRequest {
  id: string
  threadId: string
  method: 'select' | 'confirm' | 'input' | 'editor'
  title: string
  message?: string
  command?: string
  options?: string[]
  placeholder?: string
  prefill?: string
  timeout?: number
  /** True when the engine withdrew a previously issued request; the renderer should drop it. */
  dismissed?: boolean
  /** Risk assessment attached by the project trust policy (confirm/select only). */
  risk?: { level: import('./tool-policy').ToolRiskLevel; reasons: string[]; command?: string | null }
  policyPreset?: import('./tool-policy').TrustPreset
  /** Suggested rule target + pattern for one-click "remember in session / project" shortcuts. */
  suggestedRule?: { target: import('./tool-policy').PermissionRuleTarget; pattern: string } | null
}

export interface ExtensionUiResponse {
  id: string
  value?: string
  confirmed?: boolean
  cancelled?: boolean
}

export interface GitWorktreeInfo {
  path: string
  head: string
  branch: string | null
  isMain: boolean
  isBare: boolean
  detached: boolean
}

export interface GitFileChange {
  path: string
  oldPath?: string
  indexStatus: string
  worktreeStatus: string
  untracked: boolean
  staged: boolean
}

export interface GitStatusSummary {
  isRepo: boolean
  repoRoot?: string
  branch: string | null
  ahead: number
  behind: number
  /** True when the current branch tracks an upstream remote branch. */
  hasUpstream?: boolean
  /** Remote repository URL (origin or first remote) for push & PR compare URLs. */
  remoteUrl?: string | null
  /** True when GitHub CLI (`gh`) is detected on the host machine. */
  ghAvailable?: boolean
  changes: GitFileChange[]
  worktrees: GitWorktreeInfo[]
  error?: string
}

export interface CliSessionSummary {
  harness: HarnessId
  sessionPath: string
  sessionId: string
  cwd: string
  title: string
  updatedAt: number
}

export interface PersistedState {
  projects: ProjectEntry[]
  threads: ThreadEntry[]
  customBinaryPaths: Partial<Record<HarnessId, string>>
  appearance: AppearanceSettings
  conversation: ConversationSettings
  defaultProjectTrust: import('./tool-policy').TrustPreset
  harnessDefaults: Partial<Record<HarnessId, HarnessDefaults>>
  herdr: import('./herdr').HerdrSettings
  activeHarness: HarnessId
  activeProjectId: string | null
  activeThreadId: string | null
}

export interface ThreadEventEnvelope {
  threadId: string
  harness: HarnessId
  event: Record<string, unknown>
}

export interface ThreadStatusUpdate {
  threadId: string
  status: ThreadRunStatus
  updatedAt?: number
  title?: string
  sessionPath?: string | null
  lastError?: string | null
  disconnectInfo?: RuntimeDisconnectInfo | null
  contextUsage?: ContextUsageInfo
  modelProvider?: string | null
  modelId?: string | null
  thinkingLevel?: ThinkingLevel
  statusText?: string | null
  /** Present when this update is caused by a real turn end. */
  lastTurnOutcome?: TurnOutcomeRecord | null
  taskStartedAt?: number | null
}

export interface CreateThreadInput {
  /** Background lanes must not replace the active session. */
  background?: boolean
  projectId: string
  harness: HarnessId
  title?: string
  cwd?: string
  worktreeBranch?: string | null
  sessionPath?: string | null
  parentThreadId?: string | null
  forkedFromEntryId?: string | null
  modelProvider?: string | null
  modelId?: string | null
  thinkingLevel?: ThinkingLevel
}

export interface SendPromptInput {
  threadId: string
  message: string
  images?: ImageAttachment[]
  streamingBehavior?: 'steer' | 'followUp'
  /** Id the renderer chose for this request; the optimistic user item is `usr-<sendId>` and the receipt returns it. */
  sendId?: string
}

/** Confirms that one request was handed to the engine: the same `sendId` it was sent with, and the turn it started. */
export interface SendReceipt {
  sendId: string | null
  turnId: string | null
}

export interface CustomWallpaperInfo {
  exists: boolean
  dataUrl: string | null
  fileName: string | null
  mimeType: string | null
  sizeBytes: number
  updatedAt: number | null
}

export interface SetCustomWallpaperInput {
  dataBase64: string
  mimeType: string
  fileName?: string
}

export interface AgentUiApi {
  getState(): Promise<PersistedState>
  getDiagnostics(refresh?: boolean): Promise<AppDiagnostics>
  discoverHarnesses(refresh?: boolean): Promise<Record<HarnessId, HarnessStatus>>
  testHarnessPath(harness: HarnessId, binaryPath: string): Promise<HarnessStatus>
  setCustomBinaryPath(harness: HarnessId, binaryPath: string | null): Promise<Record<HarnessId, HarnessStatus>>
  setHarnessDefaults(harness: HarnessId, defaults: HarnessDefaults): Promise<HarnessDefaults>
  setAppearance(patch: Partial<AppearanceSettings>): Promise<AppearanceSettings>
  getCustomWallpaper(): Promise<CustomWallpaperInfo>
  pickCustomWallpaper(): Promise<CustomWallpaperInfo | null>
  setCustomWallpaperData(input: SetCustomWallpaperInput): Promise<CustomWallpaperInfo>
  clearCustomWallpaper(): Promise<void>
  setConversationSettings(patch: Partial<ConversationSettings>): Promise<ConversationSettings>
  setDefaultProjectTrust(preset: import('./tool-policy').TrustPreset): Promise<import('./tool-policy').TrustPreset>
  setActiveHarness(harness: HarnessId): Promise<void>
  getModelCatalog(harness: HarnessId, refresh?: boolean): Promise<ModelCatalogResult>
  pickDirectory(): Promise<string | null>
  pickExecutable(): Promise<string | null>
  addProject(dirPath: string): Promise<ProjectEntry>
  removeProject(projectId: string): Promise<void>
  setActiveProject(projectId: string | null): Promise<{ activeProjectId: string | null; activeThreadId: string | null }>
  setProjectTrust(projectId: string, preset: import('./tool-policy').TrustPreset): Promise<ProjectEntry>
  setProjectRules(projectId: string, rules: import('./tool-policy').ToolPermissionRule[]): Promise<ProjectEntry>
  addThreadSessionRule(
    threadId: string,
    rule: Omit<import('./tool-policy').ToolPermissionRule, 'id' | 'createdAt'>,
  ): Promise<import('./tool-policy').ToolPermissionRule[]>
  getThreadSessionRules(threadId: string): Promise<import('./tool-policy').ToolPermissionRule[]>
  clearThreadSessionRules(threadId: string): Promise<void>
  createThread(input: CreateThreadInput): Promise<ThreadEntry>
  deleteThread(threadId: string): Promise<{ activeProjectId: string | null; activeThreadId: string | null }>
  setActiveThread(threadId: string | null): Promise<{ activeProjectId: string | null; activeThreadId: string | null }>
  updateThreadMeta(threadId: string, patch: Partial<Pick<ThreadEntry, 'title' | 'harness' | 'modelProvider' | 'modelId' | 'thinkingLevel' | 'tags' | 'pinned' | 'archived'>>): Promise<ThreadEntry>
  getThreadTimeline(threadId: string): Promise<TimelineItem[]>
  getThreadTurnDiff(threadId: string, summaryId: string): Promise<string | null>
  sendPrompt(input: SendPromptInput): Promise<SendReceipt>
  terminateTask(threadId: string): Promise<void>
  abortThread(threadId: string): Promise<void>
  reconnectThread(threadId: string): Promise<void>
  retryLastPrompt(threadId: string): Promise<void>
  setThreadModel(threadId: string, provider: string, modelId: string): Promise<void>
  setThreadThinking(threadId: string, level: ThinkingLevel): Promise<void>
  compactThread(threadId: string): Promise<void>
  respondExtensionUi(threadId: string, response: ExtensionUiResponse): Promise<void>
  listWorkspaceFiles(cwd: string, query?: string): Promise<WorkspaceFileEntry[]>
  listWorkspaceDir(cwd: string, relPath?: string): Promise<WorkspaceDirEntry[]>
  readWorkspaceFile(cwd: string, relPath: string): Promise<WorkspaceFileContent>
  setUnsavedEdits(files: import('./unsaved-edits').UnsavedFileRef[]): Promise<import('./unsaved-edits').UnsavedFileRef[]>
  cancelQuit(): Promise<import('./unsaved-edits').UnsavedFileRef[]>
  quitDiscardingEdits(): Promise<void>
  onConfirmQuit(cb: (files: import('./unsaved-edits').UnsavedFileRef[]) => void): () => void
  onAppearance(cb: (appearance: import('./settings').AppearanceSettings) => void): () => void
  writeWorkspaceFile(
    cwd: string,
    relPath: string,
    content: string,
    expectedRevision: string,
  ): Promise<import('./file-edit').WorkspaceFileWriteResult>
  listExternalEditors(): Promise<ExternalEditorInfo[]>
  openInExternalEditor(
    cwd: string,
    relPath: string,
    line?: number,
    editor?: ExternalEditorId,
  ): Promise<{ editor: ExternalEditorId; target: string }>
  terminalStart(cwd: string, command: string): Promise<string>
  terminalStop(runId: string): Promise<void>
  onTerminalOutput(cb: (event: TerminalOutputEvent) => void): () => void
  onTerminalExit(cb: (event: TerminalExitEvent) => void): () => void

  // ── Herdr 持久终端 ──
  herdrStatus(refresh?: boolean): Promise<import('./herdr').HerdrStatusReport>
  herdrTestPath(path: string): Promise<import('./herdr').HerdrStatus>
  herdrStartServer(): Promise<import('./herdr').HerdrServerStatus>
  herdrSnapshot(connectionId?: number): Promise<import('./herdr').HerdrSnapshotView>
  herdrReadPane(paneId: string, source?: 'visible' | 'recent' | 'recent-unwrapped'): Promise<string>
  herdrCreateWorkspace(cwd: string, label: string): Promise<{ workspaceId: string; tabId: string; paneId: string }>
  herdrSetAssociation(projectId: string, association: import('./herdr').HerdrAssociation | null): Promise<import('./herdr').HerdrSettings>
  herdrUpdateSettings(patch: Partial<Pick<import('./herdr').HerdrSettings, 'customPath' | 'session'>>): Promise<import('./herdr').HerdrSettings>
  herdrFocusTab(tabId: string): Promise<void>
  herdrLaunchAgent(kind: import('./herdr').HerdrLaunchKind, cwd: string, workspaceLabel: string, projectId?: string | null): Promise<import('./herdr').HerdrLaunchResult>
  herdrAttachStream(paneId: string, options: import('./herdr').HerdrAttachOptions): Promise<{ streamId: string; mode: import('./herdr').HerdrStreamMode }>
  herdrStreamInput(streamId: string, text: string): Promise<void>
  herdrStreamResize(streamId: string, cols: number, rows: number): Promise<void>
  herdrReleaseStream(streamId: string): Promise<void>
  onHerdrFrame(cb: (event: import('./herdr').HerdrFrameEvent) => void): () => void
  onHerdrStreamClosed(cb: (event: import('./herdr').HerdrStreamClosedEvent) => void): () => void
  onHerdrConnectionChanged(cb: (connectionId: number) => void): () => void

  browserStatus(refresh?: boolean): Promise<BrowserStatus>
  browserSpaces(): Promise<BrowserSpaceInfo[]>
  browserTabs(): Promise<BrowserTabInfo[]>
  browserOpen(url: string): Promise<BrowserOpenResult>
  browserActivateTab(label: string): Promise<BrowserTabInfo[]>
  browserScreenshot(): Promise<BrowserScreenshotResult>
  getThreadCommands(threadId: string): Promise<SlashCommandDescriptor[]>
  getThreadForkTree(threadId: string): Promise<SessionTreeSnapshot>
  forkThread(input: ForkThreadInput): Promise<ForkThreadResult>
  listCliSessions(harness?: HarnessId): Promise<CliSessionSummary[]>
  searchSessions(query: string, options?: import('./session-search').SessionSearchOptions): Promise<import('./session-search').SessionSearchResponse>
  gitGetStatus(cwd: string): Promise<GitStatusSummary>
  gitGetDiff(cwd: string, filePath?: string, staged?: boolean): Promise<string>
  gitStageFile(cwd: string, filePath: string): Promise<void>
  gitUnstageFile(cwd: string, filePath: string): Promise<void>
  gitDiscardFile(cwd: string, filePath: string, untracked?: boolean): Promise<void>
  gitCommit(cwd: string, message: string): Promise<void>
  gitGenerateCommitMessage(cwd: string, harness?: HarnessId): Promise<import('./git-pr').GitCommitSuggestion>
  gitPush(cwd: string): Promise<import('./git-pr').GitPushResult>
  gitGetLinkedPr(cwd: string, refresh?: boolean): Promise<import('./git-pr').LinkedPullRequest | null>
  gitCreatePr(input: import('./git-pr').GitPrCreateInput): Promise<import('./git-pr').GitPrCreateResult>
  gitCreateWorktree(repoPath: string, branchName: string, baseRef?: string): Promise<GitWorktreeInfo>
  gitRemoveWorktree(repoPath: string, worktreePath: string, force?: boolean): Promise<void>
  onThreadEvent(cb: (envelope: ThreadEventEnvelope) => void): () => void
  onThreadStatus(cb: (update: ThreadStatusUpdate) => void): () => void
  onExtensionUiRequest(cb: (req: ExtensionUiRequest) => void): () => void
  onFocusThread(cb: (threadId: string) => void): () => void
  onQuickChat(cb: () => void): () => void

  // ── 设置：MCP / 插件 / 技能 / 使用情况 ──
  getEngineMcp(engine: ExtensionEngine, projectPath?: string | null): Promise<McpEngineSnapshot>
  mcpAddServer(input: McpAddInput, projectPath?: string | null): Promise<McpEngineSnapshot>
  mcpRemoveServer(engine: ExtensionEngine, scope: 'user' | 'project', name: string, projectPath?: string | null): Promise<McpEngineSnapshot>
  mcpCheckLive(engine: ExtensionEngine, projectPath?: string | null): Promise<McpEngineSnapshot>
  getEnginePackages(engine: ExtensionEngine, projectPath?: string | null): Promise<EnginePackageSnapshot>
  packageInstall(engine: ExtensionEngine, source: string, scope: 'user' | 'project', projectPath?: string | null): Promise<EnginePackageSnapshot>
  packageRemove(engine: ExtensionEngine, name: string, scope: 'user' | 'project', projectPath?: string | null): Promise<EnginePackageSnapshot>
  packageUpdate(engine: ExtensionEngine, name: string | null, scope: 'user' | 'project', projectPath?: string | null): Promise<EnginePackageSnapshot>
  getEngineSkills(engine: ExtensionEngine, projectPath?: string | null): Promise<EngineSkillSnapshot>
  readSkillFile(filePath: string): Promise<{ path: string; content: string; truncated: boolean }>
  getUsageReport(filters?: UsageFilters, refresh?: boolean): Promise<UsageReport>

  // ── 独立浏览器窗口 ──
  browserWindowShow(): Promise<void>
  browserWindowIsOpen(): Promise<boolean>
  browserWinCreateTab(url?: string): Promise<BrowserWinTabInfo[]>
  browserWinCloseTab(tabId: string): Promise<BrowserWinTabInfo[]>
  browserWinActivateTab(tabId: string): Promise<BrowserWinTabInfo[]>
  browserWinNavigate(url: string): Promise<BrowserWinTabInfo[]>
  browserWinGoBack(): Promise<BrowserWinTabInfo[]>
  browserWinGoForward(): Promise<BrowserWinTabInfo[]>
  browserWinReload(): Promise<BrowserWinTabInfo[]>
  browserWinStop(): Promise<BrowserWinTabInfo[]>
  browserWinSetInsets(top: number): Promise<void>
  browserWinShare(target: { threadId: string; kind: SharePayloadKind }): Promise<void>
  browserWinStartPick(): Promise<import('./browser-annotation').BrowserPickedElement | null>
  browserWinCancelPick(): Promise<void>
  browserWinShareAnnotation(input: import('./browser-annotation').BrowserAnnotationShareInput): Promise<void>
  onBrowserWinTabs(cb: (tabs: BrowserWinTabInfo[]) => void): () => void
  onShareToComposer(cb: (event: ShareToComposerEvent) => void): () => void

  // ── 定时任务与 Prime 心跳 ──
  schedulesList(): Promise<import('./scheduler').ScheduleSnapshot>
  schedulesUpsert(input: import('./scheduler').UpsertScheduledTaskInput): Promise<import('./scheduler').ScheduleSnapshot>
  schedulesToggle(taskId: string, enabled: boolean): Promise<import('./scheduler').ScheduleSnapshot>
  schedulesDelete(taskId: string): Promise<import('./scheduler').ScheduleSnapshot>
  schedulesRunNow(taskId: string): Promise<import('./scheduler').ScheduleRunRecord>
  schedulesPrimeHeartbeat(): Promise<import('./scheduler').PrimeHeartbeatStatus>
  onScheduleUpdated(cb: (snapshot: import('./scheduler').ScheduleSnapshot) => void): () => void

  // ── Studio：验证、检查点、对比、记忆、模板。失败时 preload 抛出带 `failure`（StudioFailure）的 Error ──
  studioVerification(projectId: string): Promise<import('./studio-contract').VerificationSnapshot>
  studioSaveVerification(projectId: string, steps: import('./verification').VerificationStep[], enabled: boolean, approve: boolean, cwd: string): Promise<import('./studio-contract').VerificationSnapshot>
  /** Manual run of one saved step. `automatic` is decided in the main process and cannot be passed from the page. */
  studioRunVerification(input: { projectId: string; cwd: string; stepId: string; acknowledgedHighRisk?: boolean; acknowledgedCommand?: string | null; expectedCommand?: string; threadId?: string | null }): Promise<import('./studio-contract').RunVerificationOutcome>
  studioRunSavedSteps(input: { projectId: string; cwd: string; selectedIds?: string[]; commands: { id: string; command: string }[]; threadId?: string | null }): Promise<import('./studio-contract').RunStepsOutcome>
  studioCancelVerification(runId: string): Promise<{ cancelled: boolean; reason?: string }>
  onStudioVerificationEvent(callback: (event: import('./studio-contract').VerificationEvent) => void): () => void
  studioMemories(projectId: string): Promise<{ records: import('./studio-contract').MemoryView[]; enabledIds: string[] }>
  studioAddMemory(input: { projectId: string; kind: import('./project-memory').MemoryKind; body: string; source?: string }): Promise<import('./studio-contract').MemoryView>
  /** `projectId` is the project the request is made for; a memory of another project is refused. */
  studioUpdateMemory(id: string, patch: { projectId: string; body?: string; enabled?: boolean; kind?: import('./project-memory').MemoryKind }): Promise<import('./studio-contract').MemoryUpdateView>
  studioDeleteMemory(id: string, projectId: string): Promise<void>
  studioClearMemories(projectId: string): Promise<{ removed: number }>
  /** Turns text the user selected into disabled candidates; nothing becomes an active memory here. */
  studioSuggestMemories(input: { projectId: string; texts: string[]; source: string }): Promise<{ added: import('./studio-contract').MemoryView[]; skippedTooLong: number; duplicates: number }>
  studioTemplateBody(id: string): Promise<string | null>
  studioSaveTemplateBody(id: string, body: string): Promise<string>
  studioResetTemplateBody(id: string): Promise<void>
  studioTemplateVariables(id: string): Promise<Record<string, string>>
  studioSaveTemplateVariables(id: string, values: Record<string, string>): Promise<Record<string, string>>
  studioCheckpointPolicy(projectId: string): Promise<import('./studio-contract').RetentionPolicyView>
  studioSetCheckpointSource(projectId: string, keep: boolean): Promise<import('./studio-contract').RetentionPolicyView>
  studioCaptureCheckpoint(input: { projectId: string; cwd: string; threadId?: string | null }): Promise<import('./studio-contract').CheckpointCaptureOutcome>
  studioListCheckpoints(projectId: string): Promise<import('./studio-contract').CheckpointListView[]>
  studioCheckpointDetail(id: string, projectId: string): Promise<import('./studio-contract').CheckpointDetailView>
  studioCheckpointEntryPreview(id: string, projectId: string, path: string): Promise<import('./studio-contract').RestoreTextPreview>
  studioPruneCheckpoints(projectId: string, keep?: number): Promise<{ removed: number; kept: number }>
  studioClearCheckpoints(projectId: string, scope: 'turn' | 'manual' | 'all'): Promise<{ removed: number }>
  studioMarkCheckpointReview(id: string, projectId: string, review: 'unreviewed' | 'reviewing' | 'reviewed'): Promise<void>
  studioPreviewRestore(input: { projectId: string; id: string; selected: string[]; confirmDeletes?: string[]; unsavedPaths?: string[] }): Promise<import('./studio-contract').RestorePreview>
  /** The token of the preview the user confirmed; the main process refuses when anything it covers changed. */
  studioRestoreCheckpoint(input: { projectId: string; id: string; selected: string[]; token: string; confirmDeletes: string[]; unsavedPaths?: string[] }): Promise<import('./studio-contract').RestoreOutcome>
  studioUndoCheckpoint(input: { projectId: string; id: string; opId?: string | null }): Promise<import('./studio-contract').RestoreOutcome>
  studioPendingOps(projectId: string): Promise<import('./studio-contract').PendingOpView[]>
  studioRecoverOp(input: { projectId: string; opId: string; action: 'rollback' | 'keep' }): Promise<import('./studio-contract').RestoreOutcome>
  studioComparisons(projectId: string): Promise<import('./compare-plan').CompareRecord[]>
  studioPreviewComparison(input: { projectId: string; cwd: string; task: string; engines: [string, string] }): Promise<import('./studio-contract').ComparePreviewView>
  studioStartComparison(input: { projectId: string; cwd: string; task: string; engines: [string, string]; baseline: string; previewToken?: string | null }): Promise<import('./compare-plan').CompareRecord>
  studioAttachComparison(comparisonId: string, engine: string, threadId: string): Promise<import('./compare-plan').CompareRecord>
  studioCompareLanes(comparisonId: string): Promise<import('./studio-contract').CompareLanesView>
  studioPlanAdoption(input: { projectId: string; comparisonId: string; engine: string; confirmDeletes?: string[]; unsavedPaths?: string[]; selectedPaths?: string[] }): Promise<import('./studio-contract').AdoptPreview>
  studioAdoptComparison(input: { projectId: string; comparisonId: string; engine: string; token: string; confirmDeletes: string[]; unsavedPaths?: string[]; selectedPaths?: string[] }): Promise<import('./studio-contract').AdoptOutcome>
  studioCleanupPreview(comparisonId: string): Promise<import('./studio-contract').CleanupPreview>
  studioCleanupComparison(comparisonId: string, token: string): Promise<import('./studio-contract').CleanupOutcome>
  /** Removes the project's stored checkpoints, memories, results and comparisons; existing worktrees are refused, never deleted. */
  studioClearProjectData(projectId: string): Promise<{ removed: { checkpoints: number; memories: number; results: number; comparisons: number }; refused: string[] }>
}
