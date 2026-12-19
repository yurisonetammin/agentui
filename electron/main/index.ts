import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, globalShortcut, Menu, nativeImage, nativeTheme, Notification, shell, Tray } from 'electron'
import type { ThreadRunStatus, ThreadStatusUpdate } from '@shared/types'
import { getThemeWindowChrome } from '@shared/themes'
import { HarnessDiscoveryService } from './discovery'
import { BrowserCompanionService } from './browser-companion'
import { BrowserWindowService } from './browser-window-service'
import { HerdrService } from './herdr-service'
import { EngineMcpService } from './extensions/mcp-service'
import { EnginePackageService } from './extensions/package-service'
import { EngineSkillService } from './extensions/skill-service'
import { GitService } from './git/git-service'
import { listUnsavedEdits, registerIpcHandlers, shouldPromptForUnsavedEdits } from './ipc'
import { StudioService } from './studio-service'
import { ModelCatalogService } from './model-catalog'
import { RuntimeManager } from './rpc/manager'
import { ScheduleService } from './schedule-service'
import { SessionSearchService } from './sessions/search-index'
import { StateStore } from './store'
import { TerminalService } from './terminal-service'
import { createTurnHooks, TurnLog } from './turn-hooks'
import { UsageService } from './usage-service'
import { WallpaperService } from './wallpaper-service'
import { WorkspaceBrowserService } from './workspace-browser'
import { WorkspaceFileService } from './workspace-files'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
const threadStatusMemory = new Map<string, ThreadStatusUpdate['status']>()

if (process.platform === 'win32') {
  app.setAppUserModelId('com.agentui.desktop')
}

function resolveAppIcon(): Electron.NativeImage | string | undefined {
  const resDir = process.resourcesPath ? join(process.resourcesPath, 'assets') : null
  const candidates =
    process.platform === 'win32'
      ? [
          ...(resDir ? [join(resDir, 'icon.ico'), join(resDir, 'icon.png')] : []),
          join(__dirname, '../../assets/icon.ico'),
          join(app.getAppPath(), 'assets/icon.ico'),
          join(__dirname, '../../assets/icon.png'),
          join(app.getAppPath(), 'assets/icon.png'),
        ]
      : [
          ...(resDir ? [join(resDir, 'icon.png')] : []),
          join(__dirname, '../../assets/icon.png'),
          join(app.getAppPath(), 'assets/icon.png'),
        ]
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    if (candidate.endsWith('.ico')) return candidate
    const img = nativeImage.createFromPath(candidate)
    if (!img.isEmpty()) return img
    return candidate
  }
  return undefined
}

const store = new StateStore(process.env.AGENTUI_STATE_PATH || undefined)
const wallpaper = new WallpaperService(dirname(store.path))
const discovery = new HarnessDiscoveryService()
const models = new ModelCatalogService(discovery)
const git = new GitService()
const workspaceFiles = new WorkspaceFileService()
const workspaceBrowser = new WorkspaceBrowserService()
const browserCompanion = new BrowserCompanionService(() => store.snapshot().projects.map((p) => p.path))

function sendToWindow(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

const terminal = new TerminalService({
  onOutput: (event) => sendToWindow('agentui:terminalOutput', event),
  onExit: (event) => sendToWindow('agentui:terminalExit', event),
})

const RUNNING_STATUSES: ThreadRunStatus[] = ['starting', 'streaming', 'compacting', 'waiting_ui']
const pathKey = (value: string) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))

/** Directories registered to a project: its path, every worktree its sessions run in, and comparison lanes. */
function projectDirectories(projectId: string): string[] {
  const snapshot = store.snapshot()
  const project = snapshot.projects.find((item) => item.id === projectId)
  if (!project) return []
  const lanes = studio.listComparisons(projectId).flatMap((record) => record.worktrees.map((lane) => lane.path).filter((path): path is string => Boolean(path)))
  return [project.path, ...snapshot.threads.filter((thread) => thread.projectId === projectId).map((thread) => thread.cwd), ...lanes]
}

/** Why a working tree must not be written right now, or null. A session that may still write is a reason. */
function directoryBusy(cwd: string): string | null {
  const key = pathKey(cwd)
  const running = store.snapshot().threads.filter((thread) => pathKey(thread.cwd) === key && RUNNING_STATUSES.includes(thread.status))
  return running.length ? `有 ${running.length} 个会话正在这个目录里运行（${running.map((thread) => thread.title).join('、')}），结束后才能写回` : null
}

