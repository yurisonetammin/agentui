import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { release } from 'node:os'
import { basename, resolve } from 'node:path'
import { isPathInside } from './process-utils'
import { app, dialog, ipcMain, nativeTheme, shell, type BrowserWindow } from 'electron'
import type { AppDiagnostics } from '@shared/diagnostics'
import {
  cleanGeneratedCommitMessage,
  synthesizeHeuristicCommitMessage,
  type GitCommitSuggestion,
  type GitPrCreateInput,
} from '@shared/git-pr'
import { normalizeCustomThemeList } from '@shared/custom-theme'
import { fallbackAfterProjectRemove, fallbackAfterThreadDelete, selectPrimaryThread } from '@shared/project-navigation'
import { normalizeThreadTags } from '@shared/session-meta'
import { normalizeAppearance, normalizeConversation, normalizeHarnessDefaults, type AppearanceSettings, type ConversationSettings, type HarnessDefaults } from '@shared/settings'
import {
  HARNESS_IDS,
  type CreateThreadInput,
  type ExtensionUiResponse,
  type ForkThreadInput,
  type HarnessId,
  type ProjectEntry,
  type SendPromptInput,
  type ThinkingLevel,
  type ThreadEntry,
} from '@shared/types'
import { isTrustPreset, normalizePermissionRules, type ToolPermissionRule } from '@shared/tool-policy'
import { isExtensionEngine, type ExtensionEngine, type McpAddInput, type UsageFilters } from '@shared/extensions'
import { HERDR_AGENT_KINDS, type HerdrAssociation, type HerdrAttachOptions, type HerdrLaunchKind, type HerdrSessionMode } from '@shared/herdr'
import { isStudioFailure, studioFailure, type StudioReply } from '@shared/studio-contract'
import type { UpsertScheduledTaskInput } from '@shared/scheduler'
import type { HarnessDiscoveryService } from './discovery'
import type { BrowserCompanionService } from './browser-companion'
import type { BrowserWindowService } from './browser-window-service'
import { detectExternalEditors, openInExternalEditor } from './external-editor'
import type { EngineMcpService } from './extensions/mcp-service'
import type { EnginePackageService } from './extensions/package-service'
import type { EngineSkillService } from './extensions/skill-service'
import type { GitService } from './git/git-service'
import type { HerdrService } from './herdr-service'
import type { ModelCatalogService } from './model-catalog'
import type { RuntimeManager } from './rpc/manager'
import type { ScheduleService } from './schedule-service'
import { scanCliSessions } from './sessions/catalog'
import type { SessionSearchService } from './sessions/search-index'
import type { StateStore } from './store'
import type { TerminalService } from './terminal-service'
import type { UsageService } from './usage-service'
import type { WallpaperService } from './wallpaper-service'
import type { WorkspaceBrowserService } from './workspace-browser'
import type { WorkspaceFileService } from './workspace-files'

import { mergeUnsavedFiles, shouldBlockQuit, type UnsavedFileRef } from '@shared/unsaved-edits'

let unsavedFiles: UnsavedFileRef[] = []
let quitDespiteEdits = false

export function shouldPromptForUnsavedEdits(): boolean {
  return shouldBlockQuit(unsavedFiles, quitDespiteEdits)
}

export function listUnsavedEdits(): UnsavedFileRef[] {
  return unsavedFiles
}

