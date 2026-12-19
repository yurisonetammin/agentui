import { contextBridge, ipcRenderer } from 'electron'
import type {
  AgentUiApi,
  BrowserWinTabInfo,
  CreateThreadInput,
  ExtensionUiRequest,
  ExtensionUiResponse,
  ForkThreadInput,
  HarnessId,
  McpAddInput,
  SendPromptInput,
  SharePayloadKind,
  ShareToComposerEvent,
  ThinkingLevel,
  ThreadEntry,
  ThreadEventEnvelope,
  ThreadStatusUpdate,
  UsageFilters,
} from '@shared/types'
import type { ExtensionEngine } from '@shared/extensions'
import type { StudioFailure, StudioReply } from '@shared/studio-contract'

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: AgentUiApi = {
  getState: () => ipcRenderer.invoke('app:getState'),
  getDiagnostics: (refresh) => ipcRenderer.invoke('app:getDiagnostics', refresh),
  discoverHarnesses: (refresh?: boolean) => ipcRenderer.invoke('harnesses:discover', refresh),
  testHarnessPath: (harness, path) => ipcRenderer.invoke('harnesses:testPath', harness, path),
  setCustomBinaryPath: (harness: HarnessId, binaryPath: string | null) =>
    ipcRenderer.invoke('harnesses:setCustomPath', harness, binaryPath),
  setActiveHarness: (harness: HarnessId) => ipcRenderer.invoke('harnesses:setActive', harness),
  setHarnessDefaults: (harness, defaults) => ipcRenderer.invoke('settings:setHarnessDefaults', harness, defaults),
  setAppearance: (patch) => ipcRenderer.invoke('settings:setAppearance', patch),
  getCustomWallpaper: () => ipcRenderer.invoke('appearance:getWallpaper'),
  pickCustomWallpaper: () => ipcRenderer.invoke('appearance:pickWallpaper'),
  setCustomWallpaperData: (input) => ipcRenderer.invoke('appearance:setWallpaperData', input),
  clearCustomWallpaper: () => ipcRenderer.invoke('appearance:clearWallpaper'),
  setConversationSettings: (patch) => ipcRenderer.invoke('settings:setConversation', patch),
  setDefaultProjectTrust: (preset) => ipcRenderer.invoke('settings:setDefaultProjectTrust', preset),
  getModelCatalog: (harness: HarnessId, refresh?: boolean) => ipcRenderer.invoke('models:catalog', harness, refresh),
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),
  pickExecutable: () => ipcRenderer.invoke('dialog:pickExecutable'),
  addProject: (dirPath: string) => ipcRenderer.invoke('projects:add', dirPath),
  removeProject: (projectId: string) => ipcRenderer.invoke('projects:remove', projectId),
  setActiveProject: (projectId: string | null) => ipcRenderer.invoke('projects:setActive', projectId),
  setProjectTrust: (projectId, preset) => ipcRenderer.invoke('projects:setTrust', projectId, preset),
  setProjectRules: (projectId, rules) => ipcRenderer.invoke('projects:setRules', projectId, rules),
  addThreadSessionRule: (threadId, rule) => ipcRenderer.invoke('threads:addSessionRule', threadId, rule),
  getThreadSessionRules: (threadId) => ipcRenderer.invoke('threads:getSessionRules', threadId),
  clearThreadSessionRules: (threadId) => ipcRenderer.invoke('threads:clearSessionRules', threadId),
  createThread: (input: CreateThreadInput) => ipcRenderer.invoke('threads:create', input),
  deleteThread: (threadId: string) => ipcRenderer.invoke('threads:delete', threadId),
  setActiveThread: (threadId: string | null) => ipcRenderer.invoke('threads:setActive', threadId),
  updateThreadMeta: (threadId: string, patch: Partial<Pick<ThreadEntry, 'title' | 'harness' | 'modelProvider' | 'modelId' | 'thinkingLevel' | 'tags' | 'pinned' | 'archived'>>) =>
    ipcRenderer.invoke('threads:updateMeta', threadId, patch),
  getThreadTimeline: (threadId: string) => ipcRenderer.invoke('threads:getTimeline', threadId),
  getThreadTurnDiff: (threadId: string, summaryId: string) => ipcRenderer.invoke('threads:getTurnDiff', threadId, summaryId),
  sendPrompt: (input: SendPromptInput) => ipcRenderer.invoke('threads:sendPrompt', input),
  terminateTask: (threadId: string) => ipcRenderer.invoke('threads:terminateTask', threadId),
  abortThread: (threadId: string) => ipcRenderer.invoke('threads:abort', threadId),
  reconnectThread: (threadId: string) => ipcRenderer.invoke('threads:reconnect', threadId),
  retryLastPrompt: (threadId: string) => ipcRenderer.invoke('threads:retryLastPrompt', threadId),
  setThreadModel: (threadId: string, provider: string, modelId: string) =>
    ipcRenderer.invoke('threads:setModel', threadId, provider, modelId),
  setThreadThinking: (threadId: string, level: ThinkingLevel) => ipcRenderer.invoke('threads:setThinking', threadId, level),
  compactThread: (threadId: string) => ipcRenderer.invoke('threads:compact', threadId),
  respondExtensionUi: (threadId: string, response: ExtensionUiResponse) =>
    ipcRenderer.invoke('threads:respondUi', threadId, response),
  listWorkspaceFiles: (cwd: string, query?: string) => ipcRenderer.invoke('workspace:listFiles', cwd, query),
  listWorkspaceDir: (cwd: string, relPath?: string) => ipcRenderer.invoke('workspace:listDir', cwd, relPath),
  setUnsavedEdits: (files: import('@shared/unsaved-edits').UnsavedFileRef[]) => ipcRenderer.invoke('app:setUnsavedEdits', files),
  cancelQuit: () => ipcRenderer.invoke('app:cancelQuit'),
  quitDiscardingEdits: () => ipcRenderer.invoke('app:quitDiscardingEdits'),
  onConfirmQuit: (cb: (files: import('@shared/unsaved-edits').UnsavedFileRef[]) => void) => subscribe('agentui:confirmQuit', cb),
  onAppearance: (cb: (appearance: import('@shared/settings').AppearanceSettings) => void) => subscribe('agentui:appearance', cb),
  readWorkspaceFile: (cwd: string, relPath: string) => ipcRenderer.invoke('workspace:readFile', cwd, relPath),
  writeWorkspaceFile: (cwd: string, relPath: string, content: string, expectedRevision: string) =>
    ipcRenderer.invoke('workspace:writeFile', cwd, relPath, content, expectedRevision),
  listExternalEditors: () => ipcRenderer.invoke('workspace:listEditors'),
  openInExternalEditor: (cwd: string, relPath: string, line?: number, editor?: 'vscode' | 'cursor' | 'explorer') =>
    ipcRenderer.invoke('workspace:openExternal', cwd, relPath, line, editor),
  terminalStart: (cwd: string, command: string) => ipcRenderer.invoke('terminal:start', cwd, command),
  terminalStop: (runId: string) => ipcRenderer.invoke('terminal:stop', runId),
  onTerminalOutput: (cb) => subscribe('agentui:terminalOutput', cb),
  onTerminalExit: (cb) => subscribe('agentui:terminalExit', cb),

  herdrStatus: (refresh?: boolean) => ipcRenderer.invoke('herdr:status', refresh),
  herdrTestPath: (path: string) => ipcRenderer.invoke('herdr:testPath', path),
  herdrStartServer: () => ipcRenderer.invoke('herdr:startServer'),
  herdrSnapshot: (connectionId?: number) => ipcRenderer.invoke('herdr:snapshot', connectionId),
  herdrReadPane: (paneId: string, source?: 'visible' | 'recent' | 'recent-unwrapped') => ipcRenderer.invoke('herdr:readPane', paneId, source),
  herdrCreateWorkspace: (cwd: string, label: string) => ipcRenderer.invoke('herdr:createWorkspace', cwd, label),
  herdrSetAssociation: (projectId: string, association: import("@shared/herdr").HerdrAssociation | null) =>
    ipcRenderer.invoke('herdr:setAssociation', projectId, association),
  herdrUpdateSettings: (patch: { customPath?: string | null; session?: import("@shared/herdr").HerdrSessionMode }) =>
    ipcRenderer.invoke('herdr:updateSettings', patch),
  herdrFocusTab: (tabId: string) => ipcRenderer.invoke('herdr:focusTab', tabId),
  herdrLaunchAgent: (kind: import('@shared/herdr').HerdrLaunchKind, cwd: string, workspaceLabel: string, projectId?: string | null) =>
    ipcRenderer.invoke('herdr:launchAgent', kind, cwd, workspaceLabel, projectId ?? null),
  herdrAttachStream: (paneId: string, options: import('@shared/herdr').HerdrAttachOptions) =>
    ipcRenderer.invoke('herdr:attachStream', paneId, options),
  herdrStreamInput: (streamId: string, text: string) => ipcRenderer.invoke('herdr:streamInput', streamId, text),
  herdrStreamResize: (streamId: string, cols: number, rows: number) => ipcRenderer.invoke('herdr:streamResize', streamId, cols, rows),
  herdrReleaseStream: (streamId: string) => ipcRenderer.invoke('herdr:releaseStream', streamId),
  onHerdrFrame: (cb) => subscribe('agentui:herdrFrame', cb),
  onHerdrStreamClosed: (cb) => subscribe('agentui:herdrStreamClosed', cb),
  onHerdrConnectionChanged: (cb) => subscribe('agentui:herdrConnectionChanged', cb),
  browserStatus: (refresh?: boolean) => ipcRenderer.invoke('browser:status', refresh),
  browserSpaces: () => ipcRenderer.invoke('browser:spaces'),
  browserTabs: () => ipcRenderer.invoke('browser:tabs'),
  browserOpen: (url: string) => ipcRenderer.invoke('browser:open', url),
  browserActivateTab: (label: string) => ipcRenderer.invoke('browser:activateTab', label),
  browserScreenshot: () => ipcRenderer.invoke('browser:screenshot'),
  getThreadCommands: (threadId: string) => ipcRenderer.invoke('threads:getCommands', threadId),
  getThreadForkTree: (threadId: string) => ipcRenderer.invoke('threads:getForkTree', threadId),
  forkThread: (input: ForkThreadInput) => ipcRenderer.invoke('threads:fork', input),
  listCliSessions: (harness?: HarnessId) => ipcRenderer.invoke('sessions:listCli', harness),
  searchSessions: (query: string, options?: import('@shared/session-search').SessionSearchOptions) =>
    ipcRenderer.invoke('sessions:search', query, options),
  gitGetStatus: (cwd: string) => ipcRenderer.invoke('git:status', cwd),
  gitGetDiff: (cwd: string, filePath?: string, staged?: boolean) => ipcRenderer.invoke('git:diff', cwd, filePath, staged),
  gitStageFile: (cwd: string, filePath: string) => ipcRenderer.invoke('git:stage', cwd, filePath),
  gitUnstageFile: (cwd: string, filePath: string) => ipcRenderer.invoke('git:unstage', cwd, filePath),
  gitDiscardFile: (cwd: string, filePath: string, untracked?: boolean) =>
    ipcRenderer.invoke('git:discard', cwd, filePath, untracked),
  gitCommit: (cwd: string, message: string) => ipcRenderer.invoke('git:commit', cwd, message),
  gitGenerateCommitMessage: (cwd: string, harness?: HarnessId) =>
    ipcRenderer.invoke('git:generateCommitMessage', cwd, harness),
  gitPush: (cwd: string) => ipcRenderer.invoke('git:push', cwd),
  gitGetLinkedPr: (cwd: string, refresh?: boolean) => ipcRenderer.invoke('git:getLinkedPr', cwd, refresh),
  gitCreatePr: (input: import('@shared/git-pr').GitPrCreateInput) => ipcRenderer.invoke('git:createPr', input),
  gitCreateWorktree: (repoPath: string, branchName: string, baseRef?: string) =>
    ipcRenderer.invoke('git:createWorktree', repoPath, branchName, baseRef),
  gitRemoveWorktree: (repoPath: string, worktreePath: string, force?: boolean) =>
    ipcRenderer.invoke('git:removeWorktree', repoPath, worktreePath, force),
  onThreadEvent: (cb: (envelope: ThreadEventEnvelope) => void) => subscribe('agentui:threadEvent', cb),
  onThreadStatus: (cb: (update: ThreadStatusUpdate) => void) => subscribe('agentui:threadStatus', cb),
  onExtensionUiRequest: (cb: (req: ExtensionUiRequest) => void) => subscribe('agentui:extensionUiRequest', cb),
  onFocusThread: (cb: (threadId: string) => void) => subscribe('agentui:focusThread', cb),
  onQuickChat: (cb: () => void) => subscribe('agentui:quickChat', cb),

  // ── 设置：MCP / 插件 / 技能 / 使用情况 ──
  getEngineMcp: (engine: ExtensionEngine, projectPath?: string | null) =>
    ipcRenderer.invoke('ext:getMcp', engine, projectPath ?? null),
  mcpAddServer: (input: McpAddInput, projectPath?: string | null) =>
    ipcRenderer.invoke('ext:mcpAdd', input, projectPath ?? null),
  mcpRemoveServer: (engine: ExtensionEngine, scope: 'user' | 'project', name: string, projectPath?: string | null) =>
    ipcRenderer.invoke('ext:mcpRemove', engine, scope, name, projectPath ?? null),
  mcpCheckLive: (engine: ExtensionEngine, projectPath?: string | null) =>
    ipcRenderer.invoke('ext:mcpCheckLive', engine, projectPath ?? null),
  getEnginePackages: (engine: ExtensionEngine, projectPath?: string | null) =>
    ipcRenderer.invoke('ext:getPackages', engine, projectPath ?? null),
  packageInstall: (engine: ExtensionEngine, source: string, scope: 'user' | 'project', projectPath?: string | null) =>
    ipcRenderer.invoke('ext:packageInstall', engine, source, scope, projectPath ?? null),
  packageRemove: (engine: ExtensionEngine, name: string, scope: 'user' | 'project', projectPath?: string | null) =>
    ipcRenderer.invoke('ext:packageRemove', engine, name, scope, projectPath ?? null),
  packageUpdate: (engine: ExtensionEngine, name: string | null, scope: 'user' | 'project', projectPath?: string | null) =>
    ipcRenderer.invoke('ext:packageUpdate', engine, name ?? null, scope, projectPath ?? null),
  getEngineSkills: (engine: ExtensionEngine, projectPath?: string | null) =>
    ipcRenderer.invoke('ext:getSkills', engine, projectPath ?? null),
  readSkillFile: (filePath: string) => ipcRenderer.invoke('ext:readSkill', filePath),
  getUsageReport: (filters?: UsageFilters, refresh?: boolean) =>
    ipcRenderer.invoke('usage:getReport', filters ?? {}, refresh === true),

  // ── 独立浏览器窗口 ──
  browserWindowShow: () => ipcRenderer.invoke('browserWin:show'),
  browserWindowIsOpen: () => ipcRenderer.invoke('browserWin:isOpen'),
  browserWinCreateTab: (url?: string) => ipcRenderer.invoke('browserWin:createTab', url) as Promise<BrowserWinTabInfo[]>,
  browserWinCloseTab: (tabId: string) => ipcRenderer.invoke('browserWin:closeTab', tabId) as Promise<BrowserWinTabInfo[]>,
  browserWinActivateTab: (tabId: string) => ipcRenderer.invoke('browserWin:activateTab', tabId) as Promise<BrowserWinTabInfo[]>,
  browserWinNavigate: (url: string) => ipcRenderer.invoke('browserWin:navigate', url) as Promise<BrowserWinTabInfo[]>,
  browserWinGoBack: () => ipcRenderer.invoke('browserWin:back') as Promise<BrowserWinTabInfo[]>,
  browserWinGoForward: () => ipcRenderer.invoke('browserWin:forward') as Promise<BrowserWinTabInfo[]>,
  browserWinReload: () => ipcRenderer.invoke('browserWin:reload') as Promise<BrowserWinTabInfo[]>,
  browserWinStop: () => ipcRenderer.invoke('browserWin:stop') as Promise<BrowserWinTabInfo[]>,
  browserWinSetInsets: (top: number) => ipcRenderer.invoke('browserWin:setInsets', top),
  browserWinShare: (target: { threadId: string; kind: SharePayloadKind }) => ipcRenderer.invoke('browserWin:share', target),
  browserWinStartPick: () => ipcRenderer.invoke('browserWin:startPick'),
  browserWinCancelPick: () => ipcRenderer.invoke('browserWin:cancelPick'),
  browserWinShareAnnotation: (input: import('@shared/browser-annotation').BrowserAnnotationShareInput) =>
    ipcRenderer.invoke('browserWin:shareAnnotation', input),
  onBrowserWinTabs: (cb: (tabs: BrowserWinTabInfo[]) => void) => subscribe('agentui:browserWinTabs', cb),
  onShareToComposer: (cb: (event: ShareToComposerEvent) => void) => subscribe('agentui:shareToComposer', cb),

  // ── 定时任务与 Prime 心跳 ──
  schedulesList: () => ipcRenderer.invoke('schedules:list'),
  schedulesUpsert: (input: import('@shared/scheduler').UpsertScheduledTaskInput) =>
    ipcRenderer.invoke('schedules:upsert', input),
  schedulesToggle: (taskId: string, enabled: boolean) => ipcRenderer.invoke('schedules:toggle', taskId, enabled),
  schedulesDelete: (taskId: string) => ipcRenderer.invoke('schedules:delete', taskId),
  schedulesRunNow: (taskId: string) => ipcRenderer.invoke('schedules:runNow', taskId),
  schedulesPrimeHeartbeat: () => ipcRenderer.invoke('schedules:primeHeartbeat'),
  onScheduleUpdated: (cb: (snapshot: import('@shared/scheduler').ScheduleSnapshot) => void) =>
    subscribe('agentui:scheduleUpdated', cb),
  studioVerification: (projectId: string) => studioCall('studio:verification', projectId),
  studioSaveVerification: (projectId: string, steps: Parameters<AgentUiApi['studioSaveVerification']>[1], enabled: boolean, approve: boolean, cwd: string) =>
    studioCall('studio:saveVerification', projectId, steps, enabled, approve, cwd),
  studioRunVerification: (input) => studioCall('studio:runVerification', input),
  studioRunSavedSteps: (input) => studioCall('studio:runSavedSteps', input),
  studioCancelVerification: (runId: string) => studioCall('studio:cancelVerification', runId),
  onStudioVerificationEvent: (cb) => subscribe('agentui:studioVerification', cb),
  studioMemories: (projectId: string) => studioCall('studio:memories', projectId),
  studioAddMemory: (input) => studioCall('studio:addMemory', input),
  studioUpdateMemory: (id: string, patch) => studioCall('studio:updateMemory', id, patch),
  studioDeleteMemory: (id: string, projectId: string) => studioCall('studio:deleteMemory', id, projectId),
  studioClearMemories: (projectId: string) => studioCall('studio:clearMemories', projectId),
  studioSuggestMemories: (input) => studioCall('studio:suggestMemories', input),
  studioTemplateBody: (id: string) => studioCall('studio:templateBody', id),
  studioSaveTemplateBody: (id: string, body: string) => studioCall('studio:saveTemplateBody', id, body),
  studioResetTemplateBody: (id: string) => studioCall('studio:resetTemplateBody', id),
  studioTemplateVariables: (id: string) => studioCall('studio:templateVariables', id),
  studioSaveTemplateVariables: (id: string, values: Record<string, string>) => studioCall('studio:saveTemplateVariables', id, values),
  studioCheckpointPolicy: (projectId: string) => studioCall('studio:checkpointPolicy', projectId),
  studioSetCheckpointSource: (projectId: string, keep: boolean) => studioCall('studio:setCheckpointSource', projectId, keep),
  studioCaptureCheckpoint: (input) => studioCall('studio:captureCheckpoint', input),
  studioListCheckpoints: (projectId: string) => studioCall('studio:listCheckpoints', projectId),
  studioCheckpointDetail: (id: string, projectId: string) => studioCall('studio:checkpointDetail', id, projectId),
  studioCheckpointEntryPreview: (id: string, projectId: string, path: string) => studioCall('studio:checkpointEntryPreview', id, projectId, path),
  studioPruneCheckpoints: (projectId: string, keep?: number) => studioCall('studio:pruneCheckpoints', projectId, keep),
  studioClearCheckpoints: (projectId: string, scope: 'turn' | 'manual' | 'all') => studioCall('studio:clearCheckpoints', projectId, scope),
  studioMarkCheckpointReview: (id: string, projectId: string, review) => studioCall('studio:markCheckpointReview', id, projectId, review),
  studioPreviewRestore: (input) => studioCall('studio:previewRestore', input),
  studioRestoreCheckpoint: (input) => studioCall('studio:restoreCheckpoint', input),
  studioUndoCheckpoint: (input) => studioCall('studio:undoCheckpoint', input),
  studioPendingOps: (projectId: string) => studioCall('studio:pendingOps', projectId),
  studioRecoverOp: (input) => studioCall('studio:recoverOp', input),
  studioComparisons: (projectId: string) => studioCall('studio:comparisons', projectId),
  studioPreviewComparison: (input) => studioCall('studio:previewComparison', input),
  studioStartComparison: (input) => studioCall('studio:startComparison', input),
  studioAttachComparison: (comparisonId: string, engine: string, threadId: string) => studioCall('studio:attachComparison', comparisonId, engine, threadId),
  studioCompareLanes: (comparisonId: string) => studioCall('studio:compareLanes', comparisonId),
  studioPlanAdoption: (input) => studioCall('studio:planAdoption', input),
  studioAdoptComparison: (input) => studioCall('studio:adoptComparison', input),
  studioCleanupPreview: (comparisonId: string) => studioCall('studio:cleanupPreview', comparisonId),
  studioCleanupComparison: (comparisonId: string, token: string) => studioCall('studio:cleanupComparison', comparisonId, token),
  studioClearProjectData: (projectId: string) => studioCall('studio:clearProjectData', projectId),
}

/**
 * Every Studio call arrives as `{ ok, value | failure }`. A failure is re-thrown here as an Error that
 * carries the StudioFailure, so the page sees typed values on success and a real exception otherwise.
 */
async function studioCall<T>(channel: string, ...args: unknown[]): Promise<T> {
  const reply = (await ipcRenderer.invoke(channel, ...args)) as StudioReply<T> | undefined
  if (!reply || typeof reply !== 'object' || !('ok' in reply)) {
    throw studioError({ code: 'failed', message: '主进程没有返回有效结果' })
  }
  if (reply.ok) return reply.value
  throw studioError(reply.failure ?? { code: 'failed', message: '操作失败' })
}

function studioError(failure: StudioFailure): Error & { failure: StudioFailure } {
  return Object.assign(new Error(failure.message || '操作失败'), { failure })
}

contextBridge.exposeInMainWorld('agentui', api)