const studio = new StudioService(
  store.path,
  terminal,
  git,
  (projectId) => store.snapshot().projects.find((project) => project.id === projectId)?.trustPreset ?? 'approval',
  {
    projectRoots: projectDirectories,
    directoryBusy,
    // Never rely on a dialog's snapshot of the editor state. Resolve both roots
    // independently so a nested worktree or a directory alias cannot hide a draft.
    hasUnsaved: (cwd, path) => {
      const root = realpathSync(cwd)
      return listUnsavedEdits().some(file => {
        const dir = existsSync(file.cwd) ? realpathSync(file.cwd) : file.cwd
        const target = pathKey(resolve(dir, file.path))
        return path === undefined
          ? target.startsWith(pathKey(root) + (process.platform === 'win32' ? '\\' : '/'))
          : target === pathKey(resolve(root, path))
      })
    },
    threadBelongsTo: (threadId, projectId) => store.snapshot().threads.find((thread) => thread.id === threadId)?.projectId === projectId,
    threadStatus: (threadId) => {
      const activity = runtimeManager.threadActivity(threadId)
      return activity ? { status: activity.status, pendingCount: activity.pendingCount } : null
    },
    onVerificationEvent: (event) => sendToWindow('agentui:studioVerification', event),
    engineReady: (engine) => discovery.snapshot()[engine as keyof ReturnType<typeof discovery.snapshot>]?.ready === true,
  },
)
const turnHooks = createTurnHooks(studio, { log: new TurnLog(join(dirname(store.path), 'turn-log.ndjson')) })

const herdr = new HerdrService({
  onFrame: (event) => sendToWindow('agentui:herdrFrame', event),
  onStreamClosed: (event) => sendToWindow('agentui:herdrStreamClosed', event),
  onConnectionChanged: (id) => sendToWindow('agentui:herdrConnectionChanged', id),
}, {
  getSettings: () => store.snapshot().herdr,
  setSettings: (next) => {
    store.mutate((draft) => {
      draft.herdr = next
    })
  },
})

const runtimeManager = new RuntimeManager(store, discovery, {
  onThreadEvent: (envelope) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('agentui:threadEvent', envelope)
    }
  },
  onThreadStatus: (update) => {
    notifyThreadStatus(update)
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('agentui:threadStatus', update)
    }
  },
  onExtensionUiRequest: (req) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('agentui:extensionUiRequest', req)
    }
  },
  // Checkpoint baseline and automatic verification of a real turn; see turn-hooks.ts.
  onTurnStarted: turnHooks.onTurnStarted,
  onTurnPromptReleased: turnHooks.onTurnPromptReleased,
  onTurnAbandoned: turnHooks.onTurnAbandoned,
  onTurnFinished: turnHooks.onTurnFinished,
}, git)

const browserWindowService = new BrowserWindowService({
  getMainWindow: () => mainWindow,
  resolveRendererFile: (name) => join(__dirname, '../renderer', name),
  threadExists: (threadId) => store.snapshot().threads.some((t) => t.id === threadId),
})
const engineMcp = new EngineMcpService({
  discovery,
  getSessionState: (engine, projectPath) => runtimeManager.getEngineSessionState(engine, projectPath),
})
const enginePackages = new EnginePackageService(discovery)
const engineSkills = new EngineSkillService(discovery)
const usage = new UsageService(store, discovery, runtimeManager)
const sessionSearch = new SessionSearchService({
  store,
  discovery,
  getCachedTimeline: (threadId) => runtimeManager.getCachedTimeline(threadId),
})

const scheduleService = new ScheduleService({
  store,
  discovery,
  runTask: (input) => runtimeManager.runScheduledPrompt(input),
  onUpdate: (snapshot) => {
    sendToWindow('agentui:scheduleUpdated', snapshot)
    refreshTrayMenu()
  },
  onFailureNotify: (task, error) => {
    if (!Notification.isSupported()) return
    try {
      new Notification({
        title: `AgentUI 定时任务失败：${task.name}`,
        body: error.slice(0, 180),
      }).show()
    } catch {
      /* ignore notification failures */
    }
  },
})

