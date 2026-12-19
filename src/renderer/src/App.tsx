import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  AlertTriangle,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  GitBranch,
  GitCompareArrows,
  GitFork,
  ImagePlus,
  PanelRightOpen,
  RefreshCw,
  RotateCcw,
  Shield,
  Square,
  Terminal,
  WifiOff,
  X,
  Zap,
} from 'lucide-react'
import {
  BUILTIN_SLASH_COMMANDS,
  applyTriggerInsertion,
  detectComposerTrigger,
  filterSlashCommands,
  parseBuiltinSlashCommand,
} from '@shared/composer-autocomplete'
import { applyRpcEventToTimeline } from '@shared/event-reducer'
import type { UsageReport } from '@shared/extensions'
import type { LinkedPullRequest } from '@shared/git-pr'
import { matchGlobalShortcut, runningMessageAction } from '@shared/shortcuts'
import { buildAgentHub, type AgentHubChild } from '@shared/agent-hub'
import { deriveCustomThemeCssVars } from '@shared/custom-theme'
import { exportTimeline, sessionExportFileName, type SessionExportFormat } from '@shared/session-export'
import { buildSessionExcerpt, expandSessionMentions, filterSessionMentions, formatSessionMention } from '@shared/session-mention'
import { DEFAULT_APPEARANCE, DEFAULT_CONVERSATION, THINKING_LABELS, type AppearanceSettings, type ConversationSettings, type HarnessDefaults } from '@shared/settings'
import {
  blankProjectDraft,
  canRestoreHeld,
  captureSend,
  clearSubmittedDraft,
  editComposerDraft,
  heldForTarget,
  holdFailedSend,
  MAX_PROMPT_IMAGES,
  markRetryFailed,
  markRetryStarted,
  migrateProjectDraft,
  projectDraftKey,
  readComposerDraft,
  removeHeldSend,
  restoreHeldToDraft,
  type ComposerDraft,
  type HeldSend,
  type SendCapture,
} from '@shared/composer-drafts'
import { continueThreadForProject, filterProjectTabs } from '@shared/project-navigation'
import { loadProjectLayout, removeProjectLayout, saveProjectLayout, type ProjectWorkspaceLayout } from '@shared/workspace-layout'
import { isNarrowContainer, measureWorkbench, MIN_SPLIT_PAIR, sessionPaneNeedsReview } from '@shared/workbench-layout'
import { mergeUnsavedFiles, type UnsavedFileRef } from '@shared/unsaved-edits'
import {
  computeGlassCssVars,
  getWallpaperPreset,
  MAX_WALLPAPER_BYTES,
  resolveThemeMode,
} from '@shared/themes'
import { TRUST_PRESETS, TRUST_PRESET_LABELS, type ToolPermissionRule, type TrustPreset } from '@shared/tool-policy'
import { buildTurnNavEntries } from '@shared/turn-navigator'
import { dequeueUiRequest, enqueueUiRequest, pruneUiRequestsForThread } from '@shared/ui-queue'
import {
  HARNESS_IDS,
  HARNESS_LABELS,
  THINKING_LEVELS,
  type CliSessionSummary,
  type ContextUsageInfo,
  type CustomWallpaperInfo,
  type ExtensionUiRequest,
  type GitStatusSummary,
  type HarnessId,
  type HarnessStatus,
  type ImageAttachment,
  type ModelCatalogResult,
  type ProjectEntry,
  type RuntimeDisconnectInfo,
  type SessionTreeSnapshot,
  type ShareToComposerEvent,
  type SlashCommandDescriptor,
  type ThinkingLevel,
  type ThreadEntry,
  type TimelineItem,
  type WorkspaceFileEntry,
} from '@shared/types'
import brandIcon from './assets/brand-icon.png'
import { AgentHubPanel } from './components/AgentHubPanel'
import { AssistantMessage } from './components/AssistantMessage'
import { BrowserPanel } from './components/BrowserPanel'
import { CommandPalette, type PaletteEntry } from './components/CommandPalette'
import { ConversationSearch } from './components/ConversationSearch'
import { HomeDashboard } from './components/HomeDashboard'
import { ComposerAutocomplete } from './components/ComposerAutocomplete'
import { DiffPanel, WORKSPACE_TABS, type WorkspacePanelTab } from './components/DiffPanel'
import { ExtensionUiCard } from './components/ExtensionUiCard'
import { ForkTreeModal } from './components/ForkTreeModal'
import { ProjectTrustModal } from './components/ProjectTrustModal'
import { QuickChat } from './components/QuickChat'
import { SessionManagerModal } from './components/SessionManagerModal'
import { SessionTabs } from './components/SessionTabs'
import { SettingsPage, SETTINGS_LINKS, settingsSectionLabel, type SettingsDestination } from './components/SettingsPage'
import { ShortcutsModal } from './components/ShortcutsModal'
import { Sidebar } from './components/Sidebar'
import { SplitThreadPane } from './components/SplitThreadPane'
import { StudioPanels, type StudioSection } from './components/StudioPanels'
import { HeldSendBar } from './components/HeldSendBar'
import { errorText } from './components/SettingsControls'
import { saveUnsavedBodies } from './unsaved-bodies'
import { TerminalPanel } from './components/TerminalPanel'
import { HerdrPanel } from './components/HerdrPanel'
import { WorkbenchHeader } from './components/WorkbenchHeader'
import { getConnectedHarnesses } from './workbench'

const MAX_IMAGES_PER_PROMPT = MAX_PROMPT_IMAGES

/** One id per send request; it names the optimistic message and is echoed by the receipt. */
let sendSequence = 0
function newSendId(): string {
  sendSequence = (sendSequence + 1) % 1_000_000
  const random = typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `${random.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)}${sendSequence.toString(36)}`
}
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const PANEL_PREFS_KEY = 'agentui.workspace-panel'
const MIN_PANEL_WIDTH = 320
const DEFAULT_PANEL_WIDTH = 390
const EMPTY_TIMELINE: TimelineItem[] = []
const CONVERSATION_WIDTHS = { standard: '820px', wide: '1040px', full: 'none' } as const
const COMPACT_TRUST_LABELS: Record<TrustPreset, string> = {
  readonly: '只读', approval: '需审批', auto: '自动',
}

const EMPTY_WALLPAPER: CustomWallpaperInfo = {
  exists: false,
  dataUrl: null,
  fileName: null,
  mimeType: null,
  sizeBytes: 0,
  updatedAt: null,
}

function usageCostLabel(totals: UsageReport['totals']): string {
  if (totals.costTotal === null || totals.calls === 0 || totals.costCalls === 0) return '未提供'
  const amount = `$${totals.costTotal.toFixed(totals.costTotal >= 1 ? 2 : 4)}`
  return totals.costCalls < totals.calls ? `部分 ${amount}` : amount
}

function panelWidthLimit(viewportWidth: number) {
  return Math.max(MIN_PANEL_WIDTH, Math.min(680, viewportWidth - 650))
}

function readPanelPreferences() {
  try {
    const prefs = JSON.parse(localStorage.getItem(PANEL_PREFS_KEY) ?? '{}')
    return {
      tab: WORKSPACE_TABS.find(([tab]) => tab === prefs.tab)?.[0] ?? 'changes',
      width: typeof prefs.width === 'number' && Number.isFinite(prefs.width)
        ? Math.max(MIN_PANEL_WIDTH, Math.min(680, prefs.width)) : DEFAULT_PANEL_WIDTH,
      open: prefs.open === true,
      terminalDocked: prefs.terminalDocked === true,
      terminalView: prefs.terminalView === 'herdr' ? 'herdr' : 'local',
    } as const
  } catch {
    return { tab: 'changes', width: DEFAULT_PANEL_WIDTH, open: false, terminalDocked: false, terminalView: 'local' } as const
  }
}

function AttachmentPreview({ image, onOpen }: { image: ImageAttachment; onOpen: () => void }) {
  const src = `data:${image.mimeType};base64,${image.data}`
  return (
    <button type="button" className="attachment-preview" title="打开图片预览" onClick={onOpen}>
      <img src={src} alt={image.name ?? '附加图片'} />
      <img src={src} alt="" aria-hidden="true" className="attachment-hover" />
    </button>
  )
}

function readImageAsAttachment(file: File): Promise<ImageAttachment> {
  return new Promise((resolveFile, rejectFile) => {
    const reader = new FileReader()
    reader.onerror = () => rejectFile(new Error(`读取图片失败: ${file.name || '剪贴板图片'}`))
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      const commaIdx = dataUrl.indexOf(',')
      if (commaIdx === -1) {
        rejectFile(new Error('无法解析图片 Base64 数据'))
        return
      }
      const data = dataUrl.slice(commaIdx + 1)
      resolveFile({
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: 'image',
        data,
        mimeType: file.type || 'image/png',
        name: file.name || 'clipboard-image.png',
        sizeBytes: file.size,
      })
    }
    reader.readAsDataURL(file)
  })
}