export function registerIpcHandlers(deps: {
  getWindow: () => BrowserWindow | null
  store: StateStore
  discovery: HarnessDiscoveryService
  models: ModelCatalogService
  git: GitService
  workspaceFiles: WorkspaceFileService
  workspaceBrowser: WorkspaceBrowserService
  browserCompanion: BrowserCompanionService
  browserWindow: BrowserWindowService
  engineMcp: EngineMcpService
  enginePackages: EnginePackageService
  engineSkills: EngineSkillService
  usage: UsageService
  terminal: TerminalService
  herdr: HerdrService
  runtimeManager: RuntimeManager
  sessionSearch: SessionSearchService
  scheduleService: ScheduleService
  wallpaper: WallpaperService
  studio: import('./studio-service').StudioService
  onAppearanceChanged?: (appearance: AppearanceSettings) => void
}): void {
  const {
    getWindow, store, discovery, models, git, workspaceFiles, workspaceBrowser,
    browserCompanion, browserWindow, engineMcp, enginePackages, engineSkills, usage, terminal, herdr, runtimeManager,
    sessionSearch, scheduleService, wallpaper, studio, onAppearanceChanged,
  } = deps
  const pendingPathUpdates = new Map<HarnessId, symbol>()

  ipcMain.handle('app:getState', () => store.snapshot())

  ipcMain.handle('app:getDiagnostics', async (_e, refresh?: boolean): Promise<AppDiagnostics> => {
    const [harnesses, browserStatus] = await Promise.all([
      refresh === true ? discovery.refresh(store.snapshot().customBinaryPaths) : discovery.snapshot(),
      browserCompanion.getStatus(refresh === true).catch(() => null),
    ])
    const browserMcpCount = browserStatus?.mcpServers.filter((server) => server.browserLike).length ?? 0
    return {
      version: app.getVersion(),
      electron: process.versions.electron,
      platform: process.platform,
      arch: process.arch,
      osRelease: release(),
      harnesses,
      startupIssues: runtimeManager.getStartupIssues(),
      browser: browserStatus ? {
        available: browserStatus.ego.available,
        version: browserStatus.ego.version,
        browserMcpCount,
        otherMcpCount: browserStatus.mcpServers.length - browserMcpCount,
      } : null,
      checkedAt: Date.now(),
    }
  })

  ipcMain.handle('harnesses:discover', async (_e, refresh?: boolean) => {
    if (refresh === false) return discovery.snapshot()
    return discovery.refresh(store.snapshot().customBinaryPaths)
  })

  ipcMain.handle('harnesses:testPath', (_e, harness: HarnessId, binaryPath: string) => {
    if (!HARNESS_IDS.includes(harness) || typeof binaryPath !== 'string') throw new Error('无效的引擎或路径')
    return discovery.probe(harness, binaryPath.trim())
  })

  ipcMain.handle('harnesses:setCustomPath', async (_e, harness: HarnessId, binaryPath: string | null) => {
    if (!HARNESS_IDS.includes(harness) || (binaryPath !== null && typeof binaryPath !== 'string')) {
      throw new Error('无效的引擎或路径')
    }
    const path = binaryPath?.trim() || undefined
    const update = Symbol()
    pendingPathUpdates.set(harness, update)
    try {
      const status = await discovery.probe(harness, path)
      if (path && !status.ready) throw new Error(status.error ?? '路径检测失败')
      if (pendingPathUpdates.get(harness) !== update) throw new Error('已有更新的路径操作')
      store.mutate((draft) => {
        if (path) draft.customBinaryPaths[harness] = path
        else delete draft.customBinaryPaths[harness]
      })
      return discovery.applyProbe(status)
    } finally {
      if (pendingPathUpdates.get(harness) === update) pendingPathUpdates.delete(harness)
    }
  })

  ipcMain.handle('settings:setAppearance', (_e, patch: Partial<AppearanceSettings>) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('无效的外观设置')
    const strictThemes = patch.customThemes === undefined ? null : normalizeCustomThemeList(patch.customThemes)
    if (patch.customThemes !== undefined && !strictThemes) throw new Error('无效的外观设置')
    const appearance = normalizeAppearance({ ...store.snapshot().appearance, ...patch })
    const coerced = Object.entries(patch).some(([key, value]) => {
      if (key === 'customThemes') return false
      return appearance[key as keyof AppearanceSettings] !== value
    })
    if (coerced) throw new Error('无效的外观设置')
    if (strictThemes && JSON.stringify(strictThemes) !== JSON.stringify(appearance.customThemes)) {
      throw new Error('无效的外观设置')
    }
    store.mutate((draft) => { draft.appearance = appearance })
    nativeTheme.themeSource = appearance.theme
    onAppearanceChanged?.(appearance)
    return appearance
  })

  ipcMain.handle('appearance:getWallpaper', () => wallpaper.get())

  ipcMain.handle('appearance:pickWallpaper', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: '选择自定义壁纸图片',
      properties: ['openFile'],
      filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'] }],
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return null
    return wallpaper.importFile(result.filePaths[0])
  })

  ipcMain.handle('appearance:setWallpaperData', (_e, input: import('@shared/types').SetCustomWallpaperInput) => {
    return wallpaper.saveData(input)
  })

  ipcMain.handle('appearance:clearWallpaper', () => {
    wallpaper.clear()
  })

  ipcMain.handle('settings:setConversation', (_e, patch: Partial<ConversationSettings>) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('无效的会话设置')
    const conversation = normalizeConversation({ ...store.snapshot().conversation, ...patch })
    if (Object.entries(patch).some(([key, value]) => conversation[key as keyof ConversationSettings] !== value)) {
      throw new Error('无效的会话设置')
    }
    store.mutate((draft) => { draft.conversation = conversation })
    return conversation
  })

  ipcMain.handle('settings:setDefaultProjectTrust', (_e, preset: unknown) => {
    if (!isTrustPreset(preset)) throw new Error('无效的新项目权限预设')
    return store.mutate((draft) => { draft.defaultProjectTrust = preset }).defaultProjectTrust
  })

  ipcMain.handle('settings:setHarnessDefaults', (_e, harness: HarnessId, input: HarnessDefaults) => {
    if (!HARNESS_IDS.includes(harness) || !input || typeof input !== 'object') throw new Error('无效的引擎设置')
    const defaults = normalizeHarnessDefaults(input)
    if ((input.model !== null && !defaults.model) || input.thinkingLevel !== defaults.thinkingLevel) {
      throw new Error('无效的默认模型或 Thinking 档位')
    }
    store.mutate((draft) => {
      if (defaults.model || defaults.thinkingLevel) draft.harnessDefaults[harness] = defaults
      else delete draft.harnessDefaults[harness]
    })
    return defaults
  })

  ipcMain.handle('harnesses:setActive', (_e, harness: HarnessId) => {
    store.mutate((draft) => {
      draft.activeHarness = harness
    })
  })

  ipcMain.handle('models:catalog', (_e, harness: HarnessId, refresh?: boolean) => {
    return models.getCatalog(harness, refresh === true)
  })

  ipcMain.handle('dialog:pickDirectory', async () => {
    const win = getWindow()
    const res = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0]
  })

  ipcMain.handle('dialog:pickExecutable', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = { title: '选择 CLI 可执行文件', properties: ['openFile'] }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : result.filePaths[0] ?? null
  })

  ipcMain.handle('projects:add', (_e, dirPath: string) => {
    const abs = resolve(dirPath.trim())
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
      throw new Error(`目录不存在: ${abs}`)
    }
    const state = store.snapshot()
    const existing = state.projects.find((p) => p.path.toLowerCase() === abs.toLowerCase())
    if (existing) {
      store.mutate((draft) => {
        draft.activeProjectId = existing.id
      })
      return existing
    }
    const project = {
      id: randomUUID(),
      name: basename(abs) || abs,
      path: abs,
      addedAt: Date.now(),
      defaultHarness: state.activeHarness,
      trustPreset: state.defaultProjectTrust,
    }
    store.mutate((draft) => {
      draft.projects.push(project)
      draft.activeProjectId = project.id
    })
    return project
  })

  ipcMain.handle('projects:remove', async (_e, projectId: string) => {
    const threads = store.snapshot().threads.filter((t) => t.projectId === projectId)
    await Promise.all(threads.map((t) => runtimeManager.removeThread(t.id)))
    store.mutate((draft) => {
      const next = fallbackAfterProjectRemove(draft.projects, draft.threads, projectId, draft.activeProjectId, draft.activeThreadId)
      draft.projects = draft.projects.filter((p) => p.id !== projectId)
      draft.threads = draft.threads.filter((t) => t.projectId !== projectId)
      draft.activeProjectId = next.activeProjectId
      draft.activeThreadId = next.activeThreadId
    })
  })

  ipcMain.handle('projects:setActive', (_e, projectId: string | null) => {
    let activeProjectId: string | null = null
    let activeThreadId: string | null = null
    store.mutate((draft) => {
      if (projectId !== null && !draft.projects.some((project) => project.id === projectId)) {
        activeProjectId = draft.activeProjectId
        activeThreadId = draft.activeThreadId
        return
      }
      draft.activeProjectId = projectId
      const thread = draft.threads.find((item) => item.id === draft.activeThreadId)
      if (thread && thread.projectId !== projectId) draft.activeThreadId = null
      if (!thread) draft.activeThreadId = null
      activeProjectId = draft.activeProjectId
      activeThreadId = draft.activeThreadId
    })
    return { activeProjectId, activeThreadId }
  })

  ipcMain.handle('projects:setTrust', (_e, projectId: string, preset: string) => {
    if (!isTrustPreset(preset)) throw new Error(`无效的权限预设: ${preset}`)
    let updated: ProjectEntry | undefined
    store.mutate((draft) => {
      const target = draft.projects.find((p) => p.id === projectId)
      if (target) {
        target.trustPreset = preset
        updated = structuredClone(target)
      }
    })
    if (!updated) throw new Error('项目不存在')
    return updated
  })

  ipcMain.handle('projects:setRules', (_e, projectId: string, rules: ToolPermissionRule[]) => {
    const normalized = normalizePermissionRules(rules)
    let updated: ProjectEntry | undefined
    store.mutate((draft) => {
      const target = draft.projects.find((p) => p.id === projectId)
      if (target) {
        target.permissionRules = normalized
        updated = structuredClone(target)
      }
    })
    if (!updated) throw new Error('项目不存在')
    return updated
  })

  ipcMain.handle(
    'threads:addSessionRule',
    (_e, threadId: string, rule: Omit<ToolPermissionRule, 'id' | 'createdAt'>) => {
      return runtimeManager.addSessionRule(threadId, rule)
    },
  )

  ipcMain.handle('threads:getSessionRules', (_e, threadId: string) => {
    return runtimeManager.getSessionRules(threadId)
  })

  ipcMain.handle('threads:clearSessionRules', (_e, threadId: string) => {
    runtimeManager.clearSessionRules(threadId)
  })

  ipcMain.handle('threads:create', (_e, input: CreateThreadInput) => {
    const state = store.snapshot()
    const project = state.projects.find((p) => p.id === input.projectId)
    if (!project) throw new Error('所属项目不存在')
    const cwd = input.cwd ? resolve(input.cwd) : project.path
    if (!existsSync(cwd)) throw new Error(`工作目录不存在: ${cwd}`)
    const defaults = input.sessionPath ? undefined : state.harnessDefaults[input.harness]
    const hasModelOverride = input.modelId !== undefined || input.modelProvider !== undefined

    const now = Date.now()
    const thread: ThreadEntry = {
      id: randomUUID(),
      projectId: project.id,
      title: input.title?.trim() || '新对话',
      harness: input.harness,
      cwd,
      worktreeBranch: input.worktreeBranch ?? null,
      sessionPath: input.sessionPath ?? null,
      parentThreadId: input.parentThreadId ?? null,
      forkedFromEntryId: input.forkedFromEntryId ?? null,
      modelProvider: (hasModelOverride ? input.modelProvider : defaults?.model?.provider) ?? null,
      modelId: (hasModelOverride ? input.modelId : defaults?.model?.id) ?? null,
      thinkingLevel: input.thinkingLevel ?? defaults?.thinkingLevel ?? 'medium',
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      lastError: null,
    }
    store.mutate((draft) => {
      draft.threads.unshift(thread)
      if (input.background !== true) {
        draft.activeThreadId = thread.id
        draft.activeProjectId = project.id
        draft.activeHarness = thread.harness
      }
    })
    return thread
  })

  ipcMain.handle('threads:delete', async (_e, threadId: string) => {
    await runtimeManager.removeThread(threadId)
    let activeProjectId: string | null = null
    let activeThreadId: string | null = null
    store.mutate((draft) => {
      const next = fallbackAfterThreadDelete(draft.threads, threadId, draft.activeThreadId, draft.activeProjectId)
      draft.threads = draft.threads.filter((t) => t.id !== threadId)
      draft.activeThreadId = next.activeThreadId
      draft.activeProjectId = next.activeProjectId
      activeProjectId = next.activeProjectId
      activeThreadId = next.activeThreadId
    })
    return { activeProjectId, activeThreadId }
  })

  ipcMain.handle('threads:setActive', (_e, threadId: string | null) => {
    let activeProjectId: string | null = null
    let activeThreadId: string | null = null
    store.mutate((draft) => {
      if (threadId === null) {
        draft.activeThreadId = null
      } else {
        const next = selectPrimaryThread(draft.threads, threadId)
        if (!next) {
          activeProjectId = draft.activeProjectId
          activeThreadId = draft.activeThreadId
          return
        }
        draft.activeThreadId = next.activeThreadId
        draft.activeProjectId = next.activeProjectId
        const thread = draft.threads.find((item) => item.id === next.activeThreadId)
        if (thread) draft.activeHarness = thread.harness
      }
      activeProjectId = draft.activeProjectId
      activeThreadId = draft.activeThreadId
    })
    return { activeProjectId, activeThreadId }
  })

  ipcMain.handle('threads:updateMeta', (_e, threadId: string, patch: Partial<Pick<ThreadEntry, 'title' | 'harness' | 'modelProvider' | 'modelId' | 'thinkingLevel' | 'tags' | 'pinned' | 'archived'>>) => {
    let updated: ThreadEntry | undefined
    store.mutate((draft) => {
      const target = draft.threads.find((t) => t.id === threadId)
      if (!target) return
      if (typeof patch.title === 'string') target.title = patch.title
      if (patch.harness && patch.harness !== target.harness && !target.sessionPath && target.status === 'idle' && runtimeManager.getTimeline(threadId).length === 0) {
        target.harness = patch.harness
        const defaults = draft.harnessDefaults[patch.harness]
        target.modelProvider = defaults?.model?.provider ?? null
        target.modelId = defaults?.model?.id ?? null
        target.thinkingLevel = defaults?.thinkingLevel ?? 'medium'
        draft.activeHarness = patch.harness
      }
      if (patch.modelProvider !== undefined) target.modelProvider = patch.modelProvider
      if (patch.modelId !== undefined) target.modelId = patch.modelId
      if (patch.thinkingLevel !== undefined) target.thinkingLevel = patch.thinkingLevel
      if (patch.tags !== undefined) target.tags = normalizeThreadTags(patch.tags)
      if (typeof patch.pinned === 'boolean') target.pinned = patch.pinned
      if (patch.archived === true && !target.archived) {
        if (runtimeManager.pendingUiIds(threadId).length || ['waiting_ui', 'starting', 'streaming', 'compacting'].includes(target.status)) {
          throw new Error('请先处理待审批请求或停止运行中的会话，再归档')
        }
        const next = fallbackAfterThreadDelete(draft.threads, threadId, draft.activeThreadId, draft.activeProjectId)
        draft.activeThreadId = next.activeThreadId
      }
      if (typeof patch.archived === 'boolean') target.archived = patch.archived
      target.updatedAt = Date.now()
      updated = structuredClone(target)
    })
    if (!updated) throw new Error('会话不存在')
    return updated
  })

  ipcMain.handle('threads:getTimeline', (_e, threadId: string) => {
    return runtimeManager.getTimeline(threadId)
  })

  ipcMain.handle('threads:getTurnDiff', (_e, threadId: string, summaryId: string) => {
    return runtimeManager.getTurnDiff(threadId, summaryId)
  })

  ipcMain.handle('threads:sendPrompt', (_e, input: SendPromptInput) => {
    return runtimeManager.sendPrompt(input)
  })

  ipcMain.handle('threads:terminateTask', (_e, threadId: string) => runtimeManager.terminateTask(threadId))
  ipcMain.handle('threads:abort', (_e, threadId: string) => {
    return runtimeManager.abort(threadId)
  })

  ipcMain.handle('threads:reconnect', (_e, threadId: string) => {
    return runtimeManager.reconnect(threadId)
  })

  ipcMain.handle('threads:retryLastPrompt', (_e, threadId: string) => {
    return runtimeManager.retryLastPrompt(threadId)
  })

  ipcMain.handle('threads:setModel', (_e, threadId: string, provider: string, modelId: string) => {
    return runtimeManager.setModel(threadId, provider, modelId)
  })

  ipcMain.handle('threads:setThinking', (_e, threadId: string, level: ThinkingLevel) => {
    return runtimeManager.setThinkingLevel(threadId, level)
  })

  ipcMain.handle('threads:compact', (_e, threadId: string) => {
    return runtimeManager.compact(threadId)
  })

  ipcMain.handle('threads:respondUi', (_e, threadId: string, response: ExtensionUiResponse) => {
    return runtimeManager.respondExtensionUi(threadId, response)
  })

  ipcMain.handle('workspace:listFiles', (_e, cwd: string, query?: string) => {
    return workspaceFiles.listFiles(cwd, query ?? '')
  })

  ipcMain.handle('workspace:listDir', (_e, cwd: string, relPath?: string) => {
    return workspaceBrowser.listDir(cwd, relPath ?? '')
  })

  ipcMain.handle('app:setUnsavedEdits', (_e, files: unknown) => {
    unsavedFiles = Array.isArray(files) ? mergeUnsavedFiles(files as UnsavedFileRef[]) : []
    return unsavedFiles
  })

  ipcMain.handle('app:cancelQuit', () => {
    quitDespiteEdits = false
    return unsavedFiles
  })

  ipcMain.handle('app:quitDiscardingEdits', () => {
    quitDespiteEdits = true
    unsavedFiles = []
    app.quit()
  })

  ipcMain.handle('workspace:readFile', (_e, cwd: string, relPath: string) => {
    return workspaceBrowser.readFile(cwd, relPath)
  })

  ipcMain.handle('workspace:writeFile', (_e, cwd: string, relPath: string, content: string, expectedRevision?: string) => {
    if (typeof content !== 'string') {
      return { ok: false as const, code: 'not-editable' as const, message: '无效的文件内容' }
    }
    return workspaceBrowser.writeFile(cwd, relPath, content, typeof expectedRevision === 'string' ? expectedRevision : undefined)
  })

  ipcMain.handle('workspace:listEditors', () => detectExternalEditors())

  ipcMain.handle(
    'workspace:openExternal',
    (_e, cwd: string, relPath: string, line?: number, editor?: 'vscode' | 'cursor' | 'explorer') => {
      return openInExternalEditor(cwd, relPath, line, editor)
    },
  )

  ipcMain.handle('terminal:start', (_e, cwd: string, command: string) => {
    return terminal.start(cwd, command)
  })

  ipcMain.handle('terminal:stop', (_e, runId: string) => {
    return terminal.stop(runId)
  })

  // ── Herdr 持久终端 ───────────────────────────────────────────────────
  ipcMain.handle('herdr:status', (_e, refresh?: boolean) => herdr.getStatusReport(refresh === true))
  ipcMain.handle('herdr:testPath', (_e, path: string) => herdr.testPath(String(path ?? '')))
  ipcMain.handle('herdr:startServer', () => herdr.startServer())
  ipcMain.handle('herdr:snapshot', (_e, connectionId?: number) => herdr.getSnapshot(connectionId))
  ipcMain.handle('herdr:readPane', (_e, paneId: string, source?: 'visible' | 'recent' | 'recent-unwrapped') => {
    if (typeof paneId !== 'string' || !paneId.trim()) throw new Error('缺少 Herdr 面板 ID')
    return herdr.readPane(paneId.trim(), source === 'recent' || source === 'recent-unwrapped' ? { source } : { source: 'visible' })
  })
  ipcMain.handle('herdr:createWorkspace', (_e, cwd: string, label: string) => {
    const safeCwd = resolve(String(cwd ?? ''))
    if (!existsSync(safeCwd) || !statSync(safeCwd).isDirectory()) throw new Error('工作目录不存在')
    return herdr.createWorkspace(safeCwd, String(label ?? '').trim().slice(0, 80) || 'agentui')
  })
  ipcMain.handle('herdr:setAssociation', (_e, projectId: string, association: HerdrAssociation | null) => {
    if (typeof projectId !== 'string' || !projectId) throw new Error('缺少项目 ID')
    if (association === null) return herdr.setAssociation(projectId, null)
    if (typeof association !== 'object' || typeof association.workspaceId !== 'string' || !association.workspaceId) {
      throw new Error('无效的 Herdr 工作区关联')
    }
    return herdr.setAssociation(projectId, {
      workspaceId: association.workspaceId,
      label: typeof association.label === 'string' ? association.label.slice(0, 80) : '未命名',
      cwd: typeof association.cwd === 'string' ? association.cwd : '',
      savedAt: Date.now(),
    })
  })
  ipcMain.handle('herdr:updateSettings', (_e, patch: { customPath?: string | null; session?: HerdrSessionMode }) => {
    if (patch === null || typeof patch !== 'object') throw new Error('无效的 Herdr 设置')
    if (patch.session !== undefined && patch.session !== 'default' && patch.session !== 'agentui') {
      throw new Error('无效的 Herdr 会话模式')
    }
    if (patch.customPath !== undefined && patch.customPath !== null && (typeof patch.customPath !== 'string' || !patch.customPath.trim())) {
      throw new Error('无效的 herdr 路径')
    }
    return herdr.updateSettings(patch)
  })
  ipcMain.handle('herdr:focusTab', (_e, tabId: string) => {
    if (typeof tabId !== 'string' || !tabId.trim()) throw new Error('缺少 Herdr 标签页 ID')
    return herdr.focusTab(tabId.trim())
  })
  ipcMain.handle('herdr:launchAgent', (_e, kind: HerdrLaunchKind, cwd: string, workspaceLabel: string, projectId?: string | null) => {
    if (!HERDR_AGENT_KINDS.includes(kind)) throw new Error('不支持的 Herdr 引擎类型')
    const safeCwd = resolve(String(cwd ?? ''))
    if (!existsSync(safeCwd) || !statSync(safeCwd).isDirectory()) throw new Error('工作目录不存在')
    return herdr.launchAgent(kind, safeCwd, String(workspaceLabel ?? '').trim().slice(0, 80) || 'agentui', projectId ?? null)
  })
  ipcMain.handle('herdr:attachStream', (_e, paneId: string, options: HerdrAttachOptions) => {
    if (typeof paneId !== 'string' || !paneId.trim()) throw new Error('缺少 Herdr 面板 ID')
    if (options?.mode !== 'observe' && options?.mode !== 'control') throw new Error('无效的 Herdr 流模式')
    return herdr.attachStream(paneId.trim(), {
      mode: options.mode,
      cols: Number(options?.cols) || 120,
      rows: Number(options?.rows) || 40,
      takeover: options?.takeover === true,
      connectionId: options.connectionId,
    })
  })
  ipcMain.handle('herdr:streamInput', (_e, streamId: string, text: string) => {
    if (typeof streamId !== 'string' || !streamId) throw new Error('缺少 Herdr 流 ID')
    if (typeof text !== 'string') throw new Error('无效的终端输入')
    return herdr.streamInput(streamId, text)
  })
  ipcMain.handle('herdr:streamResize', (_e, streamId: string, cols: number, rows: number) => {
    if (typeof streamId !== 'string' || !streamId) throw new Error('缺少 Herdr 流 ID')
    return herdr.streamResize(streamId, Number(cols) || 120, Number(rows) || 40)
  })
  ipcMain.handle('herdr:releaseStream', (_e, streamId: string) => {
    if (typeof streamId !== 'string' || !streamId) throw new Error('缺少 Herdr 流 ID')
    return herdr.releaseStream(streamId)
  })

  ipcMain.handle('browser:status', (_e, refresh?: boolean) => browserCompanion.getStatus(refresh === true))
  ipcMain.handle('browser:spaces', () => browserCompanion.listSpaces())
  ipcMain.handle('browser:tabs', () => browserCompanion.listTabs())
  ipcMain.handle('browser:open', (_e, url: string) => browserCompanion.openUrl(url))
  ipcMain.handle('browser:activateTab', (_e, label: string) => browserCompanion.activateTab(label))
  ipcMain.handle('browser:screenshot', () => browserCompanion.screenshot())

  ipcMain.handle('threads:getCommands', (_e, threadId: string) => {
    return runtimeManager.getSlashCommands(threadId)
  })

  ipcMain.handle('threads:getForkTree', (_e, threadId: string) => {
    return runtimeManager.getForkTree(threadId)
  })

  ipcMain.handle('threads:fork', (_e, input: ForkThreadInput) => {
    return runtimeManager.forkThread(input)
  })

  ipcMain.handle('sessions:listCli', (_e, harness?: HarnessId) => {
    const statuses = discovery.snapshot()
    const targets = harness ? [harness] : HARNESS_IDS
    return targets
      .flatMap((id) => scanCliSessions(id, statuses[id].sessionRoot, 25))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 40)
  })

  ipcMain.handle('sessions:search', (_e, query: string, options?: import('@shared/session-search').SessionSearchOptions) => {
    if (typeof query !== 'string') {
      return { query: '', results: [], indexedFiles: 0, durationMs: 0 }
    }
    return sessionSearch.search(query, options)
  })

  ipcMain.handle('git:status', (_e, cwd: string) => git.getStatus(cwd))
  ipcMain.handle('git:diff', (_e, cwd: string, filePath?: string, staged?: boolean) => git.getDiff(cwd, filePath, staged))
  ipcMain.handle('git:stage', (_e, cwd: string, filePath: string) => git.stageFile(cwd, filePath))
  ipcMain.handle('git:unstage', (_e, cwd: string, filePath: string) => git.unstageFile(cwd, filePath))
  ipcMain.handle('git:discard', (_e, cwd: string, filePath: string, untracked?: boolean) => git.discardFile(cwd, filePath, untracked))
  ipcMain.handle('git:commit', (_e, cwd: string, message: string) => git.commit(cwd, message))
  ipcMain.handle('git:generateCommitMessage', async (_e, cwd: string, harness?: HarnessId): Promise<GitCommitSuggestion> => {
    const { files, patch } = await git.getStagedDiffForCommit(cwd)
    if (files.length === 0) {
      throw new Error('请先暂存至少一个文件后再生成提交信息')
    }
    const prompt = [
      '请根据以下已暂存的 Git 变更，仅输出一行精炼的 Conventional Commits 提交信息（格式：type(scope): subject，不超过 72 字符）。',
      '要求：不要调用任何工具，不要输出代码块、引号、前言或解释，只输出那一行提交信息。',
      '',
      '变更文件：',
      files.slice(0, 40).map((f) => `${f.status}\t${f.path}`).join('\n'),
      '',
      'Diff 片段：',
      patch || '(仅文件名/二进制变更)',
    ].join('\n')

    const raw = await runtimeManager.generateOneShotText(prompt, harness)
    const cleaned = raw ? cleanGeneratedCommitMessage(raw) : ''
    if (cleaned) {
      return { message: cleaned, source: 'ai' }
    }
    return {
      message: synthesizeHeuristicCommitMessage(files),
      source: 'heuristic',
      note: '已根据暂存文件自动生成摘要',
    }
  })
  ipcMain.handle('git:push', (_e, cwd: string) => git.push(cwd))
  ipcMain.handle('git:getLinkedPr', (_e, cwd: string, refresh?: boolean) => git.getLinkedPr(cwd, refresh === true))
  ipcMain.handle('git:createPr', async (_e, input: GitPrCreateInput) => {
    const result = await git.createPr(input)
    if (result.url && (result.url.startsWith('https://') || result.url.startsWith('http://'))) {
      void shell.openExternal(result.url)
    }
    return result
  })
  ipcMain.handle('git:createWorktree', (_e, repoPath: string, branchName: string, baseRef?: string) => git.createWorktree(repoPath, branchName, baseRef))
  ipcMain.handle('git:removeWorktree', (_e, repoPath: string, worktreePath: string, force?: boolean) => git.removeWorktree(repoPath, worktreePath, force))

  // ── 设置：MCP / 插件 / 技能 / 使用情况 ─────────────────────────────────
  const validProjectPath = (projectPath?: string | null): string | null => {
    if (typeof projectPath !== 'string' || !projectPath.trim()) return null
    const abs = resolve(projectPath.trim())
    return existsSync(abs) && statSync(abs).isDirectory() ? abs : null
  }
  const asEngine = (engine: unknown): ExtensionEngine => {
    if (!isExtensionEngine(engine)) throw new Error('无效的引擎（仅支持 Pi / OMP / Prime）')
    return engine
  }

  ipcMain.handle('ext:getMcp', (_e, engine: unknown, projectPath?: string | null) => engineMcp.getSnapshot(asEngine(engine), validProjectPath(projectPath)))
  ipcMain.handle('ext:mcpAdd', async (_e, input: McpAddInput, projectPath?: string | null) => {
    if (!input || typeof input !== 'object') throw new Error('无效的添加请求')
    const engine = asEngine(input.engine)
    const snapshot = await engineMcp.addServer(input, validProjectPath(projectPath))
    return snapshot
  })
  ipcMain.handle('ext:mcpRemove', (_e, engine: unknown, scope: string, name: string, projectPath?: string | null) => {
    if (scope !== 'user' && scope !== 'project') throw new Error('无效的作用范围')
    return engineMcp.removeServer(asEngine(engine), scope, String(name), validProjectPath(projectPath))
  })
  ipcMain.handle('ext:mcpCheckLive', (_e, engine: unknown, projectPath?: string | null) => engineMcp.getSnapshot(asEngine(engine), validProjectPath(projectPath), true))

  ipcMain.handle('ext:getPackages', (_e, engine: unknown, projectPath?: string | null) => enginePackages.getSnapshot(asEngine(engine), validProjectPath(projectPath)))
  ipcMain.handle('ext:packageInstall', (_e, engine: unknown, source: string, scope: string, projectPath?: string | null) => {
    if (scope !== 'user' && scope !== 'project') throw new Error('无效的作用范围')
    return enginePackages.install(asEngine(engine), String(source), scope, validProjectPath(projectPath))
  })
  ipcMain.handle('ext:packageRemove', (_e, engine: unknown, name: string, scope: string, projectPath?: string | null) => {
    if (scope !== 'user' && scope !== 'project') throw new Error('无效的作用范围')
    return enginePackages.remove(asEngine(engine), String(name), scope, validProjectPath(projectPath))
  })
  ipcMain.handle('ext:packageUpdate', (_e, engine: unknown, name: string | null, scope: string, projectPath?: string | null) => {
    if (scope !== 'user' && scope !== 'project') throw new Error('无效的作用范围')
    return enginePackages.update(asEngine(engine), name === null ? null : String(name), scope, validProjectPath(projectPath))
  })

  ipcMain.handle('ext:getSkills', (_e, engine: unknown, projectPath?: string | null) => engineSkills.getSnapshot(asEngine(engine), validProjectPath(projectPath)))
  ipcMain.handle('ext:readSkill', (_e, filePath: string) => engineSkills.readSkillFile(String(filePath)))

  ipcMain.handle('usage:getReport', (_e, filters?: UsageFilters, refresh?: boolean) => {
    if (filters !== undefined && (filters === null || typeof filters !== 'object' || Array.isArray(filters))) {
      throw new Error('无效的筛选条件')
    }
    return usage.getReport(filters ?? {}, refresh === true)
  })

  // ── 定时任务与 Prime 心跳 ─────────────────────────────────────────────
  ipcMain.handle('schedules:list', () => scheduleService.snapshot())
  ipcMain.handle('schedules:upsert', (_e, input: UpsertScheduledTaskInput) => {
    if (!input || typeof input !== 'object') throw new Error('无效的定时任务参数')
    return scheduleService.upsertTask(input)
  })
  ipcMain.handle('schedules:toggle', (_e, taskId: string, enabled: boolean) => {
    return scheduleService.toggleTask(String(taskId), Boolean(enabled))
  })
  ipcMain.handle('schedules:delete', (_e, taskId: string) => {
    return scheduleService.deleteTask(String(taskId))
  })
  ipcMain.handle('schedules:runNow', (_e, taskId: string) => {
    return scheduleService.runTaskNow(String(taskId))
  })
  ipcMain.handle('schedules:primeHeartbeat', () => scheduleService.getPrimeHeartbeatStatus())

  // ── Studio ────────────────────────────────────────────────────────────────
  // Every route answers `{ ok, value | failure }`; the preload unwraps it and throws in the page.
  // Arguments are rebuilt from validated fields only — a page cannot pass `automatic`, an unconfirmed
  // token or a path list the service did not ask for.
  const studioRoute = <T>(run: () => T | Promise<T>): Promise<StudioReply<T>> =>
    Promise.resolve()
      .then(run)
      .then(
        (value): StudioReply<T> => ({ ok: true, value }),
        (error: unknown): StudioReply<T> => ({ ok: false, failure: isStudioFailure(error) ? error : studioFailure('failed', error instanceof Error ? error.message : String(error)) }),
      )
  const need = (value: unknown, label: string): string => {
    if (typeof value !== 'string' || !value.trim()) throw studioFailure('invalid-input', `${label}不能为空`)
    return value
  }
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
  const listOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
  const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {})
  const enginesReady = (engines: unknown): [string, string] => {
    const pair = Array.isArray(engines) ? engines : []
    if (pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') throw studioFailure('invalid-input', '需要两个引擎')
    const statuses = discovery.snapshot()
    for (const engine of pair as string[]) {
      if (!statuses[engine as keyof typeof statuses]?.ready) throw studioFailure('failed', `${engine} 还没就绪，没有创建工作树或会话`, engine)
    }
    return pair as [string, string]
  }

  ipcMain.handle('studio:verification', (_e, projectId: unknown) => studioRoute(() => studio.refreshVerification(need(projectId, '项目'))))
  ipcMain.handle('studio:saveVerification', (_e, projectId: unknown, steps: unknown, enabled: unknown, approve: unknown, cwd: unknown) =>
    studioRoute(() => studio.saveVerification(need(projectId, '项目'), Array.isArray(steps) ? steps : [], enabled === true, approve === true, need(cwd, '验证目录'))))
  ipcMain.handle('studio:runVerification', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() =>
      studio.runVerification({
        projectId: need(input.projectId, '项目'),
        cwd: need(input.cwd, '目录'),
        stepId: need(input.stepId, '步骤'),
        acknowledgedHighRisk: input.acknowledgedHighRisk === true,
        acknowledgedCommand: text(input.acknowledgedCommand),
        expectedCommand: text(input.expectedCommand) ?? undefined,
        threadId: text(input.threadId),
      }),
    )
  })
  ipcMain.handle('studio:runSavedSteps', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() =>
      studio.runSavedSteps({
        projectId: need(input.projectId, '项目'),
        cwd: need(input.cwd, '目录'),
        selectedIds: input.selectedIds === undefined ? undefined
          : Array.isArray(input.selectedIds) ? input.selectedIds.map((id) => need(id, '步骤编号')) : [],
        commands: (Array.isArray(input.commands) ? input.commands : []).map((item) => {
          const step = record(item)
          return { id: need(step.id, '步骤编号'), command: need(step.command, '命令') }
        }),
        threadId: text(input.threadId),
      }),
    )
  })
  ipcMain.handle('studio:cancelVerification', (_e, runId: unknown) => studioRoute(() => studio.cancelVerification(need(runId, '运行编号'))))
  ipcMain.handle('studio:memories', (_e, projectId: unknown) => studioRoute(() => studio.memoriesView(need(projectId, '项目'))))
  ipcMain.handle('studio:addMemory', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() =>
      studio.addMemory({
        projectId: need(input.projectId, '项目'),
        kind: need(input.kind, '记忆类型') as import('@shared/project-memory').MemoryKind,
        body: need(input.body, '记忆正文'),
        ...(text(input.source) ? { source: text(input.source)! } : {}),
      }),
    )
  })
  ipcMain.handle('studio:updateMemory', (_e, id: unknown, raw: unknown) => {
    const patch = record(raw)
    return studioRoute(() =>
      studio.updateMemory(need(id, '记忆编号'), {
        projectId: need(patch.projectId, '项目'),
        ...(patch.body !== undefined ? { body: String(patch.body) } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled === true } : {}),
        ...(patch.kind !== undefined ? { kind: patch.kind as import('@shared/project-memory').MemoryKind } : {}),
      }),
    )
  })
  ipcMain.handle('studio:deleteMemory', (_e, id: unknown, projectId: unknown) => studioRoute(() => studio.deleteMemory(need(id, '记忆编号'), need(projectId, '项目'))))
  ipcMain.handle('studio:clearMemories', (_e, projectId: unknown) => studioRoute(() => studio.clearMemories(need(projectId, '项目'))))
  ipcMain.handle('studio:suggestMemories', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() => studio.suggestMemoryCandidates({ projectId: need(input.projectId, '项目'), texts: listOf(input.texts), source: need(input.source, '来源') }))
  })
  ipcMain.handle('studio:templateBody', (_e, id: unknown) => studioRoute(() => studio.templateBody(need(id, '模板编号'))))
  ipcMain.handle('studio:saveTemplateBody', (_e, id: unknown, body: unknown) => studioRoute(() => studio.saveTemplateBody(need(id, '模板编号'), String(body ?? ''))))
  ipcMain.handle('studio:resetTemplateBody', (_e, id: unknown) => studioRoute(() => studio.resetTemplateBody(need(id, '模板编号'))))
  ipcMain.handle('studio:templateVariables', (_e, id: unknown) => studioRoute(() => studio.templateVariables(need(id, '模板编号'))))
  ipcMain.handle('studio:saveTemplateVariables', (_e, id: unknown, raw: unknown) => studioRoute(() => studio.saveTemplateVariables(need(id, '模板编号'), record(raw))))
  ipcMain.handle('studio:checkpointPolicy', (_e, projectId: unknown) => studioRoute(() => studio.checkpointPolicy(need(projectId, '项目'))))
  ipcMain.handle('studio:setCheckpointSource', (_e, projectId: unknown, keep: unknown) => studioRoute(() => studio.setCheckpointSource(need(projectId, '项目'), keep === true)))
  ipcMain.handle('studio:captureCheckpoint', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() => studio.captureCheckpoint({ projectId: need(input.projectId, '项目'), cwd: need(input.cwd, '目录'), threadId: text(input.threadId) }))
  })
  ipcMain.handle('studio:listCheckpoints', (_e, projectId: unknown) => studioRoute(() => studio.listCheckpoints(need(projectId, '项目'))))
  ipcMain.handle('studio:checkpointDetail', (_e, id: unknown, projectId: unknown) => studioRoute(() => studio.checkpointDetail(need(id, '检查点编号'), need(projectId, '项目'))))
  ipcMain.handle('studio:checkpointEntryPreview', (_e, id: unknown, projectId: unknown, path: unknown) => studioRoute(() => studio.checkpointEntryPreview(need(id, '检查点编号'), need(projectId, '项目'), need(path, '路径'))))
  ipcMain.handle('studio:pruneCheckpoints', (_e, projectId: unknown, keep: unknown) => studioRoute(() => studio.pruneTurnCheckpoints(need(projectId, '项目'), typeof keep === 'number' ? keep : undefined)))
  ipcMain.handle('studio:clearCheckpoints', (_e, projectId: unknown, scope: unknown) => studioRoute(() => studio.clearCheckpoints(need(projectId, '项目'), scope as 'turn' | 'manual' | 'all')))
  ipcMain.handle('studio:markCheckpointReview', (_e, id: unknown, projectId: unknown, review: unknown) => studioRoute(() => studio.markCheckpointReview(need(id, '检查点编号'), need(projectId, '项目'), review as 'unreviewed' | 'reviewing' | 'reviewed')))
  ipcMain.handle('studio:previewRestore', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() => studio.previewRestore({ projectId: need(input.projectId, '项目'), id: need(input.id, '检查点编号'), selected: listOf(input.selected), confirmDeletes: listOf(input.confirmDeletes), unsavedPaths: listOf(input.unsavedPaths) }))
  })
  ipcMain.handle('studio:restoreCheckpoint', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() =>
      studio.restoreCheckpoint({ projectId: need(input.projectId, '项目'), id: need(input.id, '检查点编号'), selected: listOf(input.selected), token: need(input.token, '预览凭证'), confirmDeletes: listOf(input.confirmDeletes), unsavedPaths: listOf(input.unsavedPaths) }),
    )
  })
  ipcMain.handle('studio:undoCheckpoint', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() => studio.undoRestore({ projectId: need(input.projectId, '项目'), id: need(input.id, '检查点编号'), opId: text(input.opId) }))
  })
  ipcMain.handle('studio:pendingOps', (_e, projectId: unknown) => studioRoute(() => studio.pendingOps(need(projectId, '项目'))))
  ipcMain.handle('studio:recoverOp', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() => studio.recoverOp({ projectId: need(input.projectId, '项目'), opId: need(input.opId, '操作编号'), action: input.action === 'keep' ? 'keep' : 'rollback' }))
  })
  ipcMain.handle('studio:comparisons', (_e, projectId: unknown) => studioRoute(() => studio.listComparisons(need(projectId, '项目'))))
  ipcMain.handle('studio:previewComparison', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() => studio.previewComparison({ projectId: need(input.projectId, '项目'), cwd: need(input.cwd, '目录'), task: String(input.task ?? ''), engines: enginesReady(input.engines) }))
  })
  ipcMain.handle('studio:startComparison', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() =>
      studio.startComparison({ projectId: need(input.projectId, '项目'), cwd: need(input.cwd, '目录'), task: String(input.task ?? ''), engines: enginesReady(input.engines), baseline: need(input.baseline, '基线'), previewToken: text(input.previewToken) }),
    )
  })
  ipcMain.handle('studio:attachComparison', (_e, comparisonId: unknown, engine: unknown, threadId: unknown) => studioRoute(() => studio.attachComparisonThread(need(comparisonId, '对比编号'), need(engine, '引擎'), need(threadId, '会话'))))
  ipcMain.handle('studio:compareLanes', (_e, comparisonId: unknown) => studioRoute(() => studio.compareLanes(need(comparisonId, '对比编号'))))
  ipcMain.handle('studio:planAdoption', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() =>
      studio.planAdoption({ projectId: need(input.projectId, '项目'), comparisonId: need(input.comparisonId, '对比编号'), engine: need(input.engine, '引擎'), confirmDeletes: listOf(input.confirmDeletes), unsavedPaths: listOf(input.unsavedPaths), selectedPaths: input.selectedPaths === undefined ? undefined : listOf(input.selectedPaths) }),
    )
  })
  ipcMain.handle('studio:adoptComparison', (_e, raw: unknown) => {
    const input = record(raw)
    return studioRoute(() =>
      studio.adoptComparison({ projectId: need(input.projectId, '项目'), comparisonId: need(input.comparisonId, '对比编号'), engine: need(input.engine, '引擎'), token: need(input.token, '预览凭证'), confirmDeletes: listOf(input.confirmDeletes), unsavedPaths: listOf(input.unsavedPaths), selectedPaths: input.selectedPaths === undefined ? undefined : listOf(input.selectedPaths) }),
    )
  })
  ipcMain.handle('studio:cleanupPreview', (_e, comparisonId: unknown) => studioRoute(() => studio.cleanupPreview(need(comparisonId, '对比编号'))))
  ipcMain.handle('studio:cleanupComparison', (_e, comparisonId: unknown, token: unknown) => studioRoute(() => studio.cleanupComparison(need(comparisonId, '对比编号'), { token: need(token, '预览凭证') })))
  ipcMain.handle('studio:clearProjectData', (_e, projectId: unknown) => studioRoute(() => studio.clearProjectData(need(projectId, '项目'))))

  // 独立浏览器窗口的 browserWin:* 路由由 BrowserWindowService.register() 自行注册。
  void browserWindow
}