function resolveTrayIcon(): Electron.NativeImage {
  const icon = resolveAppIcon()
  if (typeof icon === 'string') {
    const img = nativeImage.createFromPath(icon)
    if (!img.isEmpty()) return img.resize({ width: 16, height: 16 })
  } else if (icon && !icon.isEmpty()) {
    return icon.resize({ width: 16, height: 16 })
  }
  return nativeImage.createEmpty()
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function taskCounts() {
  const threads = store.snapshot().threads.filter(t => !t.archived)
  const waiting = threads.filter(t => t.status === 'waiting_ui' || runtimeManager.pendingUiIds(t.id).length > 0)
  const pending = new Set(waiting.map(t => t.id))
  const active = threads.filter(t => !pending.has(t.id))
  return {
    running: active.filter(t => ['starting', 'streaming', 'compacting'].includes(t.status)).length,
    waiting: waiting.length,
    interrupted: active.filter(t => t.status === 'disconnected' || t.status === 'error' ||
      (t.status === 'idle' && t.lastTurnOutcome && t.lastTurnOutcome.outcome !== 'success')).length,
  }
}

function notifyThreadStatus(update: ThreadStatusUpdate): void {
  const previous = threadStatusMemory.get(update.threadId)
  threadStatusMemory.set(update.threadId, update.status)
  syncTray()
  if (mainWindow?.isFocused()) return
  const titleText = store.snapshot().threads.find((thread) => thread.id === update.threadId)?.title || '会话'
  let title: string | null = null
  let body = titleText
  if (update.status === 'waiting_ui' && previous !== 'waiting_ui') {
    title = 'AgentUI 待审批'
    body = `${titleText} 需要你确认`
  } else if ((update.status === 'error' || update.status === 'disconnected') && previous !== update.status) {
    title = 'AgentUI 任务失败'
    body = (update.lastError || `${titleText} 未能完成`).slice(0, 160)
  } else if (update.lastTurnOutcome && update.lastTurnOutcome.outcome !== 'disconnected') {
    title = update.lastTurnOutcome.outcome === 'success' ? 'AgentUI 任务完成'
      : update.lastTurnOutcome.outcome === 'aborted' ? 'AgentUI 任务已停止' : 'AgentUI 任务失败'
  }
  if (!title || !Notification.isSupported()) return
  try {
    const notice = new Notification({ title, body })
    notice.on('click', () => {
      showMainWindow()
      sendToWindow('agentui:focusThread', update.threadId)
    })
    notice.show()
  } catch {
    /* Notification failures should not interrupt the session. */
  }
}

function refreshTrayMenu(): void {
  if (!tray || tray.isDestroyed()) return
  const enabledCount = scheduleService.snapshot().tasks.filter((t) => t.enabled).length
  const { running, waiting, interrupted } = taskCounts()
  tray.setToolTip(`AgentUI — 运行中 ${running} · 待审批 ${waiting}`)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示 AgentUI', click: () => showMainWindow() },
      { label: `运行中任务：${running}`, enabled: false },
      { label: `待审批：${waiting}`, enabled: false },
      { label: `已中断：${interrupted}`, enabled: false },
      { label: `启用中的定时任务：${enabledCount} 个`, enabled: false },
      { type: 'separator' },
      {
        label: '退出 AgentUI',
        click: () => {
          app.quit()
        },
      },
    ]),
  )
}

function syncTray(): void {
  const { running, waiting } = taskCounts()
  const wantTray = store.snapshot().appearance.closeToTray || running > 0 || waiting > 0
  if (!wantTray) {
    if (tray && !tray.isDestroyed()) tray.destroy()
    tray = null
    return
  }
  if (!tray || tray.isDestroyed()) {
    try {
      tray = new Tray(resolveTrayIcon())
      tray.on('double-click', () => showMainWindow())
      tray.on('click', () => showMainWindow())
    } catch {
      tray = null
      return
    }
  }
  refreshTrayMenu()
}

function currentWindowChrome() {
  const preset = store.snapshot().appearance.themePreset
  const mode = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  return getThemeWindowChrome(preset, mode)
}