export function App() {
  const [harnesses, setHarnesses] = useState<Record<HarnessId, HarnessStatus>>(
    () =>
      Object.fromEntries(
        HARNESS_IDS.map((id) => [
          id,
          { id, name: HARNESS_LABELS[id], path: null, version: null, ready: false, agentDir: '', sessionRoot: '' },
        ]),
      ) as Record<HarnessId, HarnessStatus>,
  )
  const [customPaths, setCustomPaths] = useState<Partial<Record<HarnessId, string>>>({})
  const [activeHarness, setActiveHarness] = useState<HarnessId>('pi')
  const [projects, setProjects] = useState<ProjectEntry[]>([])
  const [threads, setThreads] = useState<ThreadEntry[]>([])
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null)
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null)
  const [splitThreadId, setSplitThreadId] = useState<string | null>(null)
  const [timelines, setTimelines] = useState<Record<string, TimelineItem[]>>({})
  const [contextUsages, setContextUsages] = useState<Record<string, ContextUsageInfo & { receivedAt: number }>>({})
  const [catalogs, setCatalogs] = useState<Partial<Record<HarnessId, ModelCatalogResult>>>({})
  const [catalogLoading, setCatalogLoading] = useState<Partial<Record<HarnessId, boolean>>>({})
  const [appearance, setAppearance] = useState(DEFAULT_APPEARANCE)
  const [homeOpen, setHomeOpen] = useState(true)
  const [openThreadIds, setOpenThreadIds] = useState<string[]>([])
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [sidebarForceExpanded, setSidebarForceExpanded] = useState(false)
  const [focusMode, setFocusMode] = useState(false)
  const [splitRatio, setSplitRatio] = useState(0.5)
  const [sidebarWidth, setSidebarWidth] = useState(260)
  const [narrowViewport, setNarrowViewport] = useState(() => isNarrowContainer(window.innerWidth))
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const [sessionPaneWidth, setSessionPaneWidth] = useState(0)
  const [fileDirty, setFileDirty] = useState(false)
  const [unsavedFiles, setUnsavedFiles] = useState<UnsavedFileRef[]>([])
  const [savingQuit, setSavingQuit] = useState(false)
  const [quitPrompt, setQuitPrompt] = useState(false)
  const [studioSection, setStudioSection] = useState<StudioSection | null>(null)
  const [reviewFocus, setReviewFocus] = useState<'primary' | 'secondary'>('primary')
  const [showConversationSearch, setShowConversationSearch] = useState(false)
  const [showSessionManager, setShowSessionManager] = useState(false)
  const [showAgentHub, setShowAgentHub] = useState(false)
  const [showQuickChat, setShowQuickChat] = useState(false)
  const [subagentTranscript, setSubagentTranscript] = useState<{ role: string; description: string; prompt?: string; output: string } | null>(null)
  const [usageSummary, setUsageSummary] = useState<UsageReport['totals'] | null>(null)
  const [usageState, setUsageState] = useState<{ project: string; failed: boolean } | null>(null)
  const [usageDays, setUsageDays] = useState(0)
  const [toast, setToast] = useState<string | null>(null)
  const [customWallpaper, setCustomWallpaper] = useState<CustomWallpaperInfo>(EMPTY_WALLPAPER)
  const [systemPrefersLight, setSystemPrefersLight] = useState(
    () => window.matchMedia?.('(prefers-color-scheme: light)').matches ?? false,
  )
  const [conversation, setConversation] = useState(DEFAULT_CONVERSATION)
  const [defaultProjectTrust, setDefaultProjectTrust] = useState<TrustPreset>('approval')
  const [harnessDefaults, setHarnessDefaults] = useState<Partial<Record<HarnessId, HarnessDefaults>>>({})
  const [cliSessions, setCliSessions] = useState<CliSessionSummary[]>([])
  const [gitSnapshot, setGitSnapshot] = useState<{ cwd: string; status: GitStatusSummary | null } | null>(null)
  const [linkedPrSnapshot, setLinkedPrSnapshot] = useState<{ cwd: string; pr: LinkedPullRequest | null } | null>(null)
  const [highlightedRowIndex, setHighlightedRowIndex] = useState<number | null>(null)
  const [selectedTurn, setSelectedTurn] = useState<{ threadId: string; summaryId: string } | null>(null)
  const [initialPanel] = useState(readPanelPreferences)
  const [showDiffPanel, setShowDiffPanel] = useState(initialPanel.open)
  const [diffPanelTab, setDiffPanelTab] = useState<WorkspacePanelTab>(initialPanel.tab)
  const [panelWidth, setPanelWidth] = useState(initialPanel.width)
  const [panelWidthLimitPx, setPanelWidthLimitPx] = useState(() => panelWidthLimit(window.innerWidth))
  const [panelResizing, setPanelResizing] = useState(false)
  const [terminalDocked, setTerminalDocked] = useState(initialPanel.terminalDocked)
  const [terminalView, setTerminalView] = useState<'local' | 'herdr'>(initialPanel.terminalView)
  const [browserVisited, setBrowserVisited] = useState(initialPanel.open && initialPanel.tab === 'browser')
  const [showPalette, setShowPalette] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [settingsDestination, setSettingsDestination] = useState<SettingsDestination>({ section: 'engines' })
  const [trustProjectId, setTrustProjectId] = useState<string | null>(null)
  const [browserShotBusy, setBrowserShotBusy] = useState(false)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [showForkModal, setShowForkModal] = useState(false)
  const [forkModalTab, setForkModalTab] = useState<'tree' | 'compare'>('tree')
  const [forkHighlightText, setForkHighlightText] = useState<string | null>(null)
  const [forkTree, setForkTree] = useState<SessionTreeSnapshot | null>(null)
  const [forkTreeLoading, setForkTreeLoading] = useState(false)
  const [pendingUiQueue, setPendingUiQueue] = useState<ExtensionUiRequest[]>([])
  const [verificationLabels, setVerificationLabels] = useState<Record<string, string>>({})
  useEffect(() => window.agentui.onStudioVerificationEvent(event => {
    if (event.type !== 'finished') return
    const { threadId, turnId, name, summary } = event.result
    if (!threadId || !turnId) return
    const key = `${threadId}/${turnId}`
    setVerificationLabels(prev => Object.fromEntries([...Object.entries(prev).filter(([id]) => id !== key).slice(-99),
      [key, `${name} · ${summary}`]]))
  }), [])
  const [statusTexts, setStatusTexts] = useState<Record<string, string | null>>({})
  const [disconnectInfos, setDisconnectInfos] = useState<Record<string, RuntimeDisconnectInfo | null>>({})
  const [dismissedDisconnectAt, setDismissedDisconnectAt] = useState<Record<string, number>>({})
  const [showDisconnectDetails, setShowDisconnectDetails] = useState(false)
  const [reconnectingThreadId, setReconnectingThreadId] = useState<string | null>(null)
  const [composerDrafts, setComposerDrafts] = useState(() => new Map<string, ComposerDraft>())
  const activeDraftKey = activeThreadId ?? (activeProjectId ? projectDraftKey(activeProjectId) : null)
  const { text: promptText, images: attachedImages } = readComposerDraft(composerDrafts, activeDraftKey)
  const [composerCursor, setComposerCursor] = useState(0)
  const [previewImage, setPreviewImage] = useState<ImageAttachment | null>(null)
  const [dragOverComposer, setDragOverComposer] = useState(false)
  const [fileSuggestions, setFileSuggestions] = useState<WorkspaceFileEntry[]>([])
  const [fileSuggestionsLoading, setFileSuggestionsLoading] = useState(false)
  const [slashCommands, setSlashCommands] = useState<SlashCommandDescriptor[]>([...BUILTIN_SLASH_COMMANDS])
  const [acSelectedIndex, setAcSelectedIndex] = useState(0)
  const [acDismissedKey, setAcDismissedKey] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [heldSends, setHeldSends] = useState<HeldSend[]>([])
  /** Held snapshots whose re-send is running (for the disabled state of their buttons). */
  const [retryBusy, setRetryBusy] = useState<string[]>([])
  const [draftModel, setDraftModel] = useState<{ harness: HarnessId; value: string } | null>(null)
  const [draftThinking, setDraftThinking] = useState<{ harness: HarnessId; value: ThinkingLevel } | null>(null)

  const timelineScrollRef = useRef<HTMLDivElement | null>(null)
  const mainPaneRef = useRef<HTMLElement | null>(null)
  const stickToBottomRef = useRef(true)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const fileReqIdRef = useRef(0)
  const gitReqIdRef = useRef(0)
  const prReqIdRef = useRef(0)
  const highlightTimerRef = useRef<number | null>(null)
  const catalogRequests = useRef<Partial<Record<HarnessId, number>>>({})
  const settingsReturnFocus = useRef<HTMLElement | null>(null)
  const sendMenuRef = useRef<HTMLDetailsElement>(null)
  const panelDragRef = useRef<{ x: number; width: number } | null>(null)
  const persistedAppearanceRef = useRef(DEFAULT_APPEARANCE)
  const pendingAppearancePatchRef = useRef<Partial<AppearanceSettings>>({})
  const appearanceSaveTimerRef = useRef<number | null>(null)
  const layoutSkipSaveRef = useRef(true)
  const customThemeVarKeys = useRef<string[]>([])
  const toastTimerRef = useRef<number | null>(null)

  const composerDraftsRef = useRef(composerDrafts)
  composerDraftsRef.current = composerDrafts
  const threadsRef = useRef(threads)
  threadsRef.current = threads
  const sendInFlightRef = useRef(new Set<string>())
  /** Held snapshots whose re-send is running; a second click on the same one does nothing. */
  const retryInFlightRef = useRef(new Set<string>())
  /** Projects whose first send is creating its thread right now. */
  const firstSendInFlightRef = useRef(new Set<string>())
  const navEpochRef = useRef(0)

  const updateComposerDraft = useCallback((key: string, update: (draft: ComposerDraft) => Pick<ComposerDraft, 'text' | 'images'>) => {
    setComposerDrafts((drafts) => editComposerDraft(drafts, key, update))
  }, [])

  function setPromptText(text: string | ((previous: string) => string)) {
    if (!activeDraftKey) return
    updateComposerDraft(activeDraftKey, (draft) => ({ text: typeof text === 'string' ? text : text(draft.text), images: draft.images }))
  }

  function setAttachedImages(update: (images: ImageAttachment[]) => ImageAttachment[]) {
    if (!activeDraftKey) return
    updateComposerDraft(activeDraftKey, (draft) => ({ text: draft.text, images: update(draft.images) }))
  }

  const reportError = useCallback((error: unknown) => {
    setActionError(error instanceof Error ? error.message : String(error))
  }, [])

  const selectThread = useCallback((threadId: string) => {
    const thread = threadsRef.current.find((item) => item.id === threadId)
    if (!thread || thread.archived) return
    setActionError(null)
    setHomeOpen(false)
    setShowConversationSearch(false)
    setActiveProjectId(thread.projectId)
    setActiveThreadId(thread.id)
    setOpenThreadIds((ids) => ids.includes(threadId) ? ids : [...ids, threadId].slice(-24))
    const epoch = ++navEpochRef.current
    void window.agentui.setActiveThread(threadId).then((saved) => {
      if (navEpochRef.current !== epoch) return
      setActiveProjectId(saved.activeProjectId)
      setActiveThreadId(saved.activeThreadId)
      if (saved.activeThreadId) setHomeOpen(false)
    }).catch((error: unknown) => {
      if (navEpochRef.current === epoch) reportError(error)
    })
  }, [reportError])

  const pushToast = useCallback((text: string) => {
    setToast(text)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null)
      toastTimerRef.current = null
    }, 2400)
  }, [])

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? null,
    [threads, activeThreadId],
  )
  const splitThread = useMemo(
    () => (splitThreadId && splitThreadId !== activeThreadId ? threads.find((t) => t.id === splitThreadId && !t.archived) ?? null : null),
    [threads, splitThreadId, activeThreadId],
  )
  const splitTimeline = (splitThread && timelines[splitThread.id]) || EMPTY_TIMELINE
  const pendingForSplit = useMemo(
    () => (splitThread ? pendingUiQueue.filter((req) => req.threadId === splitThread.id) : []),
    [pendingUiQueue, splitThread],
  )
  const canSplit = threads.some((t) => !t.archived && t.id !== activeThreadId)

  function toggleSplitView() {
    if (splitThread) {
      setSplitThreadId(null)
      return
    }
    const candidate = threads.find((t) => !t.archived && t.id !== activeThreadId)
    if (candidate) setSplitThreadId(candidate.id)
  }

  function openInSplit(threadId: string) {
    if (threadId === activeThreadId) return
    setSplitThreadId(threadId)
  }

  function swapSplitThreads() {
    if (!splitThread) return
    const prevPrimary = activeThreadId
    const nextPrimary = splitThread.id
    selectThread(nextPrimary)
    setSplitThreadId(prevPrimary && prevPrimary !== nextPrimary ? prevPrimary : null)
  }

  function promoteSplitThread() {
    if (!splitThread) return
    const target = splitThread.id
    setSplitThreadId(null)
    selectThread(target)
  }

  const activeProject = useMemo(
    () => projects.find((p) => p.id === (activeThread?.projectId ?? activeProjectId)) ?? null,
    [projects, activeThread, activeProjectId],
  )
  const effectiveHarness: HarnessId = activeThread?.harness ?? activeHarness
  const effectiveCwd = activeThread?.cwd ?? activeProject?.path ?? null
  const activeCatalog = catalogs[effectiveHarness]
  const newSessionDefaults = harnessDefaults[effectiveHarness]
  const selectedDraftModel = draftModel?.harness === effectiveHarness ? draftModel.value : undefined
  const selectedDraftThinking = draftThinking?.harness === effectiveHarness ? draftThinking.value : undefined
  const activeTimeline = (activeThread && timelines[activeThread.id]) || EMPTY_TIMELINE
  const lastUserItem = useMemo(() => {
    for (let i = activeTimeline.length - 1; i >= 0; i--) {
      const item = activeTimeline[i]
      if (item?.role === 'user' && !item.id.startsWith('opt-')) return item
    }
    return null
  }, [activeTimeline])
  const turnEntries = useMemo(() => buildTurnNavEntries(activeTimeline), [activeTimeline])
  const gitStatus = gitSnapshot?.cwd === effectiveCwd ? gitSnapshot.status : null
  const linkedPr = linkedPrSnapshot?.cwd === effectiveCwd ? linkedPrSnapshot.pr : null
  const pendingForThread = pendingUiQueue.filter((request) => request.threadId === activeThreadId)
  const activePendingUi = pendingForThread[0]

  // Virtualized timeline: only visible items are mounted; heights are measured
  // dynamically so streaming growth and long tool outputs stay smooth.
  const timelineVirtualizer = useVirtualizer({
    count: activeTimeline.length,
    getScrollElement: () => timelineScrollRef.current,
    estimateSize: () => 140,
    overscan: 6,
    getItemKey: (index) => activeTimeline[index]?.id ?? index,
  })
  const isStreaming =
    activeThread?.status === 'streaming' ||
    activeThread?.status === 'starting' ||
    activeThread?.status === 'compacting' ||
    activeThread?.status === 'waiting_ui' || Boolean(activePendingUi)

  const activeTrigger = useMemo(
    () => detectComposerTrigger(promptText, composerCursor),
    [promptText, composerCursor],
  )
  const triggerKey = activeTrigger ? `${activeTrigger.kind}:${activeTrigger.start}:${activeTrigger.query}` : null
  const showAutocomplete = Boolean(activeTrigger && triggerKey !== acDismissedKey)
  const filteredSlashCommands = useMemo(
    () => (activeTrigger?.kind === 'slash' ? filterSlashCommands(slashCommands, activeTrigger.query) : []),
    [slashCommands, activeTrigger],
  )
  const sessionSuggestions = useMemo(
    () => (activeTrigger?.kind === 'session' ? filterSessionMentions(threads, activeTrigger.query, activeThreadId) : []),
    [activeTrigger?.kind, activeTrigger?.query, threads, activeThreadId],
  )
  const activeAcCount = activeTrigger?.kind === 'file'
    ? fileSuggestions.length
    : activeTrigger?.kind === 'session'
      ? sessionSuggestions.length
      : filteredSlashCommands.length

  const refreshGit = useCallback(async (cwd?: string) => {
    const requestId = ++gitReqIdRef.current
    if (!cwd) {
      setGitSnapshot(null)
      return
    }
    const status = await window.agentui.gitGetStatus(cwd).catch(() => null)
    if (requestId === gitReqIdRef.current) setGitSnapshot({ cwd, status })
  }, [])

  const refreshLinkedPr = useCallback(async (cwd?: string, refresh = false) => {
    const requestId = ++prReqIdRef.current
    if (!cwd) {
      setLinkedPrSnapshot(null)
      return
    }
    const pr = await window.agentui.gitGetLinkedPr(cwd, refresh).catch(() => null)
    if (requestId === prReqIdRef.current) setLinkedPrSnapshot({ cwd, pr })
  }, [])

  useEffect(() => {
    if (!effectiveCwd || !gitStatus?.isRepo || !gitStatus.ghAvailable) {
      setLinkedPrSnapshot(effectiveCwd ? { cwd: effectiveCwd, pr: null } : null)
      return
    }
    void refreshLinkedPr(effectiveCwd, false)
  }, [effectiveCwd, gitStatus?.isRepo, gitStatus?.branch, gitStatus?.ghAvailable, refreshLinkedPr])

  const jumpToTimelineIndex = useCallback(
    (index: number) => {
      stickToBottomRef.current = false
      timelineVirtualizer.scrollToIndex(index, { align: 'start' })
      setHighlightedRowIndex(index)
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedRowIndex(null)
        highlightTimerRef.current = null
      }, 1_400)
    },
    [timelineVirtualizer],
  )

  useEffect(() => {
    try {
      localStorage.setItem(PANEL_PREFS_KEY, JSON.stringify({ tab: diffPanelTab, width: panelWidth, open: showDiffPanel, terminalDocked, terminalView }))
    } catch { /* Window preferences are optional. */ }
  }, [diffPanelTab, panelWidth, showDiffPanel, terminalDocked, terminalView])

  useEffect(() => {
    function resize() { setPanelWidthLimitPx(panelWidthLimit(window.innerWidth)) }
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  useEffect(() => {
    if (showDiffPanel && diffPanelTab === 'browser') setBrowserVisited(true)
  }, [showDiffPanel, diffPanelTab])

  useEffect(() => {
    function closeSendMenu(event: PointerEvent) {
      const menu = sendMenuRef.current
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false
    }
    document.addEventListener('pointerdown', closeSendMenu)
    return () => document.removeEventListener('pointerdown', closeSendMenu)
  }, [])

  const loadModelCatalog = useCallback(async (harness: HarnessId, refresh = false) => {
    const request = (catalogRequests.current[harness] ?? 0) + 1
    catalogRequests.current[harness] = request
    setCatalogLoading((prev) => ({ ...prev, [harness]: true }))
    const res = await window.agentui.getModelCatalog(harness, refresh).catch((err: unknown): ModelCatalogResult => ({
      harness, models: [], warning: String(err), fetchedAt: Date.now(),
    }))
    if (catalogRequests.current[harness] === request) {
      setCatalogs((prev) => ({ ...prev, [harness]: res }))
      setCatalogLoading((prev) => ({ ...prev, [harness]: false }))
    }
  }, [])

  useEffect(() => {
    void (async () => {
      const [state, hStatuses, wallpaperInfo] = await Promise.all([
        window.agentui.getState(),
        window.agentui.discoverHarnesses(false),
        window.agentui.getCustomWallpaper().catch(() => EMPTY_WALLPAPER),
      ])
      setProjects(state.projects)
      setThreads(state.threads)
      setCustomPaths(state.customBinaryPaths)
      persistedAppearanceRef.current = state.appearance
      setAppearance(state.appearance)
      setCustomWallpaper(wallpaperInfo)
      setConversation(state.conversation)
      setDefaultProjectTrust(state.defaultProjectTrust)
      setHarnessDefaults(state.harnessDefaults)
      setActiveHarness(state.activeHarness)
      setActiveProjectId(state.activeProjectId)
      setActiveThreadId(state.activeThreadId)
      setHomeOpen(!state.activeThreadId)
      setHarnesses(hStatuses)

      const firstReady = HARNESS_IDS.find((id) => hStatuses[id]?.ready)
      if (!hStatuses[state.activeHarness]?.ready && firstReady) {
        setActiveHarness(firstReady)
        void window.agentui.setActiveHarness(firstReady)
      }
      for (const id of HARNESS_IDS) {
        if (hStatuses[id]?.ready) void loadModelCatalog(id, false)
      }
    })()
  }, [loadModelCatalog])

  useEffect(() => {
    if (activeThread && !timelines[activeThread.id]) {
      const targetId = activeThread.id
      void window.agentui.getThreadTimeline(targetId).then((items) => {
        setTimelines((prev) => ((prev[targetId]?.length ?? 0) > 0 ? prev : { ...prev, [targetId]: items }))
      })
    }
  }, [activeThread?.id])

  useEffect(() => {
    if (splitThread && !timelines[splitThread.id]) {
      const targetId = splitThread.id
      void window.agentui.getThreadTimeline(targetId).then((items) => {
        setTimelines((prev) => ((prev[targetId]?.length ?? 0) > 0 ? prev : { ...prev, [targetId]: items }))
      })
    }
  }, [splitThread?.id])

  useEffect(() => {
    void refreshGit(effectiveCwd ?? undefined)
  }, [effectiveCwd, refreshGit])

  useEffect(() => {
    const unsubEvent = window.agentui.onThreadEvent(({ threadId, event }) => {
      setTimelines((prev) => ({
        ...prev,
        [threadId]: applyRpcEventToTimeline(prev[threadId] ?? [], event),
      }))
      const type = String(event.type ?? '')
      if (type === 'runtime_exit') {
        setPendingUiQueue((prev) => pruneUiRequestsForThread(prev, threadId))
      }
      if ((type === 'tool_execution_end' || type === 'agent_end' || type === 'agent_settled') && threadId === activeThreadId) {
        if (activeThread?.cwd) void refreshGit(activeThread.cwd)
      }
    })

    const unsubStatus = window.agentui.onThreadStatus((update) => {
      setThreads((prev) =>
        prev.map((t) =>
          t.id === update.threadId
            ? {
                ...t,
                status: update.status,
                title: update.title ?? t.title,
                sessionPath: update.sessionPath !== undefined ? update.sessionPath : t.sessionPath,
                lastError: update.lastError !== undefined ? update.lastError : t.lastError,
                modelProvider: update.modelProvider !== undefined ? update.modelProvider : t.modelProvider,
                modelId: update.modelId !== undefined ? update.modelId : t.modelId,
                thinkingLevel: update.thinkingLevel ?? t.thinkingLevel,
                taskStartedAt: update.taskStartedAt === undefined ? t.taskStartedAt : update.taskStartedAt,
                lastTurnOutcome: update.lastTurnOutcome === undefined ? t.lastTurnOutcome : update.lastTurnOutcome,
                lastTurnEndedAt: update.lastTurnOutcome?.endedAt ?? t.lastTurnEndedAt,
                updatedAt: update.updatedAt ?? t.updatedAt,
              }
            : t,
        ),
      )
      if (update.contextUsage) {
        const receivedAt = Date.now()
        setContextUsages((prev) => ({ ...prev, [update.threadId]: { ...update.contextUsage!, receivedAt } }))
      } else if (update.status === 'compacting' || update.status === 'starting' ||
        (update.modelId !== undefined && threadsRef.current.find(t => t.id === update.threadId)?.modelId !== update.modelId)) {
        setContextUsages((prev) => {
          const next = { ...prev }
          delete next[update.threadId]
          return next
        })
      }
      if (update.statusText !== undefined) {
        setStatusTexts((prev) => ({ ...prev, [update.threadId]: update.statusText ?? null }))
      }
      if (update.disconnectInfo !== undefined) {
        setDisconnectInfos((prev) => ({ ...prev, [update.threadId]: update.disconnectInfo ?? null }))
        if (update.disconnectInfo === null) {
          setDismissedDisconnectAt((prev) => {
            if (!(update.threadId in prev)) return prev
            const copy = { ...prev }
            delete copy[update.threadId]
            return copy
          })
        }
      }
    })

    const unsubUi = window.agentui.onExtensionUiRequest((req) => {
      setPendingUiQueue((prev) => (req.dismissed ? dequeueUiRequest(prev, req.id) : enqueueUiRequest(prev, req)))
    })

    const unsubFocus = window.agentui.onFocusThread((threadId) => selectThread(threadId))
    const unsubQuickChat = window.agentui.onQuickChat(() => setShowQuickChat(true))

    return () => {
      unsubEvent()
      unsubStatus()
      unsubUi()
      unsubFocus()
      unsubQuickChat()
    }
  }, [activeThreadId, activeThread?.cwd, refreshGit, selectThread])

  useEffect(() => {
    setShowDisconnectDetails(false)
  }, [activeThreadId])

  // 独立浏览器「分享到会话」：内容填入目标会话的输入框，由用户确认后发送
  useEffect(() => {
    return window.agentui.onShareToComposer((event: ShareToComposerEvent) => {
      selectThread(event.threadId)
      const attachSharedImage = (): boolean => {
        if (!event.imageData || !event.mimeType) return false
        if ((composerDraftsRef.current.get(event.threadId)?.images.length ?? 0) >= MAX_IMAGES_PER_PROMPT) {
          setActionError(`分享失败：单条消息最多附加 ${MAX_IMAGES_PER_PROMPT} 张图片`)
          return false
        }
        const sizeBytes = Math.floor(event.imageData.length * 0.75) - (event.imageData.match(/=+$/)?.[0].length ?? 0)
        if (sizeBytes > MAX_IMAGE_BYTES) {
          setActionError('分享失败：截图超过 10MB 限制')
          return false
        }
        const stamp = new Date().toLocaleTimeString().replace(/:/g, '')
        const shared: ImageAttachment = {
          id: `share-${crypto.randomUUID()}`,
          type: 'image' as const,
          data: event.imageData,
          mimeType: event.mimeType,
          name: event.kind === 'annotation' ? `element-${stamp}.png` : `shared-${stamp}.png`,
          sizeBytes,
        }
        updateComposerDraft(event.threadId, (draft) => ({
          ...draft,
          images: [...draft.images, shared].slice(0, MAX_IMAGES_PER_PROMPT),
        }))
        return true
      }

      if (event.kind === 'image') {
        attachSharedImage()
        return
      }

      if (event.kind === 'annotation') {
        attachSharedImage()
        const text = (event.text ?? '').trim()
        if (text) {
          updateComposerDraft(event.threadId, (draft) => ({
            ...draft,
            text: draft.text ? `${draft.text}\n\n${text}` : text,
          }))
        }
        requestAnimationFrame(() => {
          const end = composerRef.current?.value.length ?? 0
          setComposerCursor(end)
          composerRef.current?.setSelectionRange(end, end)
          composerRef.current?.focus()
        })
        return
      }

      const text = event.kind === 'link'
        ? `[${event.title || event.url}](${event.url})`
        : `${event.text ?? ''}\n\n（来自网页：${event.fromUrl ?? ''}）`
      updateComposerDraft(event.threadId, (draft) => ({ ...draft, text: draft.text ? `${draft.text}\n\n${text}` : text }))
      requestAnimationFrame(() => {
        const end = composerRef.current?.value.length ?? 0
        setComposerCursor(end)
        composerRef.current?.setSelectionRange(end, end)
        composerRef.current?.focus()
      })
    })
  }, [composerDrafts, selectThread, updateComposerDraft])

  useEffect(() => {
    if (!activeThread) {
      setSlashCommands([...BUILTIN_SLASH_COMMANDS])
      return
    }
    let cancelled = false
    void window.agentui
      .getThreadCommands(activeThread.id)
      .then((cmds) => {
        if (!cancelled && cmds.length > 0) setSlashCommands(cmds)
      })
      .catch(() => {
        if (!cancelled) setSlashCommands([...BUILTIN_SLASH_COMMANDS])
      })
    return () => {
      cancelled = true
    }
  }, [activeThread?.id, activeThread?.status])

  useEffect(() => {
    setAcSelectedIndex(0)
  }, [triggerKey])

  useEffect(() => {
    if (!showAutocomplete || activeTrigger?.kind !== 'file' || !effectiveCwd) {
      if (activeTrigger?.kind !== 'file') setFileSuggestions([])
      setFileSuggestionsLoading(false)
      return
    }
    const reqId = (fileReqIdRef.current += 1)
    setFileSuggestionsLoading(true)
    const timer = setTimeout(() => {
      void window.agentui
        .listWorkspaceFiles(effectiveCwd, activeTrigger.query)
        .then((list) => {
          if (fileReqIdRef.current === reqId) {
            setFileSuggestions(list)
            setFileSuggestionsLoading(false)
          }
        })
        .catch(() => {
          if (fileReqIdRef.current === reqId) {
            setFileSuggestions([])
            setFileSuggestionsLoading(false)
          }
        })
    }, 60)
    return () => clearTimeout(timer)
  }, [showAutocomplete, activeTrigger?.kind, activeTrigger?.query, effectiveCwd])

  useEffect(() => {
    stickToBottomRef.current = true
  }, [activeThreadId])

  useEffect(() => {
    if (showSettings || !stickToBottomRef.current) return
    const el = timelineScrollRef.current
    if (!el) return
    const raf = requestAnimationFrame(() => {
      if (stickToBottomRef.current) el.scrollTop = el.scrollHeight
    })
    return () => cancelAnimationFrame(raf)
  }, [activeTimeline, activeThreadId, activePendingUi?.id, showSettings])

  async function handleAddProject() {
    setActionError(null)
    const dir = await window.agentui.pickDirectory()
    if (!dir) return
    try {
      const proj = await window.agentui.addProject(dir)
      setProjects((prev) => (prev.some((p) => p.id === proj.id) ? prev : [...prev, proj]))
      setActiveProjectId(proj.id)
      const created = await window.agentui.createThread({ projectId: proj.id, harness: activeHarness })
      setThreads((prev) => [created, ...prev])
      setHomeOpen(false)
      setOpenThreadIds((ids) => ids.includes(created.id) ? ids : [...ids, created.id].slice(-24))
      setActiveThreadId(created.id)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleNewThread(projectId: string, harness: HarnessId, cwdOverride?: string, worktreeBranch?: string) {
    setActionError(null)
    try {
      const created = await window.agentui.createThread({
        projectId,
        harness,
        cwd: cwdOverride,
        worktreeBranch,
      })
      setThreads((prev) => [created, ...prev])
      setHomeOpen(false)
      setOpenThreadIds((ids) => ids.includes(created.id) ? ids : [...ids, created.id].slice(-24))
      setActiveThreadId(created.id)
      setActiveProjectId(projectId)
      setActiveHarness(harness)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleSwitchComposerHarness(nextHarness: HarnessId) {
    if (nextHarness === effectiveHarness) return
    setActiveHarness(nextHarness)
    void window.agentui.setActiveHarness(nextHarness)
    if (!catalogs[nextHarness]) void loadModelCatalog(nextHarness, false)

    if (!activeProject) return
    if (
      activeThread &&
      activeThread.status === 'idle' &&
      !activeThread.sessionPath &&
      (timelines[activeThread.id]?.length ?? 0) === 0
    ) {
      try {
        const updated = await window.agentui.updateThreadMeta(activeThread.id, { harness: nextHarness })
        setThreads((prev) => prev.map((t) => (t.id === updated.id ? updated : t)))
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
      return
    }
    // Bind a fresh session cleanly to the selected engine without interrupting running threads
    await handleNewThread(
      activeProject.id,
      nextHarness,
      activeThread?.cwd ?? activeProject.path,
      activeThread?.worktreeBranch ?? undefined,
    )
  }

  function openSettings(destination?: SettingsDestination) {
    if (!showSettings) settingsReturnFocus.current = document.activeElement as HTMLElement | null
    if (destination) setSettingsDestination(destination)
    setShowShortcuts(false)
    setShowSettings(true)
  }

  async function openBrowserWindow() {
    try {
      await window.agentui.browserWindowShow()
    } catch (err) {
      reportError(err)
    }
  }

  /** 技能页「插入输入框」：写入 Composer 并回到工作台。 */
  function insertToComposer(text: string) {
    setPromptText((prev) => (prev ? `${prev}${text} ` : `${text} `))
    setShowSettings(false)
    requestAnimationFrame(() => {
      const end = composerRef.current?.value.length ?? 0
      setComposerCursor(end)
      composerRef.current?.setSelectionRange(end, end)
      composerRef.current?.focus()
    })
  }

  /** Diff 逐行批注回贴：按段落追加到当前会话输入框并聚焦。 */
  function appendBlockToComposer(block: string) {
    setPromptText((prev) => {
      const base = prev.trimEnd()
      return base ? `${base}\n\n${block}\n` : `${block}\n`
    })
    requestAnimationFrame(() => {
      const end = composerRef.current?.value.length ?? 0
      setComposerCursor(end)
      composerRef.current?.setSelectionRange(end, end)
      composerRef.current?.focus()
    })
  }

  function closeSettings() {
    setShowSettings(false)
    requestAnimationFrame(() => {
      const previous = settingsReturnFocus.current
      if (previous?.isConnected && previous !== document.body) previous.focus()
      else composerRef.current?.focus()
    })
  }

  const resolvedTheme = resolveThemeMode(appearance.theme, systemPrefersLight)
  const hasCustomWallpaper =
    appearance.wallpaperMode === 'custom' && customWallpaper.exists && Boolean(customWallpaper.dataUrl)
  const hasActiveWallpaper = appearance.wallpaperMode === 'preset' || hasCustomWallpaper
  const activeWallpaperGradient = useMemo(() => {
    if (appearance.wallpaperMode !== 'preset') return undefined
    const meta = getWallpaperPreset(appearance.wallpaperPreset)
    return resolvedTheme === 'light' ? meta.lightGradient : meta.darkGradient
  }, [appearance.wallpaperMode, appearance.wallpaperPreset, resolvedTheme])
  const glassCssVars = useMemo(
    () => computeGlassCssVars(appearance, hasActiveWallpaper),
    [appearance, hasActiveWallpaper],
  )

  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: light)')
    if (!mq) return
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersLight(e.matches)
    setSystemPrefersLight(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    const root = document.documentElement
    root.dataset.themeMode = resolvedTheme
    root.dataset.density = appearance.density
    root.dataset.uiFont = String(appearance.uiFontSize)
    root.dataset.corners = appearance.cornerStyle
    const custom = appearance.customThemes.find((theme) => theme.id === appearance.activeCustomThemeId) ?? null
    const previous = customThemeVarKeys.current
    if (!custom) {
      root.dataset.themePreset = appearance.themePreset
      for (const key of previous) root.style.removeProperty(key)
      customThemeVarKeys.current = []
      return
    }
    try {
      const vars = deriveCustomThemeCssVars(custom, resolvedTheme)
      root.dataset.themePreset = 'custom'
      for (const key of previous) {
        if (!(key in vars)) root.style.removeProperty(key)
      }
      for (const [key, value] of Object.entries(vars)) root.style.setProperty(key, value)
      customThemeVarKeys.current = Object.keys(vars)
    } catch {
      root.dataset.themePreset = appearance.themePreset
    }
  }, [
    resolvedTheme,
    appearance.themePreset,
    appearance.density,
    appearance.uiFontSize,
    appearance.cornerStyle,
    appearance.customThemes,
    appearance.activeCustomThemeId,
  ])

  useEffect(() => {
    const apply = () => {
      const width = window.innerWidth
      const narrow = isNarrowContainer(width)
      setViewportWidth(width)
      setNarrowViewport(narrow)
      if (!narrow) setSidebarForceExpanded(false)
    }
    apply()
    window.addEventListener('resize', apply)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(apply)
    observer?.observe(document.documentElement)
    return () => {
      window.removeEventListener('resize', apply)
      observer?.disconnect()
    }
  }, [])

  useEffect(() => {
    void window.agentui.setUnsavedEdits(unsavedFiles).catch(() => undefined)
  }, [unsavedFiles])

  useEffect(() => window.agentui.onConfirmQuit((files) => {
    setUnsavedFiles(mergeUnsavedFiles(files ?? []))
    setQuitPrompt(true)
  }), [])

  useEffect(() => window.agentui.onAppearance((next) => {
    persistedAppearanceRef.current = next
    setAppearance(next)
  }), [])

  const layoutOwnerRef = useRef<string | null | undefined>(undefined)
  const layoutSnapshotRef = useRef<ProjectWorkspaceLayout | null>(null)

  useEffect(() => {
    const previousOwner = layoutOwnerRef.current
    if (previousOwner !== undefined && previousOwner !== activeProjectId && (!previousOwner || projects.some(p => p.id === previousOwner)) && layoutSnapshotRef.current) {
      try { saveProjectLayout(previousOwner, layoutSnapshotRef.current, window.localStorage) } catch { /* optional */ }
    }
    const layout = loadProjectLayout(activeProjectId, window.localStorage)
    const ids = filterProjectTabs(layout.openThreadIds, threadsRef.current, activeProjectId)
    const selected = activeThreadId ? threadsRef.current.find((thread) => thread.id === activeThreadId) : undefined
    if (selected && selected.projectId === activeProjectId && !selected.archived && !ids.includes(selected.id)) ids.push(selected.id)
    const nextLayout = { ...layout, openThreadIds: ids }
    layoutSnapshotRef.current = nextLayout
    layoutOwnerRef.current = activeProjectId
    layoutSkipSaveRef.current = true
    setOpenThreadIds(ids)
    setSidebarCollapsed(layout.sidebarCollapsed)
    setFocusMode(layout.focusMode)
    setSplitRatio(layout.splitRatio)
    setSidebarWidth(layout.sidebarWidth)
    setPanelWidth(layout.panelWidth)
    setShowDiffPanel(layout.panelOpen)
    setTerminalDocked(layout.terminalDocked)
    if (WORKSPACE_TABS.some(([tab]) => tab === layout.panelTab)) setDiffPanelTab(layout.panelTab)
  }, [activeProjectId])

  useEffect(() => {
    const snapshot: ProjectWorkspaceLayout = {
      sidebarWidth,
      sidebarCollapsed,
      focusMode,
      splitRatio,
      openThreadIds: filterProjectTabs(openThreadIds, threadsRef.current, activeProjectId),
      panelOpen: showDiffPanel,
      panelWidth,
      panelTab: diffPanelTab,
      terminalDocked,
    }
    if (layoutOwnerRef.current === activeProjectId) layoutSnapshotRef.current = snapshot
    if (layoutSkipSaveRef.current) {
      layoutSkipSaveRef.current = false
      return
    }
    if (layoutOwnerRef.current !== activeProjectId) return
    try {
      saveProjectLayout(activeProjectId, snapshot, window.localStorage)
    } catch { /* Layout preferences are optional. */ }
  }, [
    activeProjectId,
    sidebarWidth,
    sidebarCollapsed,
    focusMode,
    splitRatio,
    openThreadIds,
    showDiffPanel,
    panelWidth,
    diffPanelTab,
    terminalDocked,
  ])

  const flushPendingAppearance = useCallback(async () => {
    if (appearanceSaveTimerRef.current !== null) {
      window.clearTimeout(appearanceSaveTimerRef.current)
      appearanceSaveTimerRef.current = null
    }
    const patch = pendingAppearancePatchRef.current
    if (Object.keys(patch).length === 0) return
    pendingAppearancePatchRef.current = {}
    const saved = await window.agentui.setAppearance(patch)
    persistedAppearanceRef.current = saved
    if (Object.keys(pendingAppearancePatchRef.current).length === 0) {
      setAppearance(saved)
    }
  }, [])

  useEffect(() => {
    const onBeforeUnload = () => {
      if (appearanceSaveTimerRef.current !== null) {
        window.clearTimeout(appearanceSaveTimerRef.current)
        appearanceSaveTimerRef.current = null
      }
      const patch = pendingAppearancePatchRef.current
      if (Object.keys(patch).length > 0) {
        pendingAppearancePatchRef.current = {}
        void window.agentui.setAppearance(patch).catch(() => undefined)
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      onBeforeUnload()
    }
  }, [])

  function previewAppearance(patch: Partial<AppearanceSettings>) {
    setAppearance((prev) => ({ ...prev, ...patch }))
    pendingAppearancePatchRef.current = { ...pendingAppearancePatchRef.current, ...patch }
    if (appearanceSaveTimerRef.current !== null) {
      window.clearTimeout(appearanceSaveTimerRef.current)
    }
    appearanceSaveTimerRef.current = window.setTimeout(() => {
      appearanceSaveTimerRef.current = null
      void flushPendingAppearance().catch((err) => {
        setAppearance(persistedAppearanceRef.current)
        reportError(err)
      })
    }, 140)
  }

  async function saveAppearance(patch: Partial<AppearanceSettings>) {
    if (appearanceSaveTimerRef.current !== null) {
      window.clearTimeout(appearanceSaveTimerRef.current)
      appearanceSaveTimerRef.current = null
    }
    const mergedPatch = { ...pendingAppearancePatchRef.current, ...patch }
    pendingAppearancePatchRef.current = {}
    setAppearance((prev) => ({ ...prev, ...mergedPatch }))
    try {
      const saved = await window.agentui.setAppearance(mergedPatch)
      persistedAppearanceRef.current = saved
      setAppearance({ ...saved, ...pendingAppearancePatchRef.current })
    } catch (err) {
      setAppearance(persistedAppearanceRef.current)
      throw err
    }
  }

  async function handlePickWallpaper() {
    const picked = await window.agentui.pickCustomWallpaper()
    if (!picked) return
    setCustomWallpaper(picked)
    if (appearance.wallpaperMode !== 'custom') {
      await saveAppearance({ wallpaperMode: 'custom' })
    }
  }

  async function handleUploadWallpaperFile(file: File) {
    if (file.size > MAX_WALLPAPER_BYTES) {
      throw new Error(`壁纸图片超过 ${Math.round(MAX_WALLPAPER_BYTES / (1024 * 1024))} MB 上限`)
    }
    const dataBase64 = await new Promise<string>((resolveData, rejectData) => {
      const reader = new FileReader()
      reader.onerror = () => rejectData(new Error('读取壁纸图片失败'))
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : ''
        const comma = result.indexOf(',')
        if (comma === -1) {
          rejectData(new Error('无法解析壁纸图片数据'))
          return
        }
        resolveData(result.slice(comma + 1))
      }
      reader.readAsDataURL(file)
    })
    const saved = await window.agentui.setCustomWallpaperData({
      dataBase64,
      mimeType: file.type || 'image/png',
      fileName: file.name,
    })
    setCustomWallpaper(saved)
    if (appearance.wallpaperMode !== 'custom') {
      await saveAppearance({ wallpaperMode: 'custom' })
    }
  }

  async function handleClearWallpaper() {
    await window.agentui.clearCustomWallpaper()
    setCustomWallpaper(EMPTY_WALLPAPER)
    if (appearance.wallpaperMode === 'custom') {
      await saveAppearance({ wallpaperMode: 'none' })
    }
  }

  async function saveConversation(patch: Partial<ConversationSettings>) {
    setConversation(await window.agentui.setConversationSettings(patch))
  }

  async function saveDefaultProjectTrust(preset: TrustPreset) {
    setDefaultProjectTrust(await window.agentui.setDefaultProjectTrust(preset))
  }

  async function saveHarnessDefaults(harness: HarnessId, defaults: HarnessDefaults) {
    const saved = await window.agentui.setHarnessDefaults(harness, defaults)
    setHarnessDefaults((prev) => ({ ...prev, [harness]: saved }))
  }

  async function refreshHarnessSettings() {
    const next = await window.agentui.discoverHarnesses(true)
    setHarnesses(next)
    for (const harness of HARNESS_IDS) void loadModelCatalog(harness, true)
  }

  async function saveEnginePath(harness: HarnessId, path: string | null) {
    const next = await window.agentui.setCustomBinaryPath(harness, path)
    setHarnesses(next)
    setCustomPaths((prev) => {
      const copy = { ...prev }
      if (path) copy[harness] = path
      else delete copy[harness]
      return copy
    })
    setCatalogs((prev) => ({ ...prev, [harness]: undefined }))
    void loadModelCatalog(harness, true)
  }

  function startDraft(projectId = activeProject?.id ?? activeProjectId, forceBlank = false) {
    const id = projectId
    if (!id) {
      void handleAddProject()
      return
    }
    const key = projectDraftKey(id)
    const existing = composerDraftsRef.current.get(key)
    const onBlankPage = !homeOpen && activeThreadId === null && activeProjectId === id
    if (!forceBlank && onBlankPage && existing && (existing.text || existing.images.length)) {
      if (!window.confirm('当前项目已有未发送草稿。放弃它并新建空白草稿？')) return
      forceBlank = true
    }
    setActionError(null)
    ++navEpochRef.current
    setShowDisconnectDetails(false)
    setHomeOpen(false)
    setActiveThreadId(null)
    setActiveProjectId(id)
    if (activeThread && activeHarness !== effectiveHarness) {
      setActiveHarness(effectiveHarness)
      void window.agentui.setActiveHarness(effectiveHarness).catch(reportError)
    }
    if (forceBlank) setComposerDrafts((prev) => blankProjectDraft(prev, id))
    setComposerCursor(0)
    setDraftModel(null)
    setDraftThinking(null)
    void window.agentui.setActiveThread(null).catch(reportError)
    void window.agentui.setActiveProject(id).catch(reportError)
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  function openHome() {
    ++navEpochRef.current
    setActionError(null)
    setShowConversationSearch(false)
    setHomeOpen(true)
    setActiveThreadId(null)
    void window.agentui.setActiveThread(null).catch(reportError)
  }

  function forgetSessions(removed: Set<string>, projectId?: string) {
    setSplitThreadId(current => current && removed.has(current) ? null : current)
    setOpenThreadIds(ids => ids.filter(id => !removed.has(id)))
    setComposerDrafts(drafts => new Map([...drafts].filter(([key]) =>
      !removed.has(key) && (!projectId || key !== projectDraftKey(projectId)))))
    setHeldSends(held => held.filter(item => (!item.targetThreadId || !removed.has(item.targetThreadId)) &&
      (!projectId || item.projectId !== projectId)))
    setPendingUiQueue(queue => queue.filter(item => !removed.has(item.threadId)))
    setTimelines(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => !removed.has(id))))
  }

  async function deleteSession(id: string) {
    const epoch = navEpochRef.current
    const nav = await window.agentui.deleteThread(id)
    setThreads(prev => prev.filter(t => t.id !== id))
    forgetSessions(new Set([id]))
    if (epoch === navEpochRef.current && activeThreadId === id) {
      if (nav.activeThreadId) selectThread(nav.activeThreadId)
      else openHome()
    }
  }

  function closeSessionTab(threadId: string) {
    const ids = openThreadIds.filter((id) => id !== threadId)
    setOpenThreadIds(ids)
    if (splitThreadId === threadId) setSplitThreadId(null)
    if (activeThreadId !== threadId) return
    const index = openThreadIds.indexOf(threadId)
    const neighbor = ids[Math.min(index, ids.length - 1)] ?? null
    if (neighbor) selectThread(neighbor)
    else openHome()
  }

  function cycleOpenSession(direction: 1 | -1) {
    const ids = openThreadIds.filter((id) => threads.some((thread) => thread.id === id && !thread.archived))
    if (!ids.length) {
      openHome()
      return
    }
    const index = activeThreadId ? ids.indexOf(activeThreadId) : -1
    const next = ids[(index + direction + ids.length) % ids.length]
    if (next) selectThread(next)
  }

  async function exportSession(threadId: string, format: SessionExportFormat = 'markdown') {
    const thread = threads.find((item) => item.id === threadId)
    if (!thread) return
    const items = timelines[threadId] ?? await window.agentui.getThreadTimeline(threadId)
    const projectName = projects.find((project) => project.id === thread.projectId)?.name ?? null
    const text = exportTimeline({
      title: thread.title,
      harness: HARNESS_LABELS[thread.harness],
      projectName,
      items,
    }, format)
    const blob = new Blob([text], { type: format === 'html' ? 'text/html;charset=utf-8' : 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = sessionExportFileName(thread.title, format)
    anchor.click()
    URL.revokeObjectURL(url)
    pushToast(format === 'html' ? '已导出 HTML' : '已导出 Markdown')
  }

  function startSidebarResize(event: React.PointerEvent<HTMLDivElement>) {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidebarWidth
    const move = (ev: PointerEvent) => {
      setSidebarWidth(Math.min(420, Math.max(200, startWidth + ev.clientX - startX)))
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  function startSplitResize(event: React.PointerEvent<HTMLDivElement>) {
    const parent = event.currentTarget.parentElement
    if (!parent) return
    event.preventDefault()
    const rect = parent.getBoundingClientRect()
    const move = (ev: PointerEvent) => {
      if (rect.width <= 0) return
      setSplitRatio(Math.min(0.7, Math.max(0.3, (ev.clientX - rect.left) / rect.width)))
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  async function saveProjectTrust(projectId: string, preset: TrustPreset) {
    const updated = await window.agentui.setProjectTrust(projectId, preset)
    setProjects((prev) => prev.map((project) => project.id === updated.id ? updated : project))
  }

  async function saveProjectRules(projectId: string, rules: ToolPermissionRule[]) {
    const updated = await window.agentui.setProjectRules(projectId, rules)
    setProjects((prev) => prev.map((project) => project.id === updated.id ? updated : project))
  }

  function stopCurrentTurn() {
    if (!activeThread) return
    const threadId = activeThread.id
    void window.agentui.abortThread(threadId)
      .then(() => setPendingUiQueue((prev) => pruneUiRequestsForThread(prev, threadId)))
      .catch(reportError)
  }

  function openWorkspaceTab(tab: WorkspacePanelTab, terminalPlacement = appearance.terminalPlacement) {
    setSelectedTurn(null)
    if (tab === 'terminal') {
      if (terminalPlacement === 'bottom') {
        dockTerminal()
        return
      }
      setTerminalDocked(false)
    }
    setDiffPanelTab(tab)
    setShowDiffPanel(true)
  }

  function dockTerminal() {
    setTerminalDocked(true)
    if (diffPanelTab === 'terminal') setDiffPanelTab('changes')
  }

  function toggleWorkspaceTool(tab: WorkspacePanelTab) {
    if (tab === 'terminal' && terminalDocked) {
      setTerminalDocked(false)
      return
    }
    if (showDiffPanel && (tab === diffPanelTab || (tab === 'changes' && diffPanelTab === 'worktrees'))) {
      setShowDiffPanel(false)
    } else openWorkspaceTab(tab)
  }

  function adjustPanelWidth(width: number) {
    setPanelWidth(Math.max(MIN_PANEL_WIDTH, Math.min(panelWidthLimitPx, Math.round(width))))
  }

  function attachBrowserScreenshot() {
    if (browserShotBusy) return
    if (attachedImages.length >= MAX_IMAGES_PER_PROMPT) {
      setActionError(`单条消息最多附加 ${MAX_IMAGES_PER_PROMPT} 张图片`)
      return
    }
    setBrowserShotBusy(true)
    void window.agentui.browserScreenshot().then((shot) => {
      const sizeBytes = Math.floor(shot.data.length * 0.75)
      if (sizeBytes > MAX_IMAGE_BYTES) {
        setActionError('截图超过 10MB 限制，无法附加')
        return
      }
      setAttachedImages((prev) => [...prev, {
        id: `browser-shot-${Date.now()}`,
        type: 'image' as const,
        data: shot.data,
        mimeType: shot.mimeType,
        name: `browser-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`,
        sizeBytes,
      }].slice(0, MAX_IMAGES_PER_PROMPT))
      composerRef.current?.focus()
    }).catch(reportError).finally(() => setBrowserShotBusy(false))
  }

  async function addImageFiles(fileList: FileList | File[]) {
    const incoming = Array.from(fileList).filter((f) => f.type.startsWith('image/'))
    if (incoming.length === 0) return
    setActionError(null)

    const remaining = MAX_IMAGES_PER_PROMPT - attachedImages.length
    if (remaining > 0 && incoming.length > remaining) setActionError(`单条消息最多附加 ${MAX_IMAGES_PER_PROMPT} 张图片，多出的图片已跳过`)
    if (remaining <= 0) {
      setActionError(`单条消息最多附加 ${MAX_IMAGES_PER_PROMPT} 张图片`)
      return
    }

    const accepted: ImageAttachment[] = []
    for (const file of incoming.slice(0, remaining)) {
      if (file.size > MAX_IMAGE_BYTES) {
        setActionError(`图片 ${file.name || ''} 超过 10MB 上限，已跳过`)
        continue
      }
      try {
        accepted.push(await readImageAsAttachment(file))
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    }
    if (accepted.length > 0) {
      setAttachedImages((prev) => [...prev, ...accepted].slice(0, MAX_IMAGES_PER_PROMPT))
    }
  }

  function applyComposerAutocomplete(replacement: string) {
    if (!activeTrigger) return
    const { nextText, nextCursor } = applyTriggerInsertion(promptText, activeTrigger, replacement)
    setPromptText(nextText)
    setComposerCursor(nextCursor)
    setAcDismissedKey(null)
    requestAnimationFrame(() => {
      composerRef.current?.focus()
      composerRef.current?.setSelectionRange(nextCursor, nextCursor)
    })
  }

  async function refreshForkTreeFor(threadId: string) {
    setForkTreeLoading(true)
    try {
      const snap = await window.agentui.getThreadForkTree(threadId)
      setForkTree(snap)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setForkTreeLoading(false)
    }
  }

  async function openForkModal(tab: 'tree' | 'compare' = 'tree', highlightText?: string | null) {
    if (!activeThread) {
      setActionError('请先选择一个会话后再查看分叉树')
      return
    }
    setForkModalTab(tab)
    setForkHighlightText(highlightText ?? null)
    setShowForkModal(true)
    await refreshForkTreeFor(activeThread.id)
  }

  async function handleForkThread(input: { entryId?: string | null; mode: 'new-thread' | 'in-place'; harness?: HarnessId }) {
    if (!activeThread) return
    setActionError(null)
    const result = await window.agentui.forkThread({
      threadId: activeThread.id,
      entryId: input.entryId ?? null,
      mode: input.mode,
      harness: input.harness,
    })
    if (result.cancelled) return

    if (input.mode === 'new-thread') {
      setThreads((prev) => [result.thread, ...prev])
      setActiveThreadId(result.thread.id)
      setActiveHarness(result.thread.harness)
    } else {
      setThreads((prev) => prev.map((t) => (t.id === result.thread.id ? result.thread : t)))
    }
    const items = await window.agentui.getThreadTimeline(result.thread.id)
    setTimelines((prev) => ({ ...prev, [result.thread.id]: items }))
    setShowForkModal(false)
    const prefillText = result.prefillText
    if (prefillText) {
      updateComposerDraft(result.thread.id, (draft) => ({ ...draft, text: prefillText }))
      setComposerCursor(prefillText.length)
      requestAnimationFrame(() => {
        composerRef.current?.focus()
        composerRef.current?.setSelectionRange(prefillText.length, prefillText.length)
      })
    }
  }

  async function handleSend(behavior?: 'steer' | 'followUp') {
    const trimmed = promptText.trim()
    if (!trimmed && attachedImages.length === 0) return
    setActionError(null)

    // Execute built-in workbench slash commands directly before sending to CLI
    if (attachedImages.length === 0) {
      const builtin = parseBuiltinSlashCommand(trimmed)
      if (builtin) {
        setPromptText('')
        setComposerCursor(0)
        if (builtin.type === 'new') {
          if (activeProject) await handleNewThread(activeProject.id, effectiveHarness)
          else await handleAddProject()
        } else if (builtin.type === 'diff') {
          openWorkspaceTab('changes')
        } else if (builtin.type === 'worktree') {
          openWorkspaceTab('worktrees')
        } else if (builtin.type === 'shortcuts') {
          setShowShortcuts(true)
        } else if (builtin.type === 'settings') {
          openSettings()
        } else if (builtin.type === 'fork') {
          await openForkModal('tree')
        } else if (builtin.type === 'clone') {
          try {
            await handleForkThread({ entryId: null, mode: 'new-thread' })
          } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err))
          }
        } else if (builtin.type === 'compact') {
          if (!activeThread) setActionError('请先选择一个会话')
          else await window.agentui.compactThread(activeThread.id).catch((e) => setActionError(String(e)))
        } else if (builtin.type === 'reconnect') {
          if (!activeThread) setActionError('请先选择一个会话')
          else await handleReconnect(activeThread.id)
        } else if (builtin.type === 'retry') {
          if (!activeThread || !retryPromptCandidate) setActionError('当前会话没有可重试的上一条指令')
          else await handleRetryLastPrompt(activeThread.id, retryPromptCandidate)
        } else if (builtin.type === 'thinking') {
          if (!activeThread) {
            setActionError('请先选择一个会话')
          } else {
            await window.agentui
              .setThreadThinking(activeThread.id, builtin.level)
              .then(() => {
                setThreads((prev) =>
                  prev.map((t) => (t.id === activeThread.id ? { ...t, thinkingLevel: builtin.level } : t)),
                )
              })
              .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
          }
        }
        return
      }
    }

    const draftKey = activeThread?.id ?? (activeProject ? projectDraftKey(activeProject.id) : null)
    if (!draftKey || !activeProject && !activeThread) {
      setActionError('请先在左侧添加一个本地项目目录')
      return
    }
    const capture = captureSend(composerDraftsRef.current, draftKey, behavior)
    if (!capture) return
    await dispatchCapture(capture, { threadId: activeThread?.id ?? null, projectId: activeThread?.projectId ?? activeProject?.id ?? null }, behavior)
  }

  /**
   * One send, wherever it starts (composer, split pane, retry of a held snapshot). The request, its
   * optimistic message and its receipt share one id. A send that does not reach the engine rejects:
   * the composer draft is left alone and the snapshot is held for an explicit retry.
   */
  async function dispatchCapture(
    capture: SendCapture,
    target: { threadId: string | null; projectId: string | null },
    behavior?: 'steer' | 'followUp',
    options: { heldId?: string } = {},
  ): Promise<void> {
    const heldId = options.heldId
    if (heldId && retryInFlightRef.current.has(heldId)) return
    const flightId = `${capture.key}:${capture.version}:${heldId ?? 'composer'}`
    if (sendInFlightRef.current.has(flightId)) return
    sendInFlightRef.current.add(flightId)
    if (heldId) {
      retryInFlightRef.current.add(heldId)
      setRetryBusy((prev) => (prev.includes(heldId) ? prev : [...prev, heldId]))
      setHeldSends((prev) => markRetryStarted(prev, heldId))
    }
    const fromComposer = heldId === undefined
    if (fromComposer) {
      setComposerCursor(0)
      setAcDismissedKey(null)
    }
    const sendId = newSendId()
    const optimisticId = `usr-${sendId}`
    let targetThread = target.threadId ? threadsRef.current.find((item) => item.id === target.threadId) ?? null : null
    let createdId: string | null = null
    let ownsFirstSend = false
    const project = projects.find((item) => item.id === target.projectId) ?? null
    try {
      if (!targetThread) {
        if (heldId && target.threadId) throw new Error('这条消息原来的会话已经不存在，没有重新发送。可以把它恢复到草稿。')
        if (!project) throw new Error('请先在左侧添加一个本地项目目录')
        // The first send of a project draft creates the thread. While that is happening, another
        // send for the same project does not create a second thread.
        if (firstSendInFlightRef.current.has(project.id)) throw new Error('正在为这个项目创建会话，上一次发送还没有完成；请稍候再发。这条内容还在输入框里。')
        firstSendInFlightRef.current.add(project.id)
        ownsFirstSend = true
        const epoch = ++navEpochRef.current
        const [modelProvider, modelId] = (selectedDraftModel ?? '').split('::')
        const created = await window.agentui.createThread({
          projectId: project.id,
          harness: activeHarness,
          ...(selectedDraftModel !== undefined ? { modelProvider: modelId ? modelProvider : null, modelId: modelId || null } : {}),
          thinkingLevel: selectedDraftThinking,
        })
        targetThread = created
        createdId = created.id
        setThreads((prev) => (prev.some((item) => item.id === created.id) ? prev : [created, ...prev]))
        // Whatever is in the project draft now (the snapshot, or something newer typed meanwhile) moves onto the new thread.
        setComposerDrafts((prev) => migrateProjectDraft(prev, project.id, created.id))
        if (epoch === navEpochRef.current) {
          setHomeOpen(false)
          setOpenThreadIds((ids) => (ids.includes(created.id) ? ids : [...ids, created.id].slice(-24)))
          setActiveThreadId(created.id)
          setActiveProjectId(created.projectId)
        }
      }

      const displayText = capture.text.trim() || (capture.images.length > 0 ? '请查看附带的图片' : '')
      const messageForEngine = expandSessionMentions(displayText, (threadId) => {
        if (threadId === targetThread!.id) return null
        const mentioned = threadsRef.current.find((thread) => thread.id === threadId)
        if (!mentioned) return null
        return { title: mentioned.title, excerpt: buildSessionExcerpt(timelines[threadId] ?? []) }
      })
      const streamingNow = targetThread.status === 'streaming' || targetThread.status === 'starting' || targetThread.status === 'compacting'
      if (!streamingNow && !behavior) {
        setTimelines((prev) => {
          const items = prev[targetThread!.id] ?? []
          if (items.some((item) => item.id === optimisticId)) return prev
          return {
            ...prev,
            [targetThread!.id]: [...items, {
              id: optimisticId,
              role: 'user' as const,
              text: displayText,
              images: capture.images.length > 0 ? capture.images : undefined,
              timestamp: Date.now(),
            }],
          }
        })
      }
      const receipt = await window.agentui.sendPrompt({
        threadId: targetThread.id,
        message: messageForEngine,
        images: capture.images.length > 0 ? capture.images : undefined,
        streamingBehavior: behavior,
        sendId,
      })
      if (receipt.sendId !== sendId) throw new Error(`发送确认与请求不一致（${receipt.sendId ?? '无'} ≠ ${sendId}），这条消息按未发出处理`)
      if (fromComposer) setComposerDrafts((prev) => clearSubmittedDraft(prev, capture, createdId ? [createdId] : []))
      // A held snapshot leaves the list only now, after the engine took it.
      if (heldId) setHeldSends((prev) => removeHeldSend(prev, heldId))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (targetThread) {
        setTimelines((prev) => ({
          ...prev,
          [targetThread!.id]: (prev[targetThread!.id] ?? []).filter((item) => item.id !== optimisticId),
        }))
      }
      if (heldId) {
        setHeldSends((prev) => markRetryFailed(prev, heldId, message))
      } else {
        const key = createdId ?? capture.key
        setHeldSends((prev) => holdFailedSend(prev, capture, { threadId: createdId ?? target.threadId, projectId: target.projectId, key }, message))
      }
      setActionError(message)
    } finally {
      if (ownsFirstSend && project) firstSendInFlightRef.current.delete(project.id)
      if (heldId) {
        retryInFlightRef.current.delete(heldId)
        setRetryBusy((prev) => prev.filter((id) => id !== heldId))
      }
      sendInFlightRef.current.delete(flightId)
    }
  }

  /** Re-send one held snapshot, once, to the target it was for. The composer draft is not touched. */
  async function retryHeldSend(item: HeldSend) {
    setActionError(null)
    await dispatchCapture(item.capture, { threadId: item.targetThreadId, projectId: item.projectId }, item.capture.behavior, { heldId: item.id })
  }

  /** "Restore to draft": the held text and images go back into their composer; nothing is sent. */
  function restoreHeldSend(item: HeldSend) {
    const check = canRestoreHeld(composerDraftsRef.current, item)
    if (!check.ok) {
      setActionError(check.reason)
      return
    }
    setComposerDrafts((prev) => restoreHeldToDraft(prev, item))
    setHeldSends((prev) => removeHeldSend(prev, item.id))
  }

  async function handleResumeCliSession(session: CliSessionSummary) {
    setActionError(null)
    try {
      let proj = projects.find((p) => p.path.toLowerCase() === session.cwd.toLowerCase())
      if (!proj && session.cwd) {
        proj = await window.agentui.addProject(session.cwd)
        setProjects((prev) => (prev.some((p) => p.id === proj!.id) ? prev : [...prev, proj!]))
      }
      if (!proj) {
        setActionError(`无法恢复会话：找不到工作目录 ${session.cwd}`)
        return
      }
      const created = await window.agentui.createThread({
        projectId: proj.id,
        harness: session.harness,
        title: session.title,
        cwd: session.cwd || proj.path,
        sessionPath: session.sessionPath,
      })
      setThreads((prev) => [created, ...prev])
      setHomeOpen(false)
      setOpenThreadIds((ids) => ids.includes(created.id) ? ids : [...ids, created.id].slice(-24))
      setActiveThreadId(created.id)
      setActiveProjectId(proj.id)
      const items = await window.agentui.getThreadTimeline(created.id)
      setTimelines((prev) => ({ ...prev, [created.id]: items }))
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleReconnect(threadId: string) {
    setActionError(null)
    setReconnectingThreadId(threadId)
    try {
      await window.agentui.reconnectThread(threadId)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setReconnectingThreadId((cur) => (cur === threadId ? null : cur))
    }
  }

  async function handleRetryLastPrompt(threadId: string, promptToRetry: string) {
    setActionError(null)
    setReconnectingThreadId(threadId)
    setTimelines((prev) => ({
      ...prev,
      [threadId]: [
        ...(prev[threadId] ?? []),
        { id: `opt-retry-${Date.now()}`, role: 'user', text: promptToRetry.trim(), timestamp: Date.now() },
      ],
    }))
    try {
      await window.agentui.retryLastPrompt(threadId)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setReconnectingThreadId((cur) => (cur === threadId ? null : cur))
    }
  }

  const lastUserPromptInTimeline = useMemo(() => {
    for (let i = activeTimeline.length - 1; i >= 0; i -= 1) {
      const item = activeTimeline[i]
      if (item.role === 'user' && item.text.trim()) return item.text
    }
    return null
  }, [activeTimeline])

  const currentModelValue =
    activeThread?.modelProvider && activeThread?.modelId
      ? `${activeThread.modelProvider}::${activeThread.modelId}`
      : !activeThread ? selectedDraftModel ?? (newSessionDefaults?.model
        ? `${newSessionDefaults.model.provider}::${newSessionDefaults.model.id}` : '') : ''

  const currentCtxUsage = activeThread ? contextUsages[activeThread.id] : undefined
  const currentStatusText = activeThread ? statusTexts[activeThread.id] : null
  const activeDisconnectInfo = activeThread ? disconnectInfos[activeThread.id] ?? null : null
  const disconnectReason = activeDisconnectInfo?.reason ?? activeThread?.lastError ?? null
  const disconnectMarker = activeDisconnectInfo?.disconnectedAt ?? (activeThread?.updatedAt ?? 0)
  const retryPromptCandidate = activeDisconnectInfo?.lastPrompt || lastUserPromptInTimeline
  const showDisconnectBanner = Boolean(
    activeThread &&
      (activeThread.status === 'disconnected' || activeThread.status === 'error') &&
      disconnectReason &&
      dismissedDisconnectAt[activeThread.id] !== disconnectMarker,
  )
  const showStartup = !homeOpen && !activeTimeline.length && !activePendingUi && !isStreaming && !showDisconnectBanner
  const rail = sidebarCollapsed || (narrowViewport && !sidebarForceExpanded)
  useEffect(() => {
    const project = activeProject?.id
    setUsageState(null)
    setUsageSummary(null)
    if (!homeOpen || !project) return
    let current = true
    void window.agentui.getUsageReport({ projectId: project, localOnly: true }, true).then((report) => {
      if (!current) return
      setUsageSummary(report.totals)
      setUsageDays(report.byDay.length)
      setUsageState({ project, failed: false })
    }).catch(() => {
      if (current) setUsageState({ project, failed: true })
    })
    return () => { current = false }
  }, [homeOpen, activeProject?.id])
  const continueThread = continueThreadForProject(threads, activeProject?.id ?? activeProjectId)
  const enginesReady = HARNESS_IDS.some((id) => harnesses[id]?.ready)
  const modelReady = Object.values(harnessDefaults).some((item) => Boolean(item?.model))
    || Object.values(catalogs).some((catalog) => (catalog?.models.length ?? 0) > 0)
  const currentPanelWidth = Math.min(panelWidth, panelWidthLimitPx)
  const workbenchMeasure = measureWorkbench({
    containerWidth: viewportWidth,
    sidebarWidth,
    sidebarCollapsed: rail,
    panelOpen: showDiffPanel && !terminalDocked,
    panelWidth: currentPanelWidth,
    panelOverlays: narrowViewport,
    splitRequested: Boolean(splitThread) && !homeOpen,
    splitRatio,
  })
  useEffect(() => {
    const node = mainPaneRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const style = getComputedStyle(node)
      const pad = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
      setSessionPaneWidth(Math.max(0, Math.round(node.clientWidth - pad)))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [showSettings, rail, showDiffPanel, currentPanelWidth])

  const allocatedContentWidth = workbenchMeasure.contentWidth
  const reviewMode = Boolean(splitThread) && !homeOpen && (
    sessionPaneNeedsReview(allocatedContentWidth) || sessionPaneNeedsReview(sessionPaneWidth)
  )
  const liveContentWidth = sessionPaneWidth > 0 ? sessionPaneWidth : allocatedContentWidth
  const splitPlan = measureWorkbench({
    containerWidth: reviewMode ? allocatedContentWidth : liveContentWidth,
    sidebarWidth: 0,
    sidebarCollapsed: false,
    panelOpen: false,
    panelWidth: 0,
    panelOverlays: true,
    splitRequested: Boolean(splitThread) && !homeOpen,
    splitRatio,
  })
  useEffect(() => {
    if (!reviewMode || !showDiffPanel) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (document.querySelector('.modal-backdrop, .ws-choice, details[open]')) return
      event.preventDefault()
      setShowDiffPanel(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [reviewMode, showDiffPanel])
  const splitLive = Boolean(splitThread) && !homeOpen && !reviewMode && liveContentWidth >= MIN_SPLIT_PAIR
  const lastComposer = useRef<HTMLTextAreaElement | null>(null)
  const restoreReview = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (!splitLive) return
    const track = (event: FocusEvent) => {
      if (event.target instanceof HTMLTextAreaElement && event.target.matches('.composer-textarea, .split-pane-input')) {
        lastComposer.current = event.target
      }
    }
    document.addEventListener('focusin', track)
    return () => document.removeEventListener('focusin', track)
  }, [splitLive])
  useEffect(() => {
    if (!splitThread || homeOpen) {
      restoreReview.current = null
      lastComposer.current = null
      return
    }
    if (reviewMode && !restoreReview.current) {
      const input = lastComposer.current ?? composerRef.current
      if (!input) return
      const { selectionStart, selectionEnd, selectionDirection, scrollTop } = input
      const positions = Array.from(document.querySelectorAll('.timeline-scroll, .split-pane-timeline'),
        (node) => ({ node, top: node.scrollTop }))
      restoreReview.current = () => {
        if (!input.isConnected || document.querySelector('.modal-backdrop')) return
        input.focus({ preventScroll: true })
        input.setSelectionRange(selectionStart, selectionEnd, selectionDirection)
        input.scrollTop = scrollTop
        for (const { node, top } of positions) node.scrollTop = top
      }
    } else if (splitLive && restoreReview.current) {
      const restore = restoreReview.current
      const frame = requestAnimationFrame(() => {
        restoreReview.current = null
        restore()
      })
      return () => cancelAnimationFrame(frame)
    }
  }, [reviewMode, splitLive, homeOpen, splitThread?.id])
  const showTerminalAtRight = showDiffPanel && diffPanelTab === 'terminal' && !terminalDocked
  const hasDraft = Boolean(promptText.trim() || attachedImages.length)
  const trustPreset = activeProject?.trustPreset ?? 'approval'

  const settingsEntries: PaletteEntry[] = showPalette ? SETTINGS_LINKS.map((entry) => ({
    id: `setting-${entry.label}`, label: entry.label, detail: settingsSectionLabel(entry.section),
    keywords: entry.keywords, group: '设置', run: () => openSettings(entry),
  })) : []
  const paletteEntries: PaletteEntry[] = showPalette && !showSettings ? [
    ...[...threads].sort((a, b) => b.updatedAt - a.updatedAt).map((thread): PaletteEntry => ({
      id: thread.id, label: thread.title, detail: `${projects.find((p) => p.id === thread.projectId)?.name ?? ''} · ${HARNESS_LABELS[thread.harness]}`,
      keywords: `${thread.cwd} ${thread.worktreeBranch ?? ''}`, group: '会话', run: () => selectThread(thread.id),
    })),
    ...getConnectedHarnesses(harnesses).map((status): PaletteEntry => ({
      id: `engine-${status.id}`, label: `切换到 ${HARNESS_LABELS[status.id]}`, group: '引擎',
      detail: status.version ?? '就绪', run: () => void handleSwitchComposerHarness(status.id),
    })),
    ...WORKSPACE_TABS.map(([tab, label]): PaletteEntry => ({
      id: tab, label: `打开${label}面板`, keywords: tab, group: '工作区', run: () => openWorkspaceTab(tab),
    })),
    { id: 'terminal-dock', label: '打开底部终端', keywords: 'terminal dock', group: '工作区', run: dockTerminal },
    { id: 'browser-window', label: '打开独立浏览器', keywords: 'browser web 浏览器 网页', group: '工作区', run: () => void openBrowserWindow() },
    { id: 'home', label: '打开首页', keywords: '任务中心 dashboard', group: '工作区', run: () => openHome() },
    { id: 'sessions', label: '会话管理', keywords: '置顶 归档 标签 导出', group: '会话', run: () => setShowSessionManager(true) },
    { id: 'search-thread', label: '搜索当前会话', keywords: 'ctrl f', group: '会话', run: () => { if (activeThread) setShowConversationSearch(true) } },
    { id: 'focus-mode', label: focusMode ? '退出专注模式' : '进入专注模式', keywords: '隐藏侧栏', group: '工作区', run: () => setFocusMode((value) => !value) },
    { id: 'new-draft', label: '新建会话', group: '会话', run: () => startDraft() },
    { id: 'add-project', label: '添加项目', group: '工作区', run: () => void handleAddProject() },
    ...settingsEntries,
  ] : settingsEntries

  const shortcutCtxRef = useRef<{
    onShortcut: (action: ReturnType<typeof matchGlobalShortcut>, e: KeyboardEvent) => void
  }>({ onShortcut: () => undefined })

  shortcutCtxRef.current.onShortcut = (action, e) => {
    if (!action) return
    const targetEl = e.target as HTMLElement | null

    if (action === 'escape') {
      if (targetEl?.classList?.contains('inline-rename-input')) return
      if (showPalette) return
      if (showConversationSearch || showSessionManager) return
      if (showQuickChat) {
        e.preventDefault()
        setShowQuickChat(false)
        return
      }
      if (subagentTranscript) {
        e.preventDefault()
        setSubagentTranscript(null)
        return
      }
      if (showAgentHub) {
        e.preventDefault()
        setShowAgentHub(false)
        return
      }
      if (previewImage) {
        e.preventDefault()
        setPreviewImage(null)
        return
      }
      if (showForkModal) {
        e.preventDefault()
        setShowForkModal(false)
        return
      }
      if (showShortcuts) {
        e.preventDefault()
        setShowShortcuts(false)
        return
      }
      if (showSettings) {
        e.preventDefault()
        closeSettings()
        return
      }
      if (trustProjectId) {
        e.preventDefault()
        setTrustProjectId(null)
        return
      }
      if (sendMenuRef.current?.open) {
        e.preventDefault()
        sendMenuRef.current.open = false
        sendMenuRef.current.querySelector('summary')?.focus()
        return
      }
      if (showAutocomplete) return
      if (activePendingUi) return
      if (isStreaming && activeThread) {
        e.preventDefault()
        stopCurrentTurn()
      }
      return
    }

    if (action === 'search-conversation') {
      if (showSettings || showPalette || showSessionManager || homeOpen || !activeThread) return
      e.preventDefault()
      setShowConversationSearch(true)
      return
    }
    if (action === 'next-session' || action === 'previous-session') {
      e.preventDefault()
      cycleOpenSession(action === 'next-session' ? 1 : -1)
      return
    }
    if (action === 'open-sessions') {
      e.preventDefault()
      setShowSessionManager(true)
      return
    }
    if (action === 'quick-chat') {
      e.preventDefault()
      setShowQuickChat(true)
      return
    }

    if (showPalette && action !== 'open-palette') return
    if (showSettings && action !== 'open-palette' && action !== 'toggle-settings') return

    e.preventDefault()
    if (action === 'new-thread') {
      startDraft()
    } else if (action === 'open-palette') {
      setShowPalette((open) => !open)
    } else if (action === 'focus-composer') {
      composerRef.current?.focus()
    } else if (action === 'toggle-diff') {
      toggleWorkspaceTool('changes')
    } else if (action === 'open-worktrees') {
      openWorkspaceTab('worktrees')
    } else if (action === 'open-files') {
      openWorkspaceTab('files')
    } else if (action === 'open-terminal') {
      if (!terminalDocked) openWorkspaceTab('terminal')
    } else if (action === 'switch-pi') {
      void handleSwitchComposerHarness('pi')
    } else if (action === 'switch-omp') {
      void handleSwitchComposerHarness('omp')
    } else if (action === 'switch-prime') {
      void handleSwitchComposerHarness('prime')
    } else if (action === 'toggle-settings') {
      if (showSettings) closeSettings()
      else openSettings()
    } else if (action === 'toggle-shortcuts') {
      setShowSettings(false)
      setShowShortcuts((v) => !v)
    }
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const action = matchGlobalShortcut({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        isComposing: e.isComposing,
      })
      if (action) shortcutCtxRef.current.onShortcut(action, e)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  function renderTimelineItem(item: TimelineItem) {
    if (item.role === 'user') {
      const turnNumber = activeTimeline.filter((entry) => entry.role === 'user' && entry.timestamp <= item.timestamp).length
      return (
        <div className="msg-user-wrap">
          <div className="turn-rule" aria-hidden="true"><span>第 {turnNumber} 轮 · 请求</span></div>
          <div className="msg-user">
            {item.images && item.images.length > 0 && (
              <div className="msg-user-images">
                {item.images.map((img) => (
                  <AttachmentPreview key={img.id} image={img} onOpen={() => setPreviewImage(img)} />
                ))}
              </div>
            )}
            {item.text}
          </div>
          <time className="msg-time" dateTime={new Date(item.timestamp).toISOString()}>
            {new Date(item.timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
          </time>
          <div className="msg-user-actions">
            <button
              type="button"
              className="btn-small"
              style={{ padding: '2px 7px', fontSize: 12.5 }}
              title="从此条提问分叉出新分支进行多方案对比"
              onClick={() => void openForkModal('tree', item.text)}
            >
              <GitFork size={10} />
              从此处分叉
            </button>
          </div>
        </div>
      )
    }
    if (item.role === 'notice') {
      if (item.details) return (
        <details className={`msg-notice notice-details ${item.kind}`}>
          <summary>{item.text}</summary>
          <p>{item.details}</p>
        </details>
      )
      return <div className={`msg-notice ${item.kind}`}>{item.text}</div>
    }
    if (item.role === 'change-summary') {
      return (
        <button type="button" className="turn-changes" title="查看本回合的文件差异"
          onClick={() => {
            if (!activeThreadId) return
            openWorkspaceTab('changes')
            setSelectedTurn({ threadId: activeThreadId, summaryId: item.id })
          }}>
          <GitCompareArrows size={15} /><span>本轮变更 · {item.changes.files} 个文件</span>
          <span className="turn-changes-added">+{item.changes.added}</span>
          <span className="turn-changes-removed">−{item.changes.removed}</span>
          {item.turnId && verificationLabels[`${activeThreadId}/${item.turnId}`] &&
            <small>最近验证 · {verificationLabels[`${activeThreadId}/${item.turnId}`]}</small>}
          <ChevronRight size={13} />
        </button>
      )
    }
    return (
      <div className="msg-assistant-wrap">
      <div className="turn-rule" aria-hidden="true"><span>回复</span></div>
      <AssistantMessage
        item={item}
        engineLabel={activeThread ? HARNESS_LABELS[activeThread.harness] : null}
        onOpenSubagent={(info, output) => setSubagentTranscript({
          role: info.role,
          description: info.description,
          prompt: info.prompt,
          output,
        })}
        onCopy={() => {
          const text = item.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n').trim()
          if (!text || !navigator.clipboard?.writeText) {
            pushToast('没有可复制的回复')
            return
          }
          void navigator.clipboard.writeText(text).then(() => pushToast('已复制助手回复')).catch(() => pushToast('复制失败'))
        }}
        codeFontSize={appearance.codeFontSize}
        collapseToolGroups={conversation.collapseToolGroups}
        cwd={activeThread?.cwd ?? effectiveCwd}
      />
      </div>
    )
  }

  return (
    <div
      className="app-shell"
      data-reduce-motion={appearance.reduceMotion || undefined}
      data-wallpaper-active={hasActiveWallpaper ? 'true' : undefined}
      data-focus={focusMode ? 'true' : undefined}
      data-rail={rail ? 'true' : undefined}
      data-density={appearance.density}
      style={{
        ...glassCssVars,
        '--conversation-width': CONVERSATION_WIDTHS[appearance.conversationWidth],
        '--code-font-size': `${appearance.codeFontSize}px`,
        '--sidebar-width': rail ? '72px' : `${sidebarWidth}px`,
      } as CSSProperties}
    >
      {hasActiveWallpaper && (
        <div className="wallpaper-backdrop" aria-hidden="true">
          {hasCustomWallpaper && customWallpaper.dataUrl ? (
            <img
              src={customWallpaper.dataUrl}
              alt=""
              className={`wallpaper-media ${appearance.wallpaperFit === 'contain' ? 'is-contain' : 'is-cover'}`}
            />
          ) : (
            <div
              className="wallpaper-media wallpaper-gradient"
              style={activeWallpaperGradient ? { background: activeWallpaperGradient } : undefined}
            />
          )}
          <div className="wallpaper-veil" />
        </div>
      )}
      <WorkbenchHeader
        thread={activeThread}
        projectName={activeProject?.name ?? null}
        branchName={gitStatus?.branch ?? null}
        harness={effectiveHarness} ready={harnesses[effectiveHarness]?.ready ?? false}
        cwd={effectiveCwd} context={currentCtxUsage} composerText={promptText} statusText={currentStatusText}
        lastReferences={lastUserItem ? { text: lastUserItem.text, imageCount: lastUserItem.images?.length ?? 0 } : undefined}
        activeTool={showDiffPanel ? diffPanelTab : null} terminalDocked={terminalDocked}
        linkedPr={linkedPr}
        turns={turnEntries}
        splitOpen={Boolean(splitThread)}
        canSplit={canSplit}
        onToggleSplit={toggleSplitView}
        onJumpToTurn={jumpToTimelineIndex}
        onOpenTurnDiff={(summaryId) => {
          if (!activeThreadId) return
          openWorkspaceTab('changes')
          setSelectedTurn({ threadId: activeThreadId, summaryId })
        }}
        onToggleTool={toggleWorkspaceTool} onOpenPalette={() => setShowPalette(true)}
        onOpenBrowserWindow={() => void openBrowserWindow()}
        onCloseSettings={showSettings ? closeSettings : undefined}
        pendingCount={pendingUiQueue.filter((request) => !request.dismissed).length}
        changeCount={gitStatus?.changes.length ?? 0}
        focusMode={focusMode}
        onExitFocus={() => setFocusMode(false)}
        onOpenApprovals={() => {
          const next = pendingUiQueue.find((request) => !request.dismissed)
          if (next) selectThread(next.threadId)
        }}
        onFork={() => void openForkModal('tree')}
        onCompact={() => {
          if (!activeThread) return
          void window.agentui.compactThread(activeThread.id).then(() => pushToast('已请求压缩上下文')).catch(reportError)
        }}
      />
      <div className="workspace-body" hidden={showSettings}>
        <Sidebar
          harnesses={harnesses}
          activeHarness={effectiveHarness}
          projects={projects}
          threads={threads}
          activeProjectId={activeProject?.id ?? null}
          activeThreadId={activeThreadId}
          splitThreadId={splitThread?.id ?? null}
          pendingUiQueue={pendingUiQueue}
          cliSessions={cliSessions}
          onSelectHarness={(id) => void handleSwitchComposerHarness(id)}
          onRefreshHarnesses={() => void refreshHarnessSettings().catch(reportError)}
          onOpenShortcuts={() => setShowShortcuts(true)}
          onOpenSettings={() => openSettings()}
          onOpenEngineSettings={() => openSettings({ section: 'engines' })}
          onOpenPalette={() => setShowPalette(true)}
          onStartDraft={() => startDraft()}
          onAddProject={() => void handleAddProject()}
          onRemoveProject={(id) => {
            const epoch = navEpochRef.current
            const removedIds = new Set(threads.filter((t) => t.projectId === id).map((t) => t.id))
            void window.agentui
              .removeProject(id)
              .then(() => {
                setProjects((prev) => prev.filter((p) => p.id !== id))
                setThreads((prev) => prev.filter((t) => t.projectId !== id))
                forgetSessions(removedIds, id)
                try { removeProjectLayout(id, window.localStorage) } catch { /* optional storage */ }
                if (activeProjectId === id && epoch === navEpochRef.current) {
                  setActiveProjectId(projects.find(project => project.id !== id)?.id ?? null)
                  openHome()
                }
              })
              .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
          }}
          onNewThread={(pid, harness) => void handleNewThread(pid, harness)}
          onOpenTrust={(pid) => setTrustProjectId(pid)}
          onSelectThread={selectThread}
          onOpenInSplit={openInSplit}
          onDeleteThread={(tid) => void deleteSession(tid).catch(reportError)}
          onRenameThread={(tid, title) =>
            void window.agentui
              .updateThreadMeta(tid, { title })
              .then((updated) => {
                setThreads((prev) => prev.map((t) => (t.id === updated.id ? updated : t)))
              })
              .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
          }
          onResumeCliSession={(s) => void handleResumeCliSession(s)}
          onRefreshCliSessions={() => void window.agentui.listCliSessions().then(setCliSessions)}
          rail={rail}
          activeBranch={gitStatus?.branch ?? null}
          focusMode={focusMode}
          onToggleRail={() => {
            if (rail) {
              setSidebarCollapsed(false)
              if (narrowViewport) setSidebarForceExpanded(true)
              return
            }
            setSidebarCollapsed(true)
            setSidebarForceExpanded(false)
          }}
          onOpenSessionManager={() => setShowSessionManager(true)}
          onOpenAgentHub={() => setShowAgentHub(true)}
          onToggleFocus={() => setFocusMode((value) => !value)}
        />
        {!rail && !focusMode && (
          <div className="sidebar-resizer" role="separator" aria-orientation="vertical" aria-label="调整侧栏宽度" onPointerDown={startSidebarResize} />
        )}

        <div
          className={`work-area${showDiffPanel ? ' panel-open' : ''}${terminalDocked ? ' has-terminal-dock' : ''}${panelResizing ? ' is-resizing' : ''}`}
          style={{ '--panel-width': `${currentPanelWidth}px` } as CSSProperties}
        >
          <main className="main-pane" ref={mainPaneRef}>
            <SessionTabs
              threads={threads}
              openThreadIds={openThreadIds}
              activeThreadId={homeOpen ? null : activeThreadId}
              homeActive={homeOpen}
              onOpenHome={openHome}
              onSelect={selectThread}
              onClose={closeSessionTab}
              onNew={() => startDraft()}
              onOpenInSplit={(threadId) => {
                setHomeOpen(false)
                openInSplit(threadId)
              }}
              onReorder={setOpenThreadIds}
            />
            {showConversationSearch && activeThread && !homeOpen && (
              <ConversationSearch
                items={activeTimeline}
                onJump={jumpToTimelineIndex}
                onClose={() => setShowConversationSearch(false)}
              />
            )}
            <div
              className={`main-pane-body${splitLive ? ' is-split is-live' : ''}${reviewMode ? ' is-review' : ''}`}
              data-review={reviewMode ? reviewFocus : undefined}
              style={{
                '--split-primary': `${splitPlan.primaryWidth}px`,
                '--split-secondary': `${splitPlan.splitWidth}px`,
              } as CSSProperties}
            >
            {reviewMode && (
              <div className="review-mode-bar" role="status">
                <span>空间不足，已改为审阅视图</span>
                <button type="button" className={reviewFocus === 'primary' ? 'is-active' : ''} onClick={() => setReviewFocus('primary')}>主会话</button>
                <button type="button" className={reviewFocus === 'secondary' ? 'is-active' : ''} onClick={() => setReviewFocus('secondary')}>副会话</button>
                {showDiffPanel && <button type="button" onClick={() => setShowDiffPanel(false)}>返回双栏</button>}
              </div>
            )}
            <div className="main-pane-primary">
            {showDisconnectBanner && activeThread && disconnectReason && (
              <section className={`disconnect-banner${activeThread.status === 'error' ? ' is-error' : ''}`} aria-label="连接状态">
                <div className="disconnect-banner-top">
                  <button type="button" className="disconnect-banner-info" aria-expanded={showDisconnectDetails}
                    onClick={() => setShowDisconnectDetails(!showDisconnectDetails)}>
                    {activeThread.status === 'error' ? <AlertTriangle size={14} /> : <WifiOff size={14} />}
                    <span>{activeThread.status === 'error' ? '连接失败' : '连接已断开'}</span>
                    <ChevronRight size={13} className={showDisconnectDetails ? 'project-chevron expanded' : 'project-chevron'} />
                  </button>
                  <div className="disconnect-actions">
                    <button type="button" className="btn-small" disabled={reconnectingThreadId === activeThread.id}
                      onClick={() => void handleReconnect(activeThread.id)}>
                      <RefreshCw size={12} className={reconnectingThreadId === activeThread.id ? 'spin' : undefined} />
                      {reconnectingThreadId === activeThread.id ? '重连中…' : '重新连接'}
                    </button>
                    {retryPromptCandidate && <button type="button" className="btn-small"
                      disabled={reconnectingThreadId === activeThread.id}
                      onClick={() => void handleRetryLastPrompt(activeThread.id, retryPromptCandidate)}>
                      <RotateCcw size={12} /> 重试上一条
                    </button>}
                    <button type="button" className="icon-btn" title="隐藏连接提示" aria-label="隐藏连接提示"
                      onClick={() => setDismissedDisconnectAt((prev) => ({ ...prev, [activeThread.id]: disconnectMarker }))}>
                      <X size={13} />
                    </button>
                  </div>
                </div>
                {showDisconnectDetails && <div className="disconnect-details">
                  <p>{disconnectReason}</p>
                  {activeDisconnectInfo?.stderrTail && <pre className="disconnect-stderr">{activeDisconnectInfo.stderrTail}</pre>}
                </div>}
              </section>
            )}
            {homeOpen ? (
              <>
              {actionError && <div className="action-error msg-notice error" role="alert">{actionError}</div>}
              <HomeDashboard
                projects={projects}
                threads={threads.filter((thread) => !thread.archived)}
                activeProjectId={activeProject?.id ?? null}
                pendingUiQueue={pendingUiQueue}
                progress={statusTexts}
                gitStatus={gitStatus}
                continueThread={continueThread ? { id: continueThread.id, title: continueThread.title } : null}
                usageState={!usageState || usageState.project !== activeProject?.id ? '加载中' : usageState.failed ? '用量读取失败' : !usageSummary?.calls ? '暂无用量记录' : null}
                usageSummary={usageState?.project === activeProject?.id && usageSummary?.calls ? {
                  totalTokens: usageSummary.totalTokens,
                  costLabel: usageCostLabel(usageSummary),
                  activeDays: usageDays,
                } : null}
                linkedPr={linkedPr}
                onboarding={{ enginesReady, modelReady, hasProject: projects.length > 0, hasThread: threads.length > 0 }}
                onOpenProject={(projectId) => {
                  ++navEpochRef.current
                  setActiveProjectId(projectId)
                  void window.agentui.setActiveProject(projectId).catch(reportError)
                }}
                onNewThread={(projectId, harness) => void handleNewThread(projectId, harness)}
                onOpenThread={selectThread}
                onAddProject={() => void handleAddProject()}
                onOpenSettings={() => openSettings()}
                onOpenPalette={() => setShowPalette(true)}
                onOpenStudio={(section) => setStudioSection(section)}
                onStopThread={(threadId) => { void window.agentui.terminateTask(threadId).catch(reportError) }}
                onRetryThread={(threadId) => { selectThread(threadId); void window.agentui.retryLastPrompt(threadId).catch(reportError) }}
                timelines={timelines}
              />
              </>
            ) : null}
            {!homeOpen && <div className={`conversation-body${showStartup ? ' startup-view' : ''}`}>
              {actionError && <div className="action-error msg-notice error" role="alert">{actionError}</div>}
              {showStartup && <div className="startup-heading is-compact">
                <img src={brandIcon} alt="" />
                <h1>今天要做些什么？</h1>
                {activeProject && <span className="startup-project"><FolderGit2 size={14} />{activeProject.name}</span>}
                <p>直接输入任务，或回到首页查看进行中的工作。</p>
                <button type="button" className="btn-small startup-home-link" onClick={openHome}>打开首页</button>
              </div>}
              {!showStartup && (
                <div className="timeline-scroll" ref={timelineScrollRef} onScroll={(event) => {
                  const el = event.currentTarget
                  stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
                }}>
                  <div className="timeline-content">
                    <div style={{ height: timelineVirtualizer.getTotalSize(), position: 'relative' }}>
                      {timelineVirtualizer.getVirtualItems().map((virtualItem) => {
                        const item = activeTimeline[virtualItem.index]
                        if (!item) return null
                        return (
                          <div key={virtualItem.key} data-index={virtualItem.index} ref={timelineVirtualizer.measureElement}
                            className={`timeline-row${highlightedRowIndex === virtualItem.index ? ' is-jump-highlight' : ''}`}
                            style={{ transform: `translateY(${virtualItem.start}px)` }}>
                            {renderTimelineItem(item)}
                          </div>
                        )
                      })}
                    </div>
                    {activePendingUi && (
                      <ExtensionUiCard key={activePendingUi.id} request={activePendingUi}
                        queueLength={pendingForThread.length}
                        onRespond={async (response) => {
                          await window.agentui.respondExtensionUi(activePendingUi.threadId, response)
                          setPendingUiQueue((prev) => dequeueUiRequest(prev, activePendingUi.id))
                        }}
                        onAllowAndRemember={async (scope, rule, allowResponse) => {
                          if (scope === 'session') {
                            await window.agentui.addThreadSessionRule(activePendingUi.threadId, {
                              action: 'allow',
                              target: rule.target,
                              pattern: rule.pattern,
                              note: '审批卡片记住（本会话）',
                            })
                          } else {
                            const ownerThread = threads.find((t) => t.id === activePendingUi.threadId)
                            const ownerProj = ownerThread ? projects.find((p) => p.id === ownerThread.projectId) : activeProject
                            if (ownerProj) {
                              const nextRule: ToolPermissionRule = {
                                id: `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                                action: 'allow',
                                target: rule.target,
                                pattern: rule.pattern,
                                note: '审批卡片添加',
                                createdAt: Date.now(),
                              }
                              await saveProjectRules(ownerProj.id, [...(ownerProj.permissionRules ?? []), nextRule])
                            }
                          }
                          await window.agentui.respondExtensionUi(activePendingUi.threadId, allowResponse)
                          setPendingUiQueue((prev) => dequeueUiRequest(prev, activePendingUi.id))
                        }}
                      />
                    )}
                  </div>
                </div>
              )}
              <div className="composer-wrap">
                <HeldSendBar
                  items={heldForTarget(heldSends, [activeThreadId, activeDraftKey])}
                  busyIds={retryBusy}
                  onRetry={(item) => void retryHeldSend(item)}
                  onRestore={restoreHeldSend}
                />
                {showAutocomplete && activeTrigger && (
                  <ComposerAutocomplete
                    kind={activeTrigger.kind}
                    query={activeTrigger.query}
                    files={fileSuggestions}
                    commands={filteredSlashCommands}
                    sessions={sessionSuggestions}
                    selectedIndex={acSelectedIndex}
                    loading={fileSuggestionsLoading}
                    onHoverIndex={setAcSelectedIndex}
                    onSelectFile={(entry) => applyComposerAutocomplete(`@${entry.path}`)}
                    onSelectCommand={(cmd) => {
                      applyComposerAutocomplete(`/${cmd.name}`)
                    }}
                    onSelectSession={(session) => applyComposerAutocomplete(formatSessionMention(session.id))}
                  />
                )}

                <div
                  className={`composer-box ${dragOverComposer ? 'drag-over' : ''}`}
                  onDragOver={(e) => {
                    if (Array.from(e.dataTransfer.types).includes('Files')) {
                      e.preventDefault()
                      setDragOverComposer(true)
                    }
                  }}
                  onDragLeave={() => setDragOverComposer(false)}
                  onDrop={(e) => {
                    e.preventDefault()
                    setDragOverComposer(false)
                    if (e.dataTransfer.files?.length) {
                      void addImageFiles(e.dataTransfer.files)
                    }
                  }}
                >
                  {attachedImages.length > 0 && (
                    <div className="composer-attachments">
                      {attachedImages.map((img) => (
                        <div key={img.id} className="attachment-chip">
                          <AttachmentPreview image={img} onOpen={() => setPreviewImage(img)} />
                          <div className="attachment-meta">
                            <span className="attachment-name" title={img.name}>
                              {img.name ?? '剪贴板图片'}
                            </span>
                            {img.sizeBytes !== undefined && (
                              <span className="attachment-size">{Math.max(1, Math.round(img.sizeBytes / 1024))} KB</span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="icon-btn"
                            style={{ width: 20, height: 20 }}
                            title="移除图片"
                            onClick={() => setAttachedImages((prev) => prev.filter((item) => item.id !== img.id))}
                          >
                            <X size={11} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    multiple
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      if (e.target.files?.length) {
                        void addImageFiles(e.target.files)
                        e.target.value = ''
                      }
                    }}
                  />

                  <textarea
                    ref={composerRef}
                    className="composer-textarea"
                    aria-label="指令输入框"
                    placeholder={activeProject ? '描述你想完成的任务…' : '选一个项目，开始编写指令…'}
                    value={promptText}
                    onChange={(e) => {
                      setPromptText(e.target.value)
                      setComposerCursor(e.target.selectionStart ?? e.target.value.length)
                      setAcDismissedKey(null)
                    }}
                    onClick={(e) => setComposerCursor(e.currentTarget.selectionStart ?? promptText.length)}
                    onKeyUp={(e) => setComposerCursor(e.currentTarget.selectionStart ?? promptText.length)}
                    onSelect={(e) => setComposerCursor(e.currentTarget.selectionStart ?? promptText.length)}
                    onPaste={(e) => {
                      const items = e.clipboardData?.items
                      if (!items) return
                      const imgFiles: File[] = []
                      for (const item of Array.from(items)) {
                        if (item.type.startsWith('image/')) {
                          const f = item.getAsFile()
                          if (f) imgFiles.push(f)
                        }
                      }
                      if (imgFiles.length > 0) {
                        if (!e.clipboardData.getData('text/plain')) {
                          e.preventDefault()
                        }
                        void addImageFiles(imgFiles)
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return

                      if (showAutocomplete && activeTrigger) {
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          setAcDismissedKey(triggerKey)
                          return
                        }
                        if (e.key === 'ArrowDown' && activeAcCount > 0) {
                          e.preventDefault()
                          setAcSelectedIndex((i) => (i + 1) % activeAcCount)
                          return
                        }
                        if (e.key === 'ArrowUp' && activeAcCount > 0) {
                          e.preventDefault()
                          setAcSelectedIndex((i) => (i - 1 + activeAcCount) % activeAcCount)
                          return
                        }
                        if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey)) && activeAcCount > 0) {
                          const safeIdx = Math.min(acSelectedIndex, activeAcCount - 1)
                          if (activeTrigger.kind === 'file') {
                            e.preventDefault()
                            const entry = fileSuggestions[safeIdx]
                            if (entry) applyComposerAutocomplete(`@${entry.path}`)
                            return
                          }
                          if (activeTrigger.kind === 'session') {
                            e.preventDefault()
                            const session = sessionSuggestions[safeIdx]
                            if (session) applyComposerAutocomplete(formatSessionMention(session.id))
                            return
                          }
                          const cmd = filteredSlashCommands[safeIdx]
                          const exactParameterlessEnter =
                            e.key === 'Enter' &&
                            cmd &&
                            !cmd.argsHint &&
                            cmd.name.toLowerCase() === activeTrigger.query.toLowerCase()
                          if (!exactParameterlessEnter) {
                            e.preventDefault()
                            if (cmd) applyComposerAutocomplete(`/${cmd.name}`)
                            return
                          }
                        }
                      }

                      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
                        e.preventDefault()
                        const behavior = isStreaming ? runningMessageAction(conversation.enterWhileRunning, e.ctrlKey || e.metaKey) : undefined
                        void handleSend(behavior)
                        return
                      }
                      if (e.key === 'ArrowUp' && !promptText && lastUserPromptInTimeline) {
                        e.preventDefault()
                        setPromptText(lastUserPromptInTimeline)
                        setComposerCursor(lastUserPromptInTimeline.length)
                      }
                    }}
                  />

                  <div className="composer-toolbar">
                    <div className="composer-controls">
                      <button type="button" className="icon-btn composer-attach" title="添加图片 (Ctrl+V)" aria-label="添加图片"
                        onClick={() => imageInputRef.current?.click()}><ImagePlus size={16} /></button>
                      <select className="select-pill composer-model" aria-label="模型" title="切换模型" value={currentModelValue}
                        onChange={(event) => {
                          const value = event.target.value
                          if (!activeThread) {
                            setDraftModel({ harness: effectiveHarness, value })
                            return
                          }
                          if (!value) return
                          const [provider, modelId] = value.split('::')
                          void window.agentui.setThreadModel(activeThread.id, provider, modelId).then(() => {
                            setThreads((prev) => prev.map((thread) => thread.id === activeThread.id
                              ? { ...thread, modelProvider: provider, modelId } : thread))
                          }).catch(reportError)
                        }}>
                        <option value="" disabled={Boolean(activeThread && currentModelValue)}>默认模型</option>
                        {currentModelValue && !activeCatalog?.models.some((model) => `${model.provider}::${model.id}` === currentModelValue) && (
                          <option value={currentModelValue}>{currentModelValue.replace('::', '/')}</option>
                        )}
                        {(activeCatalog?.models ?? []).map((model) => (
                          <option key={`${model.provider}::${model.id}`} value={`${model.provider}::${model.id}`}>{model.id}</option>
                        ))}
                      </select>
                      <select className="select-pill composer-thinking" aria-label="Thinking" title="Thinking 推理强度"
                      value={activeThread?.thinkingLevel ?? selectedDraftThinking ?? newSessionDefaults?.thinkingLevel ?? 'medium'}
                        onChange={(event) => {
                          const level = event.target.value as ThinkingLevel
                          if (!activeThread) {
                          setDraftThinking({ harness: effectiveHarness, value: level })
                            return
                          }
                          void window.agentui.setThreadThinking(activeThread.id, level).then(() => {
                            setThreads((prev) => prev.map((thread) => thread.id === activeThread.id ? { ...thread, thinkingLevel: level } : thread))
                          }).catch(reportError)
                        }}>
                      {THINKING_LEVELS.map((level) => <option key={level} value={level}>Thinking · {THINKING_LABELS[level]}</option>)}
                      </select>
                      <button type="button" className="composer-trust" disabled={!activeProject}
                        title={activeProject ? `权限「${TRUST_PRESET_LABELS[trustPreset]}」作用于当前项目。引擎静默执行时，审批层无法拦截。` : '先选择项目'}
                        aria-label={activeProject ? `权限 ${TRUST_PRESET_LABELS[trustPreset]}，当前项目` : '权限'}
                        onClick={() => { if (activeProject) setTrustProjectId(activeProject.id) }}>
                        <Shield size={12} />
                        <span>{activeProject ? TRUST_PRESET_LABELS[trustPreset] : '权限'}</span>
                      </button>
                      {activeProject && <button type="button" className="icon-btn composer-worktree"
                        title="工作树 (Ctrl+Shift+W)" aria-label="工作树" onClick={() => openWorkspaceTab('worktrees')}>
                        <GitBranch size={14} />
                      </button>}
                    </div>

                    <div className="send-controls">
                      {isStreaming && <details ref={sendMenuRef} className="send-menu">
                        <summary className="icon-btn" aria-label="运行中的发送方式" title="Steer / Follow-up"><ChevronDown size={14} /></summary>
                        <div className="floating-card send-options">
                          <button type="button" disabled={!hasDraft} onClick={() => {
                            if (sendMenuRef.current) sendMenuRef.current.open = false
                            void handleSend('steer')
                          }}><Zap size={14} /> 引导（Steer） <kbd>{conversation.enterWhileRunning === 'steer' ? 'Enter' : 'Ctrl Enter'}</kbd></button>
                          <button type="button" disabled={!hasDraft} onClick={() => {
                            if (sendMenuRef.current) sendMenuRef.current.open = false
                            void handleSend('followUp')
                          }}><ArrowUp size={14} /> 排队（Follow-up） <kbd>{conversation.enterWhileRunning === 'followUp' ? 'Enter' : 'Ctrl Enter'}</kbd></button>
                        </div>
                      </details>}
                      <button type="button" className="send-button" disabled={!isStreaming && !hasDraft}
                        aria-label={isStreaming ? '停止生成' : '发送'} title={isStreaming ? '停止生成' : '发送 (Enter)'}
                        onClick={() => isStreaming ? stopCurrentTurn() : void handleSend()}>
                        {isStreaming ? <Square size={13} fill="currentColor" /> : <ArrowUp size={20} strokeWidth={2.4} />}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>}
            </div>
            {splitLive && (
              <div className="split-resize-handle" role="separator" aria-orientation="vertical" aria-label="调整分屏宽度" onPointerDown={startSplitResize} />
            )}
            {!homeOpen && splitThread && (
              <SplitThreadPane
                thread={splitThread}
                allThreads={threads}
                activeThreadId={activeThreadId}
                timeline={splitTimeline}
                pendingUi={pendingForSplit}
                codeFontSize={appearance.codeFontSize}
                collapseToolGroups={conversation.collapseToolGroups}
                onSelectSplitThread={(tid) => setSplitThreadId(tid)}
                onSwapWithPrimary={swapSplitThreads}
                onPromoteToPrimary={promoteSplitThread}
                onClose={() => setSplitThreadId(null)}
                draft={readComposerDraft(composerDrafts, splitThread.id).text}
                attachmentCount={readComposerDraft(composerDrafts, splitThread.id).images.length}
                onDraftChange={(value) => updateComposerDraft(splitThread.id, (current) => ({ text: value, images: current.images }))}
                onSendPrompt={async (tid, message) => {
                  const capture = captureSend(composerDraftsRef.current, tid)
                  if (!capture || capture.text.trim() !== message.trim()) return
                  if (capture.images.length) {
                    setActionError('分屏暂不发送附件。图片仍留在草稿里，请切回主栏发送。')
                    return
                  }
                  const target = threadsRef.current.find((item) => item.id === tid)
                  const behavior = target && (target.status === 'streaming' || target.status === 'starting')
                    ? conversation.enterWhileRunning
                    : undefined
                  // The same send path as the main composer: shared id for request, optimistic message
                  // and receipt; a snapshot that does not get through is held for this pane.
                  await dispatchCapture(capture, { threadId: tid, projectId: target?.projectId ?? null }, behavior)
                }}
                heldItems={heldForTarget(heldSends, [splitThread.id])}
                retryBusyIds={retryBusy}
                onRetryHeld={(item) => void retryHeldSend(item)}
                onRestoreHeld={restoreHeldSend}
                onAbort={async (tid) => {
                  await window.agentui.abortThread(tid)
                  setPendingUiQueue((prev) => pruneUiRequestsForThread(prev, tid))
                }}
                onRespondUi={async (tid, resp, reqId) => {
                  await window.agentui.respondExtensionUi(tid, resp)
                  setPendingUiQueue((prev) => dequeueUiRequest(prev, reqId))
                }}
                onAllowAndRemember={async (tid, scope, rule, allowResponse, reqId) => {
                  if (scope === 'session') {
                    await window.agentui.addThreadSessionRule(tid, {
                      action: 'allow',
                      target: rule.target,
                      pattern: rule.pattern,
                      note: '审批卡片记住（本会话）',
                    })
                  } else {
                    const ownerThread = threads.find((t) => t.id === tid)
                    const ownerProj = ownerThread ? projects.find((p) => p.id === ownerThread.projectId) : null
                    if (ownerProj) {
                      const nextRule: ToolPermissionRule = {
                        id: `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                        action: 'allow',
                        target: rule.target,
                        pattern: rule.pattern,
                        note: '审批卡片添加',
                        createdAt: Date.now(),
                      }
                      await saveProjectRules(ownerProj.id, [...(ownerProj.permissionRules ?? []), nextRule])
                    }
                  }
                  await window.agentui.respondExtensionUi(tid, allowResponse)
                  setPendingUiQueue((prev) => dequeueUiRequest(prev, reqId))
                }}
              />
            )}
            </div>
          </main>

          <div className="workspace-side" id="workspace-panel" inert={!showDiffPanel} aria-hidden={!showDiffPanel}>
            <DiffPanel
              cwd={effectiveCwd ?? ''}
              repoRoot={gitStatus?.repoRoot}
              status={gitStatus}
              linkedPr={linkedPr}
              activeHarness={effectiveHarness}
              activeTab={diffPanelTab}
              selectedTurn={selectedTurn?.threadId === activeThreadId ? selectedTurn : null}
              onShowWorkingDiff={() => setSelectedTurn(null)}
              terminalDocked={terminalDocked}
              browser={browserVisited ? <BrowserPanel screenshotBusy={browserShotBusy} onScreenshot={attachBrowserScreenshot} /> : null}
              onDockTerminal={dockTerminal}
              onTabChange={openWorkspaceTab}
              onRefresh={() => void refreshGit(effectiveCwd ?? undefined)}
              onRefreshPr={() => void refreshLinkedPr(effectiveCwd ?? undefined, true)}
              onFileDirtyChange={setFileDirty}
              onUnsavedChange={(files) => {
                const named = files.map((file) => {
                  const project = projects.find((item) => item.path.replace(/\\/g, '/').toLowerCase() === file.cwd.replace(/\\/g, '/').toLowerCase())
                    ?? projects.find((item) => file.cwd.replace(/\\/g, '/').toLowerCase().startsWith(item.path.replace(/\\/g, '/').toLowerCase()))
                  return { ...file, projectId: project?.id ?? '', projectName: project?.name ?? file.cwd }
                })
                setUnsavedFiles(mergeUnsavedFiles(named))
              }}
              onClose={() => setShowDiffPanel(false)}
              onInsertDiffComment={appendBlockToComposer}
              onCreateWorktreeThread={async (branchName, baseRef) => {
                if (!activeProject) return
                const wt = await window.agentui.gitCreateWorktree(activeProject.path, branchName, baseRef)
                await handleNewThread(activeProject.id, effectiveHarness, wt.path, wt.branch ?? branchName)
              }}
              onNewThreadInWorktree={async (wtPath, branch) => {
                if (!activeProject) return
                await handleNewThread(activeProject.id, effectiveHarness, wtPath, branch ?? undefined)
              }}
              onRemoveWorktree={async (wtPath) => {
                if (!activeProject) return
                await window.agentui.gitRemoveWorktree(activeProject.path, wtPath, false)
                await refreshGit(effectiveCwd ?? undefined)
              }}
              onReferenceFile={(relPath) => {
                const next = `${promptText}${promptText && !promptText.endsWith(' ') ? ' ' : ''}@${relPath} `
                setPromptText(next)
                setComposerCursor(next.length)
                requestAnimationFrame(() => {
                  composerRef.current?.focus()
                  composerRef.current?.setSelectionRange(next.length, next.length)
                })
              }}
            />
          </div>
          {showDiffPanel && <div className="panel-resize" role="separator" aria-label="调整工作区面板宽度"
            aria-orientation="vertical" aria-controls="workspace-panel"
            aria-valuemin={MIN_PANEL_WIDTH} aria-valuemax={panelWidthLimitPx} aria-valuenow={currentPanelWidth} tabIndex={0}
            onPointerDown={(event) => {
              if (event.button !== 0) return
              panelDragRef.current = { x: event.clientX, width: currentPanelWidth }
              event.currentTarget.setPointerCapture(event.pointerId)
              setPanelResizing(true)
            }}
            onPointerMove={(event) => {
              const drag = panelDragRef.current
              if (drag && event.currentTarget.hasPointerCapture(event.pointerId)) adjustPanelWidth(drag.width + drag.x - event.clientX)
            }}
            onLostPointerCapture={() => {
              panelDragRef.current = null
              setPanelResizing(false)
            }}
            onDoubleClick={() => adjustPanelWidth(DEFAULT_PANEL_WIDTH)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault()
                adjustPanelWidth(currentPanelWidth + (event.key === 'ArrowLeft' ? 16 : -16))
              }
            }} />}
          <section className={`terminal-surface ${terminalDocked ? 'terminal-docked' : 'terminal-at-right'}`}
            aria-label="内嵌终端" hidden={!terminalDocked && !showTerminalAtRight}>
            {terminalDocked && <header className="terminal-dock-header">
              <span><Terminal size={14} /> 终端</span>
              <div>
                <button type="button" className="icon-btn" title="移回右侧面板" aria-label="移回右侧面板"
                  onClick={() => openWorkspaceTab('terminal', 'right')}><PanelRightOpen size={15} /></button>
                <button type="button" className="icon-btn" title="关闭底部终端" aria-label="关闭底部终端"
                  onClick={() => setTerminalDocked(false)}><X size={14} /></button>
              </div>
            </header>}
            <div className="terminal-mode-bar" role="tablist" aria-label="终端视图切换">
              <button type="button" role="tab" aria-selected={terminalView === 'local'}
                className={`terminal-mode-tab ${terminalView === 'local' ? 'is-active' : ''}`}
                onClick={() => setTerminalView('local')}>命令运行</button>
              <button type="button" role="tab" aria-selected={terminalView === 'herdr'}
                className={`terminal-mode-tab ${terminalView === 'herdr' ? 'is-active' : ''}`}
                onClick={() => setTerminalView('herdr')}>Herdr 终端</button>
            </div>
            <div hidden={!effectiveCwd || terminalView !== 'local'} className="terminal-session"><TerminalPanel cwd={effectiveCwd ?? ''} /></div>
            <div hidden={!effectiveCwd || terminalView !== 'herdr'} className="terminal-session">
              <HerdrPanel cwd={effectiveCwd} projectId={activeProject?.id ?? null} projectName={activeProject?.name ?? null}
                visible={(terminalDocked || showTerminalAtRight) && terminalView === 'herdr'} />
            </div>
            {!effectiveCwd && <p className="panel-placeholder">请选择一个项目。</p>}
          </section>
        </div>
      </div>

      {showPalette && (
        <CommandPalette
          entries={paletteEntries}
          onClose={() => setShowPalette(false)}
          onSearchSessions={(q) => window.agentui.searchSessions(q, { limit: 20 })}
          onOpenSearchResult={(hit) => {
            if (showSettings) closeSettings()
            if (hit.threadId && threads.some((t) => t.id === hit.threadId)) {
              selectThread(hit.threadId)
              return
            }
            void handleResumeCliSession({
              harness: hit.harness,
              sessionPath: hit.sessionPath,
              sessionId: hit.sessionId,
              cwd: hit.cwd,
              title: hit.title,
              updatedAt: hit.updatedAt,
            })
          }}
        />
      )}

      {showSettings && (
        <SettingsPage destination={settingsDestination} appearance={appearance} resolvedTheme={resolvedTheme}
          customWallpaper={customWallpaper} activeHarness={effectiveHarness}
          conversation={conversation} projects={projects} activeProjectId={activeProject?.id ?? null} defaultProjectTrust={defaultProjectTrust}
          harnesses={harnesses} customPaths={customPaths} defaults={harnessDefaults} catalogs={catalogs} catalogLoading={catalogLoading}
          sessionCommands={slashCommands.map((cmd) => cmd.name)}
          sessionEngine={activeThread?.harness ?? activeHarness}
          onInsertToComposer={insertToComposer} onOpenBrowserWindow={openBrowserWindow}
          onNavigate={setSettingsDestination} onSavePath={saveEnginePath} onRefreshHarnesses={refreshHarnessSettings}
          onRefreshCatalog={(id) => loadModelCatalog(id, true)} onSaveDefaults={saveHarnessDefaults}
          onPreviewAppearance={previewAppearance} onSaveAppearance={saveAppearance}
          onPickWallpaper={handlePickWallpaper} onUploadWallpaperFile={handleUploadWallpaperFile}
          onClearWallpaper={handleClearWallpaper}
          focusMode={focusMode}
          onToggleFocusMode={() => setFocusMode((value) => !value)}
          onSaveConversation={saveConversation} onSaveProjectTrust={saveProjectTrust}
          onSaveProjectRules={saveProjectRules} onSaveDefaultProjectTrust={saveDefaultProjectTrust} />
      )}

      {showShortcuts && <ShortcutsModal enterWhileRunning={conversation.enterWhileRunning} onClose={() => setShowShortcuts(false)} />}
      {studioSection && activeProject && (
        <StudioPanels key={[studioSection, activeProject.id, activeThreadId].join("/")}
          section={studioSection}
          catalogs={catalogs}
          onOpenThread={selectThread}
          projectId={activeProject.id}
          projectPath={activeProject.path}
          harnesses={HARNESS_IDS.filter((id) => harnesses[id]?.ready)}
          onClose={() => setStudioSection(null)}
          onDraft={(text, engine) => {
            if (engine && engine !== effectiveHarness) {
              if (activeThread) { setActionError('请先在目标引擎打开会话'); return }
              setActiveHarness(engine)
              void window.agentui.setActiveHarness(engine).catch(reportError)
            }
            const key = activeThreadId ?? projectDraftKey(activeProject.id)
            updateComposerDraft(key, (draft) => ({ text: draft.text ? `${draft.text}\n\n${text}` : text, images: draft.images }))
            setHomeOpen(false)
            requestAnimationFrame(() => composerRef.current?.focus())
          }}
          onCreateThread={async (cwd, harness, options) => {
            const created = await window.agentui.createThread({
              projectId: activeProject.id,
              harness,
              cwd,
              background: true,
              thinkingLevel: options?.thinkingLevel,
              modelProvider: options?.modelProvider,
              modelId: options?.modelId,
            })
            setThreads((prev) => [created, ...prev])
            setOpenThreadIds((ids) => ids.includes(created.id) ? ids : [...ids, created.id])
            return created.id
          }}
          onSeedDraft={(threadId, text) => updateComposerDraft(threadId, () => ({ text, images: [] }))}
          onSendPrompt={(threadId, message) => window.agentui.sendPrompt({ threadId, message })}
        />
      )}
      {quitPrompt && (
        <div className="ws-choice" role="dialog" aria-label="未保存的文件修改" style={{ position: 'fixed', zIndex: 80, right: 16, bottom: 16, width: 420 }}>
          <p>这些文件还没保存。继续编辑会留下草稿；只有明确放弃后才会退出。</p>
          <ul>
            {unsavedFiles.map((file) => (
              <li key={`${file.cwd}:${file.path}`}>{file.projectName || '未命名项目'} · {file.path}</li>
            ))}
          </ul>
          <div>
            <button type="button" className="btn-small" disabled={savingQuit} onClick={() => { setQuitPrompt(false); void window.agentui.cancelQuit() }}>继续编辑</button>
            <button type="button" className="btn-small" disabled={savingQuit} onClick={() => {
              setSavingQuit(true)
              void saveUnsavedBodies().then((result) => {
                if (!result.ok) {
                  setActionError(result.failed.join('；') || '保存没有完成，仍留在应用里')
                  return
                }
                void window.agentui.quitDiscardingEdits()
              }).finally(() => setSavingQuit(false))
            }}>保存后退出</button>
            <button type="button" className="btn-small" disabled={savingQuit} onClick={() => void window.agentui.quitDiscardingEdits()}>放弃并退出</button>
          </div>
        </div>
      )}

      {trustProjectId && (() => {
        const trustProject = projects.find((p) => p.id === trustProjectId)
        if (!trustProject) return null
        return (
          <ProjectTrustModal
            project={trustProject}
            onClose={() => setTrustProjectId(null)}
            onSave={(preset) => {
              void saveProjectTrust(trustProject.id, preset).then(() => setTrustProjectId(null)).catch(reportError)
            }}
          />
        )
      })()}

      {showForkModal && activeThread && (
        <ForkTreeModal
          activeThread={activeThread}
          allThreads={threads}
          timelines={timelines}
          tree={forkTree}
          loading={forkTreeLoading}
          initialTab={forkModalTab}
          highlightText={forkHighlightText}
          onFork={handleForkThread}
          onSelectThread={selectThread}
          onLoadTimeline={(tid) => {
            void window.agentui.getThreadTimeline(tid).then((items) => {
              setTimelines((prev) => ((prev[tid]?.length ?? 0) > 0 ? prev : { ...prev, [tid]: items }))
            })
          }}
          onRefresh={() => void refreshForkTreeFor(activeThread.id)}
          onClose={() => setShowForkModal(false)}
        />
      )}

      {previewImage && (
        <div className="modal-backdrop" onClick={() => setPreviewImage(null)}>
          <img
            src={`data:${previewImage.mimeType};base64,${previewImage.data}`}
            alt={previewImage.name ?? 'preview'}
            className="image-lightbox"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}

      {showSessionManager && (
        <SessionManagerModal
          threads={threads}
          projects={projects}
          activeThreadId={activeThreadId}
          onOpen={(threadId) => {
            selectThread(threadId)
            setShowSessionManager(false)
          }}
          onUpdateMeta={async (threadId, patch) => {
            const epoch = navEpochRef.current
            const updated = await window.agentui.updateThreadMeta(threadId, patch)
            setThreads(prev => prev.map(thread => thread.id === updated.id ? updated : thread))
            if (!updated.archived) return
            setOpenThreadIds(ids => ids.filter(id => id !== threadId))
            setSplitThreadId(id => id === threadId ? null : id)
            if (activeThreadId === threadId && navEpochRef.current === epoch) {
              const next = threadsRef.current.find(t => t.id !== threadId && t.projectId === updated.projectId && !t.archived)
              if (next) selectThread(next.id)
              else openHome()
            }
          }}
          onDelete={deleteSession}
          onExport={(threadId, format) => exportSession(threadId, format)}
          onClose={() => setShowSessionManager(false)}
        />
      )}
      {showAgentHub && (
        <AgentHubPanel
          snapshot={activeThread ? buildAgentHub(activeThread, activeTimeline, contextUsages[activeThread.id]?.tokens ?? null) : null}
          onOpenChild={(child: AgentHubChild) => setSubagentTranscript({
            role: child.role,
            description: child.description,
            prompt: child.prompt,
            output: child.output,
          })}
          onClose={() => setShowAgentHub(false)}
        />
      )}
      {subagentTranscript && (
        <div className="modal-backdrop" onClick={() => setSubagentTranscript(null)}>
          <section className="transcript-dialog" role="dialog" aria-label="子 Agent 记录" onClick={(event) => event.stopPropagation()}>
            <header className="agent-hub-header">
              <div>
                <h2>{subagentTranscript.role}</h2>
                <p>{subagentTranscript.description}</p>
              </div>
              <button type="button" className="icon-btn" aria-label="关闭记录" onClick={() => setSubagentTranscript(null)}>关闭</button>
            </header>
            {subagentTranscript.prompt && <pre>{subagentTranscript.prompt}</pre>}
            <pre>{subagentTranscript.output || '还没有返回内容'}</pre>
          </section>
        </div>
      )}
      {showQuickChat && (
        <QuickChat
          projectName={activeProject?.name ?? projects[0]?.name ?? null}
          onClose={() => setShowQuickChat(false)}
          onSend={async (text) => {
            const project = activeProject ?? projects[0]
            if (!project) throw new Error('请先添加一个项目')
            const created = await window.agentui.createThread({
              projectId: project.id,
              harness: project.defaultHarness,
              title: text.slice(0, 40),
            })
            setThreads((prev) => [created, ...prev])
            setOpenThreadIds((ids) => ids.includes(created.id) ? ids : [...ids, created.id].slice(-24))
            setTimelines((prev) => ({
              ...prev,
              [created.id]: [{ id: `quick-${Date.now()}`, role: 'user', text, timestamp: Date.now() }],
            }))
            await window.agentui.sendPrompt({ threadId: created.id, message: text })
            pushToast('Quick Chat 已在后台开始')
          }}
        />
      )}
      {toast && <div className="app-toast" role="status">{toast}</div>}
    </div>
  )
}