function syncWindowChrome(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const chrome = currentWindowChrome()
  mainWindow.setBackgroundColor(chrome.backgroundColor)
  if (process.platform !== 'darwin') {
    mainWindow.setTitleBarOverlay({
      color: '#00000000',
      symbolColor: chrome.symbolColor,
      height: 46,
    })
  }
}

function createMainWindow(): void {
  const rendererFilePath = join(__dirname, '../renderer/index.html')
  const rendererFileUrl = pathToFileURL(rendererFilePath).href

  const initialChrome = currentWindowChrome()
  const overlay = () => ({
    color: '#00000000',
    symbolColor: currentWindowChrome().symbolColor,
    height: 46,
  })
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1020,
    minHeight: 640,
    backgroundColor: initialChrome.backgroundColor,
    title: 'AgentUI — 多引擎编码 Agent 工作台',
    titleBarStyle: 'hidden',
    titleBarOverlay: process.platform === 'darwin' ? true : overlay(),
    autoHideMenuBar: true,
    icon: resolveAppIcon(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow = win
  const onThemeUpdate = () => {
    syncWindowChrome()
  }
  nativeTheme.on('updated', onThemeUpdate)

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devOrigin = process.env.ELECTRON_RENDERER_URL
      ? new URL(process.env.ELECTRON_RENDERER_URL).origin
      : null
    let isAllowed = false
    try {
      const parsed = new URL(url)
      if (devOrigin) {
        isAllowed = parsed.origin === devOrigin
      } else {
        isAllowed = parsed.href === rendererFileUrl || parsed.href.startsWith(`${rendererFileUrl}#`)
      }
    } catch {
      isAllowed = false
    }
    if (!isAllowed) {
      event.preventDefault()
      if (url.startsWith('https://') || url.startsWith('http://')) {
        void shell.openExternal(url)
      }
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(rendererFilePath)
  }

  mainWindow.on('close', (event) => {
    if (isQuitting) return
    if (store.snapshot().appearance.closeToTray) {
      event.preventDefault()
      syncTray()
      mainWindow?.hide()
      return
    }
    if (shouldPromptForUnsavedEdits()) {
      event.preventDefault()
      sendToWindow('agentui:confirmQuit', listUnsavedEdits())
    }
  })

  mainWindow.on('closed', () => {
    nativeTheme.removeListener('updated', onThemeUpdate)
    mainWindow = null
  })
}

void app.whenReady().then(async () => {
  nativeTheme.themeSource = store.snapshot().appearance.theme
  registerIpcHandlers({
    getWindow: () => mainWindow,
    store,
    discovery,
    models,
    git,
    workspaceFiles,
    workspaceBrowser,
    browserCompanion,
    browserWindow: browserWindowService,
    engineMcp,
    enginePackages,
    engineSkills,
    usage,
    terminal,
    herdr,
    runtimeManager,
    sessionSearch,
    scheduleService,
    wallpaper,
    studio,
    onAppearanceChanged: (appearance) => {
      syncTray()
      syncWindowChrome()
      sendToWindow('agentui:appearance', appearance)
    },
  })
  browserWindowService.register()
  scheduleService.start()
  syncTray()
  globalShortcut.register('CommandOrControl+Shift+Space', () => {
    if (!mainWindow || mainWindow.isDestroyed()) createMainWindow()
    else if (!mainWindow.isVisible() || mainWindow.isMinimized()) showMainWindow()
    sendToWindow('agentui:quickChat', null)
  })
  await discovery.refresh(store.snapshot().customBinaryPaths).catch(() => undefined)
  createMainWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
  })
})

app.on('window-all-closed', () => {
  if (store.snapshot().appearance.closeToTray && !isQuitting) return
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => {
  if (isQuitting) return
  if (shouldPromptForUnsavedEdits()) {
    event.preventDefault()
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) mainWindow.show()
      mainWindow.focus()
    } else {
      createMainWindow()
    }
    sendToWindow('agentui:confirmQuit', listUnsavedEdits())
    return
  }
  event.preventDefault()
  isQuitting = true
  globalShortcut.unregisterAll()
  scheduleService.dispose()
  if (tray && !tray.isDestroyed()) {
    tray.destroy()
    tray = null
  }
  sessionSearch.flushToDisk()
  void Promise.allSettled([runtimeManager.stopAll(), terminal.stopAll(), herdr.stopStreams()]).finally(() => {
    app.exit(0)
  })
})
